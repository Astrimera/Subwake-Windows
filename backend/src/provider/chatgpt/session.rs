//! One registration per saved ChatGPT profile. Caller-visible IDs are local row IDs.
//! Tokens, subject, client registration and host ID never enter the UI status payload.
use super::*;
use identity::{Grant, TokenFailure, Verified};
use sqlx::{FromRow, Sqlite, Transaction};
use std::fs::File;

pub(super) struct LoginTarget {
    pub(super) id: String,
    pub(super) selection: String,
    pub(super) host: String,
    pub(super) client_id: Option<String>,
    pub(super) consent: bool,
    pub(super) hint: Option<String>,
}

#[derive(FromRow)]
struct Profile {
    id: String,
    client_id: Option<String>,
    subject: Option<String>,
    status: String,
    limited: bool,
    is_active: bool,
    generation: String,
    credentials: Option<Vec<u8>>,
}

impl Profile {
    fn grant(&self) -> Result<Grant> {
        let bytes = self.credentials.as_deref().ok_or_else(reauthorize)?;
        let grant: Grant =
            serde_json::from_str(&secret::unprotect(bytes).map_err(|_| reauthorize())?)
                .map_err(|_| reauthorize())?;
        if Some(&grant.client_id) != self.client_id.as_ref()
            || Some(&grant.subject) != self.subject.as_ref()
            || grant.issuer != issuer_base()
            || grant.api != api_base()
        {
            return Err(reauthorize());
        }
        Ok(grant)
    }
}

fn reauthorize() -> Fault {
    Fault::invalid("Sign in with ChatGPT again in Subwake → Models & API.")
}
fn changed() -> Fault {
    Fault::conflict(
        "The selected ChatGPT profile or model changed. Retry with the current selection.",
    )
}

// A profile's generation cannot order competing requests for different profiles.
// Reserve the user's choice before any remote work. Compare it in the same
// BEGIN IMMEDIATE transaction that publishes the grant or replaces the catalog.
async fn reserve_selection(tx: &mut Transaction<'_, Sqlite>) -> Result<String> {
    let selection = id();
    sqlx::query("INSERT OR REPLACE INTO preferences(key,value) VALUES('chatgpt_plan_selection',?)")
        .bind(&selection)
        .execute(&mut **tx)
        .await?;
    Ok(selection)
}

pub(super) async fn require_selection(
    tx: &mut Transaction<'_, Sqlite>,
    selection: &str,
) -> Result<()> {
    let current: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM preferences WHERE key='chatgpt_plan_selection' AND value=?)",
    )
    .bind(selection)
    .fetch_one(&mut **tx)
    .await?;
    if !current {
        return Err(changed());
    }
    Ok(())
}

impl Broker {
    // A switch or sign-out supersedes a waiting browser callback, including
    // one that has already started exchanging its code.
    pub(super) async fn begin_selection(&self, store: &Store) -> Result<String> {
        let mut pending = self.pending.lock().await;
        let mut tx = store.write().await?;
        let selection = reserve_selection(&mut tx).await?;
        if pending.is_some() {
            emit(&mut tx, "auth.chatgpt_changed", json!({"cancelled":true})).await?;
        }
        store.commit(tx).await?;
        if let Some(old) = pending.take() {
            old.cancel.cancel();
        }
        Ok(selection)
    }
}

fn no_consent() -> Fault {
    Fault::invalid("ChatGPT plan usage is disabled. Enable it for this account in Models & API.")
}
fn exhausted() -> Fault {
    Fault::invalid(
        "ChatGPT plan usage paused (subscription_sharing_usage_limit_exceeded). Manage usage at https://chatgpt.com/settings/usage and resume from Models & API.",
    )
}

async fn invalidate_catalog(store: &Store, tx: &mut Transaction<'_, Sqlite>) -> Result<()> {
    super::super::responses_ws::drop_plan_connections();
    store.codex_compat.clear();
    sqlx::query(
        "INSERT OR IGNORE INTO unavailable_subscription_models(model_id,missing_since)
        SELECT id,? FROM models WHERE json_extract(spec,'$.auth')='chatgpt'",
    )
    .bind(now())
    .execute(&mut **tx)
    .await?;
    sqlx::query("UPDATE models SET key_epoch=lower(hex(randomblob(16))) WHERE json_extract(spec,'$.auth')='chatgpt'")
        .execute(&mut **tx).await?;
    sqlx::query("DELETE FROM chatgpt_plan_order")
        .execute(&mut **tx)
        .await?;
    emit(tx, "responsibility.changed", json!({"models_changed":true})).await?;
    Ok(())
}

pub(super) async fn activate(store: &Store, tx: &mut Transaction<'_, Sqlite>, profile: &str) -> Result<()> {
    sqlx::query("UPDATE chatgpt_plan_profiles SET is_active=0,generation=? WHERE is_active=1")
        .bind(id())
        .execute(&mut **tx)
        .await?;
    let result=sqlx::query("UPDATE chatgpt_plan_profiles SET is_active=1,generation=?,updated_at=? WHERE id=? AND status='connected'")
        .bind(id()).bind(now()).bind(profile).execute(&mut **tx).await?;
    if result.rows_affected() != 1 {
        return Err(reauthorize());
    }
    invalidate_catalog(store, tx).await
}

impl Store {
    // Serialize rotating grants, sign-out and login replacement across service
    // processes sharing a data directory. OS releases the lock after a crash.
    async fn lock_plan_sessions(&self) -> Result<File> {
        let file = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.root.join("chatgpt-plan.lock"))
            .map_err(Fault::internal)?;
        for _ in 0..1000 {
            match file.try_lock() {
                Ok(()) => return Ok(file),
                Err(std::fs::TryLockError::WouldBlock) => {
                    tokio::time::sleep(Duration::from_millis(75)).await
                }
                Err(std::fs::TryLockError::Error(e)) => return Err(Fault::internal(e)),
            }
        }
        Err(Fault::conflict(
            "ChatGPT account is being updated. Retry shortly.",
        ))
    }

    async fn plan_profile(&self, profile: Option<&str>) -> Result<Profile> {
        sqlx::query_as(
            "SELECT id,client_id,subject,status,limited,is_active,generation,credentials
            FROM chatgpt_plan_profiles WHERE (? IS NULL AND is_active=1) OR id=?",
        )
        .bind(profile)
        .bind(profile)
        .fetch_optional(&self.pool)
        .await?
        .ok_or_else(reauthorize)
    }

    pub(super) async fn plan_login_target(&self, options: LoginOptions) -> Result<LoginTarget> {
        let mut tx = self.write().await?;
        let selection = reserve_selection(&mut tx).await?;
        sqlx::query("INSERT OR IGNORE INTO preferences(key,value) VALUES('chatgpt_plan_host',?)")
            .bind(uuid::Uuid::new_v4().urn().to_string())
            .execute(&mut *tx)
            .await?;
        let host: String =
            sqlx::query_scalar("SELECT value FROM preferences WHERE key='chatgpt_plan_host'")
                .fetch_one(&mut *tx)
                .await?;
        self.commit(tx).await?;
        let mut target = LoginTarget {
            id: id(),
            selection,
            host,
            client_id: None,
            hint: None,
            consent: options.consent,
        };
        if let Some(row_id) = options.account_id {
            let profile = self.plan_profile(Some(&row_id)).await?;
            if options.consent && profile.status != "consent" {
                return Err(no_consent());
            }
            if matches!(profile.status.as_str(), "connected" | "consent") {
                target.hint = profile.grant().ok().map(|grant| grant.id_token);
            }
            target.id = profile.id;
            target.client_id = profile.client_id;
        } else if options.consent {
            return Err(no_consent());
        }
        Ok(target)
    }

    pub(super) async fn remember_plan_registration(
        &self,
        pending: &PendingLogin,
        client_id: &str,
    ) -> Result<()> {
        if pending.client_id.is_some() {
            return Ok(());
        }
        let mut tx = self.write().await?;
        require_selection(&mut tx, &pending.selection).await?;
        let ts = now();
        let result=sqlx::query("INSERT INTO chatgpt_plan_profiles(id,client_id,status,generation,created_at,updated_at)
            VALUES(?,?,'pending',?,?,?)
            ON CONFLICT(id) DO UPDATE SET client_id=excluded.client_id,status='pending',updated_at=excluded.updated_at
            WHERE client_id IS NULL AND status='legacy'")
            .bind(&pending.profile_id).bind(client_id).bind(id()).bind(ts).bind(ts)
            .execute(&mut *tx).await.map_err(|_|changed())?;
        if result.rows_affected() != 1 {
            return Err(changed());
        }
        emit(&mut tx, "auth.chatgpt_changed", json!({"status":"pending"})).await?;
        self.commit(tx).await?;
        Ok(())
    }

    pub(super) async fn save_plan_login(&self, pending: &PendingLogin, v: Verified) -> Result<()> {
        let _guard = self.lock_plan_sessions().await?;
        let row_id = &pending.profile_id;
        let g = &v.grant;
        let sealed = secret::protect(&serde_json::to_string(g)?)?;
        let status = if g.permitted() {
            "connected"
        } else {
            "consent"
        };
        let mut tx = self.write().await?;
        require_selection(&mut tx, &pending.selection).await?;
        let row = sqlx::query_scalar::<_, bool>(
            "UPDATE chatgpt_plan_profiles SET subject=?,email=?,plan_type=?,
            credentials=?,status=?,expires_at=?,updated_at=?,generation=?,limited=0
            WHERE id=? AND client_id=? AND (subject IS NULL OR subject=?) RETURNING is_active",
        )
        .bind(&g.subject)
        .bind(&v.email)
        .bind(&v.plan_type)
        .bind(sealed)
        .bind(status)
        .bind(g.expires_at)
        .bind(now())
        .bind(id())
        .bind(row_id)
        .bind(&g.client_id)
        .bind(&g.subject)
        .fetch_optional(&mut *tx)
        .await?;
        let was_active = row.ok_or_else(|| {
            Fault::conflict("ChatGPT returned a different account for this registration.")
        })?;
        if g.permitted() {
            activate(self, &mut tx, row_id).await?
        } else if was_active {
            invalidate_catalog(self, &mut tx).await?
        }
        emit(&mut tx, "auth.chatgpt_changed", json!({"status":status})).await?;
        self.commit(tx).await?;
        Ok(())
    }

    pub async fn chatgpt_status(&self, broker: &Broker) -> Result<Value> {
        let pending = broker.pending_expires_at().await;
        #[derive(FromRow, Serialize)]
        struct Summary {
            id: String,
            email: Option<String>,
            plan_type: Option<String>,
            status: String,
            is_active: bool,
            limited: bool,
            expires_at: Option<i64>,
            updated_at: i64,
        }
        let accounts: Vec<Summary> = sqlx::query_as(
            "SELECT id,email,plan_type,status,is_active,limited,expires_at,updated_at
            FROM chatgpt_plan_profiles ORDER BY is_active DESC,updated_at DESC,id",
        )
        .fetch_all(&self.pool)
        .await?;
        let active = accounts.iter().find(|p| p.is_active);
        let connected = active.is_some_and(|p| p.status == "connected");
        let model_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM chatgpt_plan_order")
            .fetch_one(&self.pool)
            .await?;
        Ok(json!({"connected":connected, "codex_compatibility":self.codex_compat.enabled(),
            "status":active.map(|p|p.status.as_str()).unwrap_or(if pending.is_some(){"pending"}else{"disconnected"}),
            "account":active,"accounts":accounts,"active_account_id":active.map(|p|&p.id),
            "pending_login":pending.map(|expires_at|json!({"expires_at":expires_at})),
            "model_count":model_count}))
    }

    pub(crate) async fn has_chatgpt_account(&self) -> Result<bool> {
        Ok(sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM chatgpt_plan_profiles WHERE status='connected' AND limited=0 AND is_active=1)")
            .fetch_one(&self.pool).await?)
    }

    pub async fn chatgpt_access_token(
        &self,
        client: &Client,
        rejected: Option<&ChatgptAccess>,
    ) -> Result<ChatgptAccess> {
        self.access_for(client, None, rejected, None).await
    }

    pub(crate) async fn plan_model_access(
        &self,
        client: &Client,
        run_id: Option<&str>,
    ) -> Result<ChatgptAccess> {
        self.access_for(client, None, None, run_id).await
    }

    async fn access_for(
        &self,
        client: &Client,
        profile_id: Option<&str>,
        rejected: Option<&ChatgptAccess>,
        run_id: Option<&str>,
    ) -> Result<ChatgptAccess> {
        let _guard = self.lock_plan_sessions().await?;
        let run_id = run_id.or_else(|| rejected.and_then(|old| old.run_id.as_deref()));
        if let Some(run_id) = run_id {
            // Check before unsealing or refreshing any credentials. The session
            // lock excludes activation until the grant has been selected.
            self.check_plan_run(run_id).await?;
        }
        let p = self.plan_profile(profile_id).await?;
        if rejected.is_some_and(|old| old.row_id != p.id || old.generation != p.generation) {
            return Err(changed());
        }
        if p.status == "consent" {
            return Err(no_consent());
        }
        if p.status != "connected" {
            return Err(reauthorize());
        }
        if p.limited {
            return Err(exhausted());
        }
        let mut grant = p.grant()?;
        if !grant.permitted() {
            return Err(no_consent());
        }
        let rejected = rejected.is_some_and(|old| old.access_token == grant.access_token);
        let ts = now();
        if (ts >= grant.expires_at - 120_000 || rejected)
            && (ts >= grant.earliest_refresh_at || rejected)
        {
            if grant.refresh_token.is_none() && ts < grant.expires_at && !rejected {
                return Ok(ChatgptAccess {
                    session_store: self.clone(),
                    run_id: run_id.map(str::to_owned),
                    row_id: p.id,
                    generation: p.generation,
                    access_token: grant.access_token,
                });
            }
            let v = match identity::refresh(client, &grant).await {
                Ok(verified) => verified,
                Err(TokenFailure::Terminal) => {
                    self.plan_state(&p.id, &p.generation, "reauthorize").await?;
                    return Err(reauthorize());
                }
                Err(TokenFailure::Other(err)) => return Err(err),
            };
            grant = v.grant;
            let sealed = secret::protect(&serde_json::to_string(&grant)?)?;
            let status = if grant.permitted() {
                "connected"
            } else {
                "consent"
            };
            let mut tx = self.write().await?;
            let saved=sqlx::query("UPDATE chatgpt_plan_profiles SET credentials=?,email=coalesce(?,email),
                plan_type=coalesce(?,plan_type),expires_at=?,status=?,updated_at=? WHERE id=? AND generation=?")
                .bind(sealed).bind(v.email).bind(v.plan_type).bind(grant.expires_at).bind(status).bind(now())
                .bind(&p.id).bind(&p.generation).execute(&mut *tx).await?;
            if saved.rows_affected() != 1 {
                return Err(changed());
            }
            if !grant.permitted() && p.is_active {
                invalidate_catalog(self, &mut tx).await?;
            }
            emit(&mut tx, "auth.chatgpt_changed", json!({"status":status})).await?;
            self.commit(tx).await?;
            if !grant.permitted() {
                return Err(no_consent());
            }
        }
        Ok(ChatgptAccess {
            session_store: self.clone(),
            run_id: run_id.map(str::to_owned),
            row_id: p.id,
            generation: p.generation,
            access_token: grant.access_token,
        })
    }

    pub(crate) async fn check_plan_run(&self, run_id: &str) -> Result<()> {
        let current: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM chatgpt_plan_runs r JOIN chatgpt_plan_profiles p
             ON p.id=r.profile_id AND p.generation=r.generation
             WHERE r.run_id=? AND p.is_active=1 AND p.status='connected')",
        )
        .bind(run_id)
        .fetch_one(&self.pool)
        .await?;
        if !current {
            return Err(Fault::new(
                StatusCode::CONFLICT,
                "chatgpt_run_selection_changed",
                "ChatGPT 账号或授权已变更，本轮已停止。请确认当前账号和模型后重试，或发起新一轮对话。",
            ));
        }
        Ok(())
    }

    pub(crate) async fn check_plan_selection(
        &self,
        access: &ChatgptAccess,
        model: &Model,
    ) -> Result<()> {
        let current:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM chatgpt_plan_profiles p,models m
            JOIN chatgpt_plan_order o ON o.model_id=m.id
            WHERE p.id=? AND p.generation=? AND p.status='connected' AND p.is_active=1 AND p.limited=0
            AND m.id=? AND m.key_epoch=? AND m.id NOT IN (SELECT model_id FROM unavailable_subscription_models))")
            .bind(&access.row_id).bind(&access.generation).bind(&model.id).bind(&model.key_epoch)
            .fetch_one(&self.pool).await?;
        if !current {
            // A switch during the handshake is retryable. A catalog edit or
            // probe with no run must retain the ordinary conflict behavior.
            if let Some(run_id) = access.run_id.as_deref() {
                self.check_plan_run(run_id).await?;
            }
            return Err(changed());
        }
        Ok(())
    }

    async fn plan_state(&self, profile: &str, generation: &str, status: &str) -> Result<()> {
        let mut tx = self.write().await?;
        let active = sqlx::query_scalar::<_, bool>(
            "UPDATE chatgpt_plan_profiles SET
            credentials=CASE WHEN ?='reauthorize' THEN NULL ELSE credentials END,
            expires_at=CASE WHEN ?='reauthorize' THEN NULL ELSE expires_at END,
            limited=(?='limited'),status=CASE WHEN ?='limited' THEN status ELSE ? END,
            generation=?,updated_at=? WHERE id=? AND generation=? RETURNING is_active",
        )
        .bind(status)
        .bind(status)
        .bind(status)
        .bind(status)
        .bind(status)
        .bind(id())
        .bind(now())
        .bind(profile)
        .bind(generation)
        .fetch_optional(&mut *tx)
        .await?;
        if active == Some(true) && status != "limited" {
            invalidate_catalog(self, &mut tx).await?;
        }
        if active.is_some() {
            emit(&mut tx, "auth.chatgpt_changed", json!({"status":status})).await?;
        }
        self.commit(tx).await?;
        Ok(())
    }

    pub(crate) async fn plan_rejection(&self, access: &ChatgptAccess, code: &str) -> Result<()> {
        let status = match code {
            "subscription_sharing_usage_limit_exceeded" => "limited",
            code if plan::is_revoked(code) => "reauthorize",
            _ => return Ok(()),
        };
        let _lock = self.lock_plan_sessions().await?;
        let current = self.plan_profile(Some(&access.row_id)).await?;
        if current.generation != access.generation {
            return Ok(());
        }
        if status == "reauthorize" && current.grant()?.access_token != access.access_token {
            return Ok(());
        }
        self.plan_state(&access.row_id, &access.generation, status)
            .await
    }

    pub async fn activate_chatgpt_account(
        &self,
        client: &Client,
        broker: &Broker,
        profile: &str,
    ) -> Result<Value> {
        let selection = broker.begin_selection(self).await?;
        let access = self.access_for(client, Some(profile), None, None).await?;
        let specs = self.fetch_chatgpt_catalog(client, access.clone()).await?;
        let _lock = self.lock_plan_sessions().await?;
        let models = self
            .upsert_chatgpt_model_specs(&access, specs, Some(&selection))
            .await?;
        Ok(
            json!({"ok":true,"active_account_id":profile,"model_count":models.len(),"models":models}),
        )
    }

    pub async fn resume_chatgpt_account(&self, client: &Client, profile: &str) -> Result<Value> {
        let active = {
            let _lock = self.lock_plan_sessions().await?;
            let mut tx = self.write().await?;
            let active = sqlx::query_scalar::<_, bool>(
                "UPDATE chatgpt_plan_profiles SET limited=0,generation=?,updated_at=?
                WHERE id=? AND limited=1 AND status='connected' RETURNING is_active",
            )
            .bind(id())
            .bind(now())
            .bind(profile)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(changed)?;
            emit(&mut tx, "auth.chatgpt_changed", json!({"status":"resumed"})).await?;
            self.commit(tx).await?;
            active
        };
        if active {
            return self.sync_chatgpt_models(client).await;
        }
        Ok(json!({"ok":true}))
    }

    pub async fn sign_out_chatgpt(
        &self,
        client: &Client,
        broker: &Broker,
        profile: Option<&str>,
    ) -> Result<Value> {
        let selection = broker.begin_selection(self).await?;
        let _guard = self.lock_plan_sessions().await?;
        let p = self.plan_profile(profile).await?;
        // Stop admission and hide the old catalog atomically before making
        // a network request. Even an interrupted sign-out stays signed out.
        let mut tx = self.write().await?;
        require_selection(&mut tx, &selection).await?;
        if p.client_id.is_some() {
            sqlx::query(
                "UPDATE chatgpt_plan_profiles SET status='signed_out',generation=?,
                 is_active=0,limited=0,expires_at=NULL,updated_at=? WHERE id=?",
            )
            .bind(id())
            .bind(now())
            .bind(&p.id)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query("DELETE FROM chatgpt_plan_profiles WHERE id=? AND status='legacy'")
                .bind(&p.id)
                .execute(&mut *tx)
                .await?;
        }
        if p.is_active {
            invalidate_catalog(self, &mut tx).await?;
        }
        emit(
            &mut tx,
            "auth.chatgpt_changed",
            json!({"status":"signed_out"}),
        )
        .await?;
        self.commit(tx).await?;

        let revoked = match p.grant() {
            Ok(g) => identity::revoke(client, &g).await.is_ok(),
            Err(_) => p.credentials.is_none(),
        };
        if p.credentials.is_some() {
            sqlx::query("UPDATE chatgpt_plan_profiles SET credentials=NULL WHERE id=? AND status='signed_out'")
                .bind(&p.id)
                .execute(&self.pool)
                .await?;
        }
        Ok(json!({"ok":true,"revoked":revoked}))
    }

    pub async fn sync_chatgpt_models(&self, client: &Client) -> Result<Value> {
        let _singleflight = self.operation_lock("chatgpt-plan-catalog").await;
        let _sync = _singleflight.lock().await;
        let access = self.chatgpt_access_token(client, None).await?;
        let specs = self.fetch_chatgpt_catalog(client, access.clone()).await?;
        let models = self
            .upsert_chatgpt_model_specs(&access, specs, None)
            .await?;
        Ok(json!({"ok":true,"model_count":models.len(),"models":models}))
    }

    async fn fetch_chatgpt_catalog(
        &self,
        client: &Client,
        mut access: ChatgptAccess,
    ) -> Result<Vec<ModelSpec>> {
        let url = Url::parse(&format!("{}/models", api_base())).map_err(Fault::internal)?;
        let http = crate::provider::effective_client(client, &url)?;
        let mut refreshed = false;
        let mut busy = 0u32;
        loop {
            let response = http
                .get(url.clone())
                .bearer_auth(&access.access_token)
                .timeout(Duration::from_secs(35))
                .send()
                .await
                .map_err(|_| Fault::upstream_transport("Failed to reach ChatGPT model catalog"))?;
            let status = response.status();
            let rid = plan::request_id(response.headers());
            let body = response.json::<Value>().await.unwrap_or(Value::Null);
            if !status.is_success() {
                let code = plan::error_code(&body);
                if !refreshed && plan::should_refresh(status, code) {
                    refreshed = true;
                    access = self
                        .access_for(client, Some(&access.row_id), Some(&access), None)
                        .await?;
                    continue;
                }
                if status == StatusCode::SERVICE_UNAVAILABLE && busy < 2 {
                    tokio::time::sleep(Duration::from_millis(500 << busy)).await;
                    busy += 1;
                    continue;
                }
                self.plan_rejection(&access, code).await?;
                return Err(plan_error(status, &body, rid.as_deref()));
            }
            if !body["models"].is_array() {
                return Err(Fault::upstream(
                    "ChatGPT plan did not return a model catalog. Retry model sync.",
                ));
            }
            return Ok(parse_chatgpt_models_catalog(&body, &api_base()));
        }
    }
}
