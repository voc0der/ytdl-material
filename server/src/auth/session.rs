//! The tokens a sign-in is answered with: JSON Web Tokens, signed with the server's secret.

use crate::app::App;
use crate::db::Filter;
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use std::sync::Mutex;

const DEFAULT_EXPIRATION: i64 = 86400;

fn now() -> i64 {
    js::now_ms() / 1000
}

fn mac(secret: &str, signed: &str) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC takes a key of any length");
    mac.update(signed.as_bytes());
    mac
}

fn sign(secret: &str, payload: &Value) -> String {
    let header = json!({"alg": "HS256", "typ": "JWT"});
    let part = |value| URL_SAFE_NO_PAD.encode(js::stringify(value));
    let signed = format!("{}.{}", part(&header), part(payload));
    let signature = URL_SAFE_NO_PAD.encode(mac(secret, &signed).finalize().into_bytes());
    format!("{signed}.{signature}")
}

/// What a token says, once its signature is checked and its own expiry has not passed. Only the
/// algorithm this server signs with is accepted, whatever the token names.
fn verify(secret: &str, token: &str) -> Option<Value> {
    let (signed, signature) = token.rsplit_once('.')?;
    let (header, payload) = signed.split_once('.')?;
    let read = |part: &str| serde_json::from_slice::<Value>(&URL_SAFE_NO_PAD.decode(part).ok()?).ok();
    if read(header)?.text("alg") != Some("HS256") {
        return None;
    }
    mac(secret, signed).verify_slice(&URL_SAFE_NO_PAD.decode(signature).ok()?).ok()?;
    let payload = read(payload)?;
    let time = |name| payload.field(name).map(|value| value.as_f64());
    let now = now() as f64;
    let expired = matches!(time("exp"), Some(expires) if expires.is_none_or(|expires| now >= expires));
    let early = matches!(time("nbf"), Some(starts) if starts.is_none_or(|starts| now < starts));
    (!expired && !early).then_some(payload)
}

/// How long a sign-in lasts, in seconds. Read when it is needed, so a change counts at once.
fn expiration(app: &App) -> i64 {
    static WARNED: Mutex<Option<String>> = Mutex::new(None);
    let configured = app.config.get("ytdl_jwt_expiration");
    let seconds = js::to_number(&configured).floor();
    if seconds > 0.0 && seconds <= 9_007_199_254_740_991.0 {
        return seconds as i64;
    }
    let configured = js::to_text(&configured);
    let mut warned = WARNED.lock().expect("logging never panics");
    if warned.as_ref() != Some(&configured) {
        log::warn(format!("JWT expiration value improperly set to {configured}, auto setting to 1 day."));
        *warned = Some(configured);
    }
    DEFAULT_EXPIRATION
}

/// When the sign-in a token belongs to began. One from before this was recorded counts from when
/// it was issued, so renewing it never makes the sign-in younger than it is.
fn began(payload: &Value) -> Option<i64> {
    let time = |name| payload.field(name).and_then(Value::as_i64);
    time("auth_time").or_else(|| time("iat"))
}

/// A token for one sign-in. `began` is given when a session is renewed, which keeps its end
/// where it was.
pub fn issue(app: &App, user: &Value, began: Option<i64>) -> String {
    let began = began.unwrap_or_else(now);
    let mut payload = json!({
        "user": user.value("uid"),
        "auth_time": began,
        "exp": began + expiration(app),
    });
    if user.is_truthy("session_epoch") {
        payload["epoch"] = user.value("session_epoch");
    }
    payload["iat"] = now().into();
    sign(&app.secret, &payload)
}

/// The account a token still speaks for, and when its sign-in began.
///
/// A session ends one login expiration after its sign-in however often it was renewed, and when
/// the account's epoch changes, as a new password or a new account under the same uid does.
pub async fn resolve(app: &App, token: &str) -> Result<Option<(Value, i64)>> {
    let Some(payload) = verify(&app.secret, token) else { return Ok(None) };
    let (Some(uid), Some(began)) = (payload.text("user"), began(&payload)) else { return Ok(None) };
    if now() >= began.saturating_add(expiration(app)) {
        return Ok(None);
    }
    let Some(user) = app.db.get("users", &Filter::by("uid", uid)).await? else { return Ok(None) };
    // A token without an epoch is good only while the account has none either.
    let epoch = |record: &Value, name| record.field(name).filter(|value| js::truthy(value)).cloned();
    Ok((epoch(&user, "session_epoch") == epoch(&payload, "epoch")).then_some((user, began)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_token_made_by_jsonwebtoken() {
        // jwt.sign({user: 'admin', auth_time: 1, iat: 1}, 'secret')
        let made = sign("secret", &json!({"user": "admin", "auth_time": 1, "iat": 1}));
        assert!(made.starts_with("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9."));
        assert_eq!(verify("secret", &made).unwrap()["user"], "admin");
        assert!(verify("other", &made).is_none());
    }

    #[test]
    fn refuses_what_was_changed_expired_or_unsigned() {
        let signed = |payload: Value| sign("secret", &payload);
        assert!(verify("secret", &signed(json!({"user": "a", "exp": 5}))).is_none());
        assert!(verify("secret", &signed(json!({"user": "a", "exp": "never"}))).is_none());
        assert!(verify("secret", &signed(json!({"user": "a", "nbf": 99_999_999_999_i64}))).is_none());
        let part = |value: Value| URL_SAFE_NO_PAD.encode(value.to_string());
        let unsigned = format!("{}.{}.", part(json!({"alg": "none"})), part(json!({"user": "admin"})));
        assert!(verify("secret", &unsigned).is_none());
        let good = signed(json!({"user": "a"}));
        let mut parts: Vec<_> = good.split('.').map(String::from).collect();
        parts[1] = part(json!({"user": "admin"}));
        assert!(verify("secret", &parts.join(".")).is_none());
        assert!(verify("secret", "").is_none() && verify("secret", "a.b").is_none());
    }
}
