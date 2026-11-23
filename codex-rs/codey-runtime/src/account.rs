use crate::{database, str_field};
use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use subtle::ConstantTimeEq;
use tokio::io::AsyncReadExt;
use uuid::Uuid;

pub async fn run() -> Result<()> {
    let mut input = Vec::new();
    tokio::io::stdin()
        .take(8192)
        .read_to_end(&mut input)
        .await?;
    let result = match serde_json::from_slice::<Value>(&input) {
        Ok(value) => open(&value)
            .await
            .unwrap_or_else(|error| json!({"error":error.to_string()})),
        Err(_) => json!({"error":"本机账号请求格式无效。"}),
    };
    input.fill(0);
    println!("{result}");
    Ok(())
}

async fn open(body: &Value) -> Result<Value> {
    let email = unicase::UniCase::new(str_field(body, "email").trim()).to_folded_case();
    let password = str_field(body, "password");
    let create = body["create"] == true;
    let email_format = Regex::new(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")?;
    ensure!(
        email.chars().count() <= 254 && email_format.is_match(&email),
        "请输入完整的邮箱地址。"
    );
    let length = password.chars().count();
    ensure!(
        (1..=256).contains(&length) && (!create || length >= 8),
        "请输入 CodeY 密码。新建账号至少需要 8 个字符。"
    );
    let directory = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .context("找不到本机账号目录")?
        .join("CodeY")
        .join("accounts");
    std::fs::create_dir_all(&directory)?;
    let db = database(&directory.join("accounts.sqlite3")).await?;
    sqlx::query("CREATE TABLE IF NOT EXISTS accounts(email TEXT PRIMARY KEY,salt BLOB NOT NULL,digest BLOB NOT NULL)")
        .execute(&db).await?;
    let stored: Option<(Vec<u8>, Vec<u8>)> =
        sqlx::query_as("SELECT salt,digest FROM accounts WHERE email=?")
            .bind(&email)
            .fetch_optional(&db)
            .await?;
    let salt = if create {
        Uuid::new_v4().as_bytes().to_vec()
    } else {
        stored
            .as_ref()
            .map_or(vec![0; 16], |(salt, _)| salt.clone())
    };
    let mut password = password.as_bytes().to_vec();
    let (salt, digest) = tokio::task::spawn_blocking(move || {
        let digest = pbkdf2::pbkdf2_hmac_array::<Sha256, 32>(&password, &salt, 600_000);
        password.fill(0);
        (salt, digest)
    })
    .await?;
    if create {
        let result = sqlx::query("INSERT OR IGNORE INTO accounts(email,salt,digest) VALUES(?,?,?)")
            .bind(&email)
            .bind(salt)
            .bind(digest.as_slice())
            .execute(&db)
            .await?;
        ensure!(
            result.rows_affected() == 1,
            "该邮箱已有本机账号，请选择登录。"
        );
    } else {
        let expected = stored
            .as_ref()
            .map_or(&[0; 32][..], |(_, digest)| digest.as_slice());
        ensure!(
            bool::from(digest.as_slice().ct_eq(expected)) && stored.is_some(),
            "邮箱或 CodeY 密码不正确。"
        );
    }
    let profile = directory.join(format!("{:x}", Sha256::digest(email.as_bytes())));
    for name in ["runtime", "codex-home", "workspace"] {
        std::fs::create_dir_all(profile.join(name))?;
    }
    Ok(json!({"profile":profile}))
}
