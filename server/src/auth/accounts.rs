//! Accounts: making and removing them, their passwords, and what they may do.

use super::{session, shadow};
use crate::app::App;
use crate::data;
use crate::db::Filter;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::{log, subscriptions};
use serde_json::{Value, json};
use std::path::Path;

const HASH_ROUNDS: u32 = 10;

pub struct NewUser<'a> {
    pub uid: &'a str,
    pub name: &'a str,
    pub hash: Option<String>,
    pub method: &'a str,
    pub role: &'a str,
}

pub fn new_user(user: NewUser) -> Value {
    json!({
        "name": user.name,
        "uid": user.uid,
        "passhash": user.hash,
        "files": [],
        "playlists": [],
        "subscriptions": [],
        "created": js::now_ms(),
        "role": user.role,
        "permissions": [],
        "permission_overrides": [],
        "auth_method": user.method,
        // Its own, so tokens left over from a deleted account with this uid do not work for it.
        "session_epoch": js::uuid(),
    })
}

/// Letters, digits and . _ @ -, which is what a provider's user name may hold.
pub fn is_plain_uid(uid: &str) -> bool {
    !matches!(uid, "" | "." | "..") && uid.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._@-".contains(&byte))
}

/// Whether a uid can name a folder without leading out of the one it is in. Wider than the plain
/// form, because accounts exist whose uids hold other punctuation.
pub fn is_safe_uid(uid: &str) -> bool {
    !js::trim(uid).is_empty() && !matches!(uid, "." | "..") && !uid.contains(['/', '\\', '\0'])
}

async fn hash(password: &str) -> Result<String> {
    let password = password.to_string();
    Ok(tokio::task::spawn_blocking(move || bcrypt::hash(password, HASH_ROUNDS)).await??)
}

async fn matches(password: &str, hash: &str) -> bool {
    let (password, hash) = (password.to_string(), hash.to_string());
    let checked = tokio::task::spawn_blocking(move || bcrypt::verify(password, &hash).unwrap_or(false));
    checked.await.unwrap_or(false)
}

/// Makes an account with a password. Gives None, and logs why, when it cannot be made.
pub async fn register(app: &App, uid: &Value, name: &str, password: &str) -> Result<Option<Value>> {
    let Some(uid) = uid.as_str().filter(|uid| is_safe_uid(uid)) else {
        log::error(format!(
            "Registration failed: the uid {} is unusable. A uid must be a non-empty string, and cannot be '.', '..', \
             or contain a path separator.",
            js::stringify(uid)
        ));
        return Ok(None);
    };
    let hash = hash(password).await?;
    // Two registrations at once would otherwise both find the name free.
    let _changing = app.accounts.lock().await;
    if app.db.get("users", &Filter::by("uid", uid)).await?.is_some() {
        log::error("Registration failed: UID is already taken!");
        return Ok(None);
    }
    if app.db.get("users", &Filter::by("name", name)).await?.is_some() {
        log::error("Registration failed: User name is already taken!");
        return Ok(None);
    }
    let role = if uid == "admin" { "admin" } else { "user" };
    let user = new_user(NewUser { uid, name, hash: Some(hash), method: "internal", role });
    app.db.insert("users", user.clone()).await?;
    log::verbose(format!("New user created: {name}"));
    Ok(Some(user))
}

/// The account a name and password belong to.
pub async fn sign_in(app: &App, name: &str, password: &str) -> Result<Option<Value>> {
    let Some(user) = app.db.get("users", &Filter::by("name", name)).await? else {
        if app.config.text("ytdl_auth_method") == "internal" {
            log::error(format!("User {} not found", log::quote(name)));
        }
        return Ok(None);
    };
    if user.filled("auth_method").is_some_and(|method| method != "internal") {
        return Ok(None);
    }
    let Some(hash) = user.filled("passhash") else { return Ok(None) };
    Ok(matches(password, hash).await.then_some(user))
}

pub async fn has_password(app: &App, uid: &str, password: Option<&str>) -> Result<bool> {
    let Some(password) = password.filter(|password| !password.is_empty()) else { return Ok(false) };
    let user = app.db.get("users", &Filter::by("uid", uid)).await?;
    match user.as_ref().and_then(|user| user.filled("passhash")) {
        Some(hash) => Ok(matches(password, hash).await),
        None => Ok(false),
    }
}

/// Sets a password, and ends every session that was signed in with the old one.
pub async fn change_password(app: &App, uid: &Value, password: &str) -> Result<()> {
    let changes = json!({"passhash": hash(password).await?, "session_epoch": js::uuid()});
    app.db.update("users", &Filter::by("uid", uid.clone()), changes).await
}

/// Removes an account. Says whether there was one.
pub async fn delete(app: &App, uid: &Value) -> Result<bool> {
    let Some(uid) = uid.as_str() else { return Err(Error::missing("uid")) };
    if !is_safe_uid(uid) {
        log::error(format!("Refusing to delete user folder with unsafe uid path: {uid}"));
        return Ok(false);
    }
    let filter = Filter::by("uid", uid);
    if app.db.get("users", &filter).await?.is_none() {
        log::error(format!("Could not find user with uid {uid}"));
        return Ok(false);
    }
    // The Node server looks for the folder inside its own, so it never finds one the config gives
    // in full, and the account's media stays. It stays here too, and the log says so.
    let folder = app.config.text("ytdl_users_base_path");
    let folder = Path::new(&folder).join(uid);
    if folder.is_absolute() {
        if folder.exists() {
            log::warn(format!("The media of the deleted account '{uid}' was left in {}.", folder.display()));
        }
    } else if folder.exists() {
        tokio::fs::remove_dir_all(app.folder.join(&folder)).await?;
    }
    app.db.remove("users", &filter).await?;
    subscriptions::stop_all_of(app, uid).await?;
    shadow::end_assignments_to(app, uid).await?;
    Ok(true)
}

/// A user record as it may leave the server: without the hash of its password.
pub fn presentable(mut user: Value) -> Value {
    js::remove_path(&mut user, "passhash");
    user
}

/// What a sign-in is answered with. `began` is given when a session is renewed.
pub async fn sign_in_answer(app: &App, user: &Value, began: Option<i64>) -> Result<Value> {
    let token = session::issue(app, user, began);
    let acting = shadow::resolve(app, user).await?;
    let permissions = match acting.permissions {
        Some(permissions) => permissions,
        None => permissions(app, user.text("uid").unwrap_or("")).await?,
    };
    Ok(json!({
        "user": presentable(acting.user),
        "token": token,
        "permissions": permissions,
        "available_permissions": *data::AVAILABLE_PERMISSIONS,
    }))
}

/// Adds the roles every server has, when they are missing.
pub async fn set_up_roles(app: &App) -> Result<()> {
    let user: &[&str] = &["filemanager", "subscriptions", "sharing"];
    for (key, permissions) in [("admin", &data::AVAILABLE_PERMISSIONS[..]), ("user", user)] {
        if app.db.get("roles", &Filter::by("key", key)).await?.is_none() {
            app.db.insert("roles", json!({"key": key, "permissions": permissions})).await?;
        }
    }
    Ok(())
}

fn holds(record: &Value, list: &str, permission: &str) -> bool {
    record.list(list).iter().any(|held| held.as_str() == Some(permission))
}

/// Sets which permissions a record lists, one permission at a time.
fn list_with(record: &Value, list: &str, permission: &str, listed: bool) -> Value {
    let mut permissions: Vec<Value> =
        record.list(list).iter().filter(|held| held.as_str() != Some(permission)).cloned().collect();
    if listed {
        permissions.push(permission.into());
    }
    permissions.into()
}

/// 'yes' or 'no' override what the account's role says. Anything else leaves it to the role.
pub async fn change_user_permission(app: &App, uid: &Value, permission: &str, setting: &str) -> Result<()> {
    let _changing = app.accounts.lock().await;
    let filter = Filter::by("uid", uid.clone());
    let Some(user) = app.db.get("users", &filter).await? else { return Ok(()) };
    let (granted, overridden) = (setting == "yes", setting == "yes" || setting == "no");
    let changes = json!({
        "permissions": list_with(&user, "permissions", permission, granted),
        "permission_overrides": list_with(&user, "permission_overrides", permission, overridden),
    });
    app.db.update("users", &filter, changes).await
}

pub async fn change_role_permission(app: &App, role: &Value, permission: &str, granted: bool) -> Result<()> {
    let _changing = app.accounts.lock().await;
    let filter = Filter::by("key", role.clone());
    let Some(role) = app.db.get("roles", &filter).await? else { return Ok(()) };
    let changes = json!({"permissions": list_with(&role, "permissions", permission, granted)});
    app.db.update("roles", &filter, changes).await
}

/// Everything an account may do. An override, either way, is the last word, and otherwise its
/// role decides. When the role is missing nothing is allowed, whatever is overridden.
pub async fn permissions(app: &App, uid: &str) -> Result<Vec<String>> {
    let Some(user) = app.db.get("users", &Filter::by("uid", uid)).await? else {
        log::error(format!("Cannot resolve permissions: user {uid} does not exist."));
        return Ok(Vec::new());
    };
    let role = match user.filled("role") {
        Some(key) => {
            let role = app.db.get("roles", &Filter::by("key", key)).await?;
            if role.is_none() {
                log::error(format!("Role {key} does not exist!"));
            }
            role
        }
        None => {
            log::error("Cannot resolve permissions: user has no role.");
            None
        }
    };
    let Some(role) = role else {
        log::error(format!("Refusing every permission for {uid}: their role could not be resolved."));
        return Ok(Vec::new());
    };
    let allowed = |permission: &&&str| {
        let decided_by = if holds(&user, "permission_overrides", permission) { &user } else { &role };
        holds(decided_by, "permissions", permission)
    };
    Ok(data::AVAILABLE_PERMISSIONS.iter().filter(allowed).map(|permission| permission.to_string()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_uid_cannot_lead_out_of_its_folder() {
        for uid in ["", " ", ".", "..", "a/b", "a\\b", "a\0"] {
            assert!(!is_safe_uid(uid), "{uid:?}");
        }
        assert!(is_safe_uid("Ann O'Neil") && !is_plain_uid("Ann O'Neil") && is_plain_uid("ann@example.com"));
    }

    #[test]
    fn a_permission_is_listed_once() {
        let record = json!({"permissions": ["sharing", "settings", "sharing"]});
        assert_eq!(list_with(&record, "permissions", "sharing", true), json!(["settings", "sharing"]));
        assert_eq!(list_with(&record, "permissions", "sharing", false), json!(["settings"]));
        assert_eq!(list_with(&json!({}), "permissions", "sharing", true), json!(["sharing"]));
    }
}
