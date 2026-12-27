//! Credentials for programs: tokens that belong to an account, and the server's admin key.

use crate::app::App;
use crate::db::Filter;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

const PREFIX: &str = "ytdl_";
const ADMIN_PREFIX: &str = "ytdl_admin_";
const MOST_PER_USER: usize = 10;
const LONGEST_LABEL: usize = 64;
/// Where users.json keeps the admin key's hash.
const ADMIN_RECORD: &str = "admin_api_key";

fn hash(token: &str) -> String {
    Sha256::digest(token).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A secret of 256 random bits, with a prefix that names it wherever it turns up.
fn generate(prefix: &str) -> String {
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>()))
}

/// 32 random bytes, for a link that is good for one file.
pub fn random_text() -> String {
    generate("")
}

fn is_generated(token: &str, prefix: &str) -> bool {
    token.strip_prefix(prefix).is_some_and(|secret| {
        secret.len() == 43 && secret.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
    })
}

/// Compares without the time taken saying how much of it matched. The hashes hide the length.
pub fn is_same_secret(given: &str, expected: &str) -> bool {
    bool::from(Sha256::digest(given).ct_eq(&Sha256::digest(expected)))
}

/// What an owner may see of a token. Never its hash.
fn present(record: &Value) -> Value {
    json!({
        "id": record.value("id"),
        "label": record.text("label").unwrap_or(""),
        "type": record.filled("type").unwrap_or("api"),
        "created": record.value("created"),
        "last_used": record.field("last_used").filter(|time| js::truthy(time)),
    })
}

pub async fn list(app: &App, owner: &str) -> Result<Vec<Value>> {
    let mut records = app.db.find("api_tokens", &Filter::by("user_uid", owner)).await?;
    let created = |record: &Value| record.field("created").and_then(Value::as_f64).unwrap_or(0.0);
    records.sort_by(|left, right| created(right).total_cmp(&created(left)));
    Ok(records.iter().map(present).collect())
}

/// Makes a token, or says why not. This is the only time the token itself is given.
pub async fn issue(
    app: &App,
    owner: &str,
    label: Option<&Value>,
    kind: Option<&Value>,
) -> Result<std::result::Result<Value, String>> {
    let kind = kind.map_or(Some("api"), Value::as_str).filter(|kind| ["api", "rss"].contains(kind));
    let Some(kind) = kind else { return Ok(Err("Unknown API token type.".into())) };
    // Two requests at once would otherwise both find room for one more.
    let _changing = app.accounts.lock().await;
    if app.db.get("users", &Filter::by("uid", owner)).await?.is_none() {
        return Ok(Err("An existing account is required to issue a profile token.".into()));
    }
    if app.db.count("api_tokens", &Filter::by("user_uid", owner)).await? >= MOST_PER_USER {
        log::error(format!("Refusing to generate an API token for {owner}: the limit of {MOST_PER_USER} is reached."));
        return Ok(Err(format!("You already have {MOST_PER_USER} tokens. Revoke one first.")));
    }
    let token = generate(PREFIX);
    let label = label.and_then(Value::as_str).unwrap_or("");
    let record = json!({
        "id": js::uuid(),
        "user_uid": owner,
        "label": js::slice_to(js::trim(label), LONGEST_LABEL),
        "type": kind,
        "hash": hash(&token),
        "created": js::now_ms(),
        "last_used": null,
    });
    let presented = present(&record);
    app.db.insert("api_tokens", record).await?;
    log::verbose(format!("Generated an API token for {owner}."));
    let mut answer = json!({"token": token});
    answer.as_object_mut().expect("an object").extend(presented.as_object().expect("an object").clone());
    Ok(Ok(answer))
}

/// Revokes one of the owner's own tokens. Says whether there was one.
pub async fn revoke(app: &App, owner: &str, id: &str) -> Result<bool> {
    let filter = Filter::by("id", id).and("user_uid", owner);
    if id.is_empty() || app.db.get("api_tokens", &filter).await?.is_none() {
        return Ok(false);
    }
    app.db.remove("api_tokens", &filter).await?;
    Ok(true)
}

pub async fn revoke_all(app: &App, owner: &str) -> Result<()> {
    app.db.remove("api_tokens", &Filter::by("user_uid", owner)).await
}

/// The account a token belongs to. It is looked up by its hash, so there is no comparison of
/// secrets to time. One made for feeds only counts where `feed` says it is a feed being asked for.
pub async fn resolve(app: &'static App, token: &str, feed: bool) -> Result<Option<Value>> {
    if !is_generated(token, PREFIX) {
        return Ok(None);
    }
    let Some(record) = app.db.get("api_tokens", &Filter::by("hash", hash(token))).await? else { return Ok(None) };
    let allowed = match record.filled("type") {
        None | Some("api") => true,
        Some("rss") => feed,
        Some(_) => false,
    };
    let id = record.value("id");
    let Some(owner) = record.text("user_uid").filter(|_| allowed) else { return Ok(None) };
    let Some(user) = app.db.get("users", &Filter::by("uid", owner)).await? else {
        // The account is gone, and its token opens nothing.
        app.db.remove("api_tokens", &Filter::by("id", id)).await?;
        return Ok(None);
    };
    tokio::spawn(async move {
        let used = Filter::by("id", id.clone());
        if app.db.update("api_tokens", &used, json!({"last_used": js::now_ms()})).await.is_err() {
            log::warn(format!("Could not record last use of API token {}.", js::to_text(&id)));
        }
    });
    Ok(Some(user))
}

fn admin_key_from_env() -> Option<String> {
    let key = std::env::var("ytdl_admin_api_key").or_else(|_| std::env::var("YTDL_ADMIN_API_KEY"));
    key.ok().filter(|key| !key.is_empty())
}

pub fn admin_key_status(app: &App) -> Value {
    if admin_key_from_env().is_some() {
        return json!({"source": "environment"});
    }
    match app.users_file.get(ADMIN_RECORD) {
        record if js::truthy(&record) => json!({"source": "generated", "id": record.value("id")}),
        _ => json!({"source": "unset"}),
    }
}

pub fn is_admin_key(app: &App, token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    if let Some(key) = admin_key_from_env() {
        return is_same_secret(token, &key);
    }
    let expected = app.users_file.get(ADMIN_RECORD);
    is_generated(token, ADMIN_PREFIX)
        && expected.filled("hash").is_some_and(|expected| is_same_secret(&hash(token), expected))
}

/// Makes the admin key, or gives None when there is one already.
pub fn generate_admin_key(app: &App) -> Result<Option<Value>> {
    if admin_key_from_env().is_some() {
        return Ok(None);
    }
    let token = generate(ADMIN_PREFIX);
    let id = js::uuid();
    let taken = app.users_file.change(|root| {
        let taken = root.get(ADMIN_RECORD).is_some_and(js::truthy);
        if !taken {
            root.insert(ADMIN_RECORD.into(), json!({"id": id, "hash": hash(&token)}));
        }
        taken
    })?;
    Ok((!taken).then(|| json!({"source": "generated", "id": id, "token": token})))
}

/// Revokes the generated key, as long as it is still the one that was asked about.
pub fn revoke_admin_key(app: &App, id: &str) -> Result<bool> {
    if admin_key_from_env().is_some() {
        return Ok(false);
    }
    app.users_file.change(|root| {
        let current = root.get(ADMIN_RECORD).and_then(|record| record.text("id")) == Some(id);
        if current {
            root.insert(ADMIN_RECORD.into(), Value::Null);
        }
        current
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_secrets_are_recognized() {
        let token = generate(PREFIX);
        assert!(is_generated(&token, PREFIX) && !is_generated(&token, ADMIN_PREFIX));
        assert!(is_generated(&generate(ADMIN_PREFIX), ADMIN_PREFIX));
        assert!(!is_generated(&format!("{token}x"), PREFIX) && !is_generated("ytdl_", PREFIX));
        assert_ne!(token, generate(PREFIX));
        assert_eq!(hash("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
}
