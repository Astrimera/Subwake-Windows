//! Sign in with ChatGPT for local open-source clients. Keep token responses and
//! loopback callbacks out of logs. Only verified ID claims can bind a profile.
use super::*;
use ring::signature::{RSA_PKCS1_2048_8192_SHA256, RsaPublicKeyComponents};

pub(super) const DIRECT: &str = "chatgpt.tokens.use.direct";
pub(super) const RESOURCE: &str = "https://api.openai.com/v1";
pub(super) const NEW_CLIENT: &str = "dynamic_agent_client";
pub(super) const SCOPES: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

#[derive(Serialize, Deserialize)]
pub(super) struct Grant {
    pub(super) client_id: String,
    pub(super) subject: String,
    pub(super) issuer: String,
    pub(super) api: String,
    pub(super) access_token: String,
    pub(super) refresh_token: Option<String>,
    pub(super) id_token: String,
    pub(super) scopes: Vec<String>,
    pub(super) expires_at: i64,
    pub(super) earliest_refresh_at: i64,
}

impl Grant {
    pub(super) fn permitted(&self) -> bool {
        self.scopes.iter().any(|s| s == DIRECT)
    }
}

pub(super) struct Verified {
    pub(super) grant: Grant,
    pub(super) email: Option<String>,
    pub(super) plan_type: Option<String>,
}

fn invalid() -> Fault {
    Fault::invalid(
        "ChatGPT identity validation failed. Start a fresh sign-in for the selected account.",
    )
}

fn field<'a>(object: &'a Value, key: &str) -> Option<&'a str> {
    object.get(key)?.as_str().filter(|s| !s.trim().is_empty())
}

async fn document(client: &Client, issuer: &str, path: &str) -> Result<Value> {
    let url = Url::parse(&format!("{issuer}{path}")).map_err(|_| invalid())?;
    let res = crate::provider::effective_client(client, &url)?
        .get(url)
        .timeout(Duration::from_secs(18))
        .send()
        .await
        .map_err(|_| Fault::upstream_transport("OpenAI identity service is unreachable"))?;
    if !res.status().is_success() {
        return Err(Fault::upstream(format!(
            "OpenAI identity service returned HTTP {}",
            res.status().as_u16()
        )));
    }
    res.json().await.map_err(|_| invalid())
}

async fn discovery(client: &Client, issuer: &str) -> Result<Value> {
    if issuer != issuer_base() {
        return Err(invalid());
    }
    let metadata = document(client, issuer, "/.well-known/openid-configuration").await?;
    if metadata["issuer"] != issuer
        || metadata["token_endpoint"] != format!("{issuer}/api/accounts/oauth/token")
    {
        return Err(invalid());
    }
    Ok(metadata)
}

fn verify(
    jwt: &str,
    keys: &Value,
    issuer: &str,
    client_id: &str,
    nonce: Option<&str>,
) -> Result<Value> {
    let (signed, sig) = jwt.rsplit_once('.').ok_or_else(invalid)?;
    let (head, payload) = signed.split_once('.').ok_or_else(invalid)?;
    let decode = |s: &str| URL_SAFE_NO_PAD.decode(s.as_bytes()).map_err(|_| invalid());
    let header: Value = serde_json::from_slice(&decode(head)?).map_err(|_| invalid())?;
    if header["alg"] != "RS256" || header.get("crit").is_some() {
        return Err(invalid());
    }
    let kid = field(&header, "kid").ok_or_else(invalid)?;
    let key = keys
        .get("keys")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|j| {
            j["kid"] == kid
                && j["kty"] == "RSA"
                && j.get("use").is_none_or(|v| v == "sig")
                && j.get("alg").is_none_or(|v| v == "RS256")
        })
        .ok_or_else(invalid)?;
    let n = decode(field(key, "n").ok_or_else(invalid)?)?;
    let e = decode(field(key, "e").ok_or_else(invalid)?)?;
    RsaPublicKeyComponents { n, e }
        .verify(
            &RSA_PKCS1_2048_8192_SHA256,
            signed.as_bytes(),
            &decode(sig)?,
        )
        .map_err(|_| invalid())?;
    let claims: Value = serde_json::from_slice(&decode(payload)?).map_err(|_| invalid())?;
    let clock = now() / 1000;
    let audience = &claims["aud"];
    let aud_ok = audience == client_id
        || audience.as_array().is_some_and(|aud| {
            aud.iter().any(|a| a == client_id) && (aud.len() == 1 || claims["azp"] == client_id)
        });
    if !aud_ok
        || claims["iss"] != issuer
        || claims.get("azp").is_some_and(|a| a != client_id)
        || claims["exp"].as_i64().is_none_or(|exp| exp <= clock)
        || claims
            .get("nbf")
            .is_some_and(|t| t.as_i64().is_none_or(|n| n > clock + 60))
        || claims
            .get("iat")
            .is_some_and(|t| t.as_i64().is_none_or(|n| n > clock + 60))
        || field(&claims, "sub").is_none()
        || nonce.is_some_and(|n| {
            !field(&claims, "nonce").is_some_and(|s| bool::from(s.as_bytes().ct_eq(n.as_bytes())))
        })
    {
        return Err(invalid());
    }
    Ok(claims)
}

async fn verify_identity(
    client: &Client,
    token: &str,
    client_id: &str,
    nonce: Option<&str>,
) -> Result<Value> {
    let issuer = issuer_base();
    let metadata = discovery(client, &issuer).await?;
    if metadata["jwks_uri"] != format!("{issuer}/.well-known/jwks.json") {
        return Err(invalid());
    }
    let keys = document(client, &issuer, "/.well-known/jwks.json").await?;
    verify(token, &keys, &issuer, client_id, nonce)
}

pub(super) enum TokenFailure {
    Terminal,
    Other(Fault),
}
impl From<Fault> for TokenFailure {
    fn from(fault: Fault) -> Self {
        Self::Other(fault)
    }
}

fn oauth_error(json: &Value) -> &str {
    json.get("error")
        .and_then(Value::as_str)
        .or_else(|| json.pointer("/error/code").and_then(Value::as_str))
        .or_else(|| json.get("code").and_then(Value::as_str))
        .unwrap_or("")
}

pub(super) fn invalid_refresh(code: &str) -> bool {
    matches!(
        code,
        "invalid_grant"
            | "invalid_refresh_token"
            | "token_expired"
            | "refresh_token_expired"
            | "refresh_token_invalidated"
            | "refresh_token_reused"
    )
}

async fn token_request(
    client: &Client,
    form: &[(&str, &str)],
    refresh: bool,
) -> std::result::Result<Value, TokenFailure> {
    let url = Url::parse(&format!("{}/api/accounts/oauth/token", issuer_base()))
        .map_err(|_| invalid())?;
    let response = crate::provider::effective_client(client, &url)?
        .post(url)
        .form(form)
        .timeout(Duration::from_secs(35))
        .send()
        .await
        .map_err(|_| {
            Fault::upstream_transport("ChatGPT token service could not be reached. Retry later.")
        })?;
    let status = response.status();
    let data = response.json::<Value>().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let code = oauth_error(&data);
        if refresh && matches!(status.as_u16(), 400 | 401 | 403) && invalid_refresh(code) {
            return Err(TokenFailure::Terminal);
        }
        return Err(Fault::upstream(match code {
            "invalid_grant"=>"The ChatGPT sign-in code expired. Sign in again using this registration.".to_owned(),
            "invalid_client"=>"ChatGPT rejected this app registration (invalid_client). Check the registration before retrying.".to_owned(),
            _=>format!("ChatGPT token request failed (HTTP {}). Retry later.",status.as_u16())
        }).into());
    }
    Ok(data)
}

async fn validate(
    client: &Client,
    data: Value,
    client_id: &str,
    nonce: Option<&str>,
    prior: Option<&Grant>,
) -> Result<Verified> {
    if !field(&data, "token_type").is_some_and(|s| s.eq_ignore_ascii_case("bearer")) {
        return Err(invalid());
    }
    let access_token = field(&data, "access_token").ok_or_else(invalid)?.to_owned();
    let exp = data["expires_in"]
        .as_i64()
        .filter(|n| (1..=86_400).contains(n))
        .ok_or_else(invalid)?;
    let mut earliest = data["earliest_refresh_at"].as_i64().unwrap_or(0);
    if earliest < 100_000_000_000 {
        earliest = earliest.saturating_mul(1000);
    }
    let expires_at = now() + exp * 1000;
    let scopes = match data.get("scope") {
        Some(Value::String(s)) => s.split_ascii_whitespace().map(str::to_owned).collect(),
        None => prior.map(|p| p.scopes.clone()).unwrap_or_default(),
        _ => Vec::new(),
    };
    let (id_token, subject, email, plan_type) = if let Some(token) = field(&data, "id_token") {
        let claims = verify_identity(client, token, client_id, nonce).await?;
        let subject = field(&claims, "sub").ok_or_else(invalid)?;
        if prior.is_some_and(|p| p.subject != subject) {
            return Err(invalid());
        }
        let email = field(&claims, "email")
            .filter(|v| v.len() <= 320)
            .map(str::to_owned);
        let plan = claims
            .pointer("/https:~1~1api.openai.com~1auth/chatgpt_plan_type")
            .and_then(Value::as_str)
            .filter(|v| v.len() <= 48)
            .map(str::to_owned);
        (token.to_owned(), subject.to_owned(), email, plan)
    } else {
        let old = prior.ok_or_else(invalid)?;
        (old.id_token.clone(), old.subject.clone(), None, None)
    };
    let refresh_token = field(&data, "refresh_token")
        .map(str::to_owned)
        .or_else(|| prior.and_then(|p| p.refresh_token.clone()));
    Ok(Verified {
        grant: Grant {
            client_id: client_id.to_owned(),
            subject,
            issuer: issuer_base(),
            api: api_base(),
            access_token,
            refresh_token,
            id_token,
            scopes,
            expires_at,
            earliest_refresh_at: earliest.min(expires_at),
        },
        email,
        plan_type,
    })
}

pub(super) async fn exchange(
    client: &Client,
    pending: &PendingLogin,
    client_id: &str,
    code: &str,
) -> Result<Verified> {
    let data = token_request(
        client,
        &[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("client_id", client_id),
            ("redirect_uri", &pending.redirect_uri),
            ("resource", RESOURCE),
            ("code_verifier", &pending.verifier),
        ],
        false,
    )
    .await
    .map_err(|failure| match failure {
        TokenFailure::Terminal => invalid(),
        TokenFailure::Other(err) => err,
    })?;
    validate(client, data, client_id, Some(&pending.nonce), None).await
}

pub(super) async fn refresh(
    client: &Client,
    old: &Grant,
) -> std::result::Result<Verified, TokenFailure> {
    let token = old.refresh_token.as_deref().ok_or(TokenFailure::Terminal)?;
    let data = token_request(
        client,
        &[
            ("grant_type", "refresh_token"),
            ("client_id", &old.client_id),
            ("refresh_token", token),
            ("resource", RESOURCE),
        ],
        true,
    )
    .await?;
    Ok(validate(client, data, &old.client_id, None, Some(old)).await?)
}

pub(super) async fn revoke(client: &Client, grant: &Grant) -> Result<()> {
    let Some(refresh) = grant.refresh_token.as_deref() else {
        return Ok(());
    };
    let metadata = discovery(client, &grant.issuer).await?;
    let endpoint = format!("{}/api/accounts/oauth/revoke", grant.issuer);
    if metadata["revocation_endpoint"] != endpoint {
        return Err(invalid());
    }
    let url = Url::parse(&endpoint).map_err(|_| invalid())?;
    let http = crate::provider::effective_client(client, &url)?;
    for attempt in 0..3 {
        match http
            .post(url.clone())
            .timeout(Duration::from_secs(6))
            .form(&[
                ("token", refresh),
                ("token_type_hint", "refresh_token"),
                ("client_id", &grant.client_id),
            ])
            .send()
            .await
        {
            Ok(res) if res.status() == StatusCode::OK => return Ok(()),
            Ok(res) if !res.status().is_server_error() => break,
            _ => {}
        }
        if attempt < 2 {
            tokio::time::sleep(Duration::from_millis(350 << attempt)).await;
        }
    }
    Err(Fault::upstream("Remote ChatGPT sign-out was not confirmed"))
}

/// Manual smoke check for a packaged host's public identity endpoints. No
/// subscriber credentials or user data are read or transmitted.
#[cfg(test)]
#[tokio::test]
#[ignore = "reaches OpenAI's public discovery and signing key endpoints"]
async fn public_openai_identity_metadata() -> anyhow::Result<()> {
    let issuer = "https://auth.openai.com";
    let client = crate::provider::client()?;
    let metadata = discovery(&client, issuer).await?;
    assert_eq!(
        metadata["authorization_endpoint"],
        format!("{issuer}/api/accounts/authorize")
    );
    assert_eq!(
        metadata["revocation_endpoint"],
        format!("{issuer}/api/accounts/oauth/revoke")
    );
    assert_eq!(
        metadata["jwks_uri"],
        format!("{issuer}/.well-known/jwks.json")
    );
    let jwks = document(&client, issuer, "/.well-known/jwks.json").await?;
    assert!(
        jwks["keys"]
            .as_array()
            .unwrap()
            .iter()
            .any(|k| k["kty"] == "RSA" && k["alg"] == "RS256" && k["kid"].is_string())
    );
    Ok(())
}
