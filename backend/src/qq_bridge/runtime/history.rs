use super::*;
use crate::qq_bridge::{inbox, onebot::HistoryPage};
use std::collections::HashSet;

const PAGE_SIZE: i64 = 40;
const MAX_PAGES: usize = 256;
const MAX_BYTES: usize = 32 * 1024 * 1024;

impl QqBridge {
    pub(super) async fn reconcile_history(
        &self,
        service: Arc<Service>,
        cfg: &QqBridgeConfig,
    ) -> Result<()> {
        let mut routes: Vec<_> = cfg
            .allowed_users
            .iter()
            .map(|user| (user.clone(), "top".to_owned()))
            .collect();
        for binding in list_chat_bindings(&service.store).await? {
            if !cfg.allowed_users.contains(&binding.qq_user) {
                routes.push((binding.qq_user, binding.chat_id));
            }
        }
        for (user, target) in routes {
            let native = self.inner.client.native.selected();
            let generation = self.inner.client.native.generation();
            let client = &self.inner.client;
            let contact = user.as_str();
            let result = recover(
                &service,
                cfg,
                contact,
                &target,
                move |cursor: Option<String>| async move {
                    let page = client
                        .get_friend_msg_history(
                            &cfg.onebot_url,
                            &cfg.onebot_token,
                            contact,
                            PAGE_SIZE,
                            cursor.as_deref(),
                        )
                        .await?;
                    if client.native.selected() != native
                        || !client.native.matches_generation(generation)
                    {
                        return Err(Fault::conflict("QQ 连接已切换"));
                    }
                    Ok(page)
                },
            )
            .await;
            if result.is_err() {
                tracing::debug!("QQ history reconciliation will retry from its previous watermark");
            }
        }
        Ok(())
    }
}

// Follow the raw transport boundary even when no incoming event survived
// normalization. Include the entire watermark second and overlapping pages.
async fn read_pages<F: Future<Output = Result<HistoryPage>> + Send>(
    since: i64,
    confirmed: bool,
    mut fetch: impl FnMut(Option<String>) -> F + Send,
) -> Result<Vec<Value>> {
    let mut cursor = None;
    let mut seen = HashSet::new();
    let mut pages = Vec::new();
    let mut bytes = 0usize;
    let mut covered = !confirmed;
    for _ in 0..MAX_PAGES {
        let page = fetch(cursor.take()).await?;
        for event in &page.messages {
            bytes = bytes.saturating_add(event.to_string().len());
            if bytes > MAX_BYTES {
                return Err(Fault::upstream("QQ 历史记录超出单次恢复容量"));
            }
        }
        pages.push(page.messages);
        // A previous *observed* watermark should still be reachable. The
        // initial startup/binding baseline may predate the contact's first chat.
        let end = page.count < PAGE_SIZE as usize;
        covered |= page.oldest.is_some_and(|t| t <= since);
        if end && !covered {
            return Err(Fault::upstream("QQ 历史记录未覆盖上次恢复时间"));
        }
        if end || page.oldest.is_some_and(|t| t < since) {
            let mut events: Vec<_> = pages.into_iter().rev().flatten().collect();
            events.sort_by_key(|event| event["time"].as_i64());
            return Ok(events);
        }
        let Some(next) = page.cursor.filter(|next| seen.insert(next.clone())) else {
            return Err(Fault::upstream("QQ 历史记录分页未前进"));
        };
        cursor = Some(next);
    }
    Err(Fault::upstream("QQ 历史记录超出单次恢复页数"))
}

async fn recover<F: Future<Output = Result<HistoryPage>> + Send>(
    service: &Service,
    cfg: &QqBridgeConfig,
    user: &str,
    target: &str,
    fetch: impl FnMut(Option<String>) -> F + Send,
) -> Result<()> {
    let store = &service.store;
    let key = format!("recovery_since:{user}");
    let gap = format!("recovery_gap:{user}");
    let anchor = format!("recovery_anchor:{user}");
    let baseline = now() / 1000 - 5;
    // Insert-only initialization cannot overwrite a concurrently installed binding.
    sqlx::query("INSERT OR IGNORE INTO qq_bridge_state(key,value,updated_at) VALUES(?,?,?)")
        .bind(&key)
        .bind(baseline.to_string())
        .bind(now())
        .execute(&store.pool)
        .await?;
    let raw = state_get(store, &key).await?.unwrap_or_default();
    let since = raw.parse::<i64>().unwrap_or(baseline);
    let confirmed = state_get(store, &anchor).await?.as_deref() == Some(raw.as_str());
    let pages = read_pages(since, confirmed, fetch).await;

    // No network I/O under the delivery lock. A bind/account change during
    // pagination invalidates both the batch and its proposed watermark.
    let _guard = store.qq_delivery_lock.lock().await;
    let current = load_config(store).await?;
    if !current.enabled
        || current.qq_account != cfg.qq_account
        || current.onebot_url != cfg.onebot_url
        || state_get(store, &key).await?.as_deref() != Some(raw.as_str())
        || resolve_incoming_route(store, &current, user)
            .await?
            .as_ref()
            .map(IncomingRoute::chat_id)
            != Some(target)
    {
        return Ok(());
    }
    let messages = match pages {
        Ok(events) => events,
        Err(err) => {
            let mut tx = store.write().await?;
            let new = sqlx::query(
                "INSERT OR IGNORE INTO qq_bridge_state(key,value,updated_at) VALUES(?,?,?)",
            )
            .bind(&gap)
            .bind(&raw)
            .bind(now())
            .execute(&mut *tx)
            .await?;
            if new.rows_affected() > 0 {
                emit(
                    &mut tx,
                    "qq_bridge.changed",
                    json!({"reason":"history_gap"}),
                )
                .await?;
                store.commit(tx).await?;
            }
            return Err(err);
        }
    };
    let mut max_seen = since;
    let mut seen = HashSet::new();
    for mut event in messages {
        if json_id(event.get("user_id")).as_deref() != Some(user)
            || json_id(event.pointer("/sender/user_id")).is_some_and(|sender| sender != user)
            || (!current.qq_account.is_empty()
                && json_id(event.get("self_id"))
                    .is_some_and(|account| account != current.qq_account))
        {
            continue;
        }
        let mid = json_id(event.get("message_id"));
        if mid.as_ref().is_some_and(|mid| !seen.insert(mid.clone())) {
            continue;
        }
        let time = event["time"].as_i64().unwrap_or_default();
        if time < since {
            let Some(mid) = mid else { continue };
            if !inbox::is_pending_legacy(store, user, &mid).await? {
                continue;
            }
        }
        let Some(obj) = event.as_object_mut() else {
            continue;
        };
        obj.entry("post_type").or_insert_with(|| json!("message"));
        obj.entry("message_type")
            .or_insert_with(|| json!("private"));
        obj.entry("self_id")
            .or_insert_with(|| json!(current.qq_account));
        if event["post_type"] != "message" || event["message_type"] != "private" {
            continue;
        }
        ingest_private_event(service, &current, event).await?;
        max_seen = max_seen.max(time);
    }
    // Each receipt is durable. A failed insert leaves this checkpoint untouched,
    // so redelivery resumes idempotently rather than skipping the rest.
    let mut tx = store.write().await?;
    if max_seen > since {
        for name in [&key, &anchor] {
            sqlx::query(
                "INSERT INTO qq_bridge_state(key,value,updated_at) VALUES(?,?,?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
            )
            .bind(name)
            .bind(max_seen.to_string())
            .bind(now())
            .execute(&mut *tx)
            .await?;
        }
    }
    let cleared = sqlx::query("DELETE FROM qq_bridge_state WHERE key=?")
        .bind(&gap)
        .execute(&mut *tx)
        .await?;
    if cleared.rows_affected() > 0 {
        emit(
            &mut tx,
            "qq_bridge.changed",
            json!({"reason":"history_recovered"}),
        )
        .await?;
    }
    store.commit(tx).await
}

pub(super) async fn gap_count(store: &Store) -> Result<i64> {
    Ok(sqlx::query_scalar(
        "SELECT COUNT(*) FROM qq_bridge_state s
         WHERE s.key GLOB 'recovery_gap:*' AND (
             EXISTS (SELECT 1 FROM qq_bridge_config c,json_each(c.allowed_users) u
                     WHERE c.id=1 AND s.key='recovery_gap:'||u.value)
             OR EXISTS (SELECT 1 FROM qq_bridge_chat_bindings b JOIN chats ch ON ch.id=b.chat_id
                        WHERE ch.archived=0 AND s.key='recovery_gap:'||b.qq_user))",
    )
    .fetch_one(&store.pool)
    .await?)
}

#[cfg(test)]
mod tests;
