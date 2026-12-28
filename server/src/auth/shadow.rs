//! One account standing in for another. The assignment is kept apart from the account's own role
//! and permissions, which are its again once the assignment ends.

use super::Access;
use crate::app::App;
use crate::db::Filter;
use crate::error::Result;
use crate::http::Request;
use crate::js::Fields;
use http::Method;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::sync::LazyLock;

fn policy(assignment: &Value) -> Option<&'static [&'static str]> {
    match assignment.text("access")? {
        "read_only" => Some(&["subscriptions"]),
        "full" => Some(&["filemanager", "subscriptions", "sharing", "advanced_download", "downloads_manager"]),
        _ => None,
    }
}

type Routes = LazyLock<HashSet<String>>;

fn routes(names: &str) -> HashSet<String> {
    names.split_whitespace().map(|name| format!("/api/{}", name.to_lowercase())).collect()
}

/// What only reads. Each is named, so that a route added later is not opened by accident.
static GET_ROUTES: Routes = LazyLock::new(|| routes("getMp3s getMp4s stream streamSubtitle trickplay rss"));
static READ_ROUTES: Routes = LazyLock::new(|| {
    routes(
        "getFile getAllFiles getDuplicateSummary getDuplicates getFullTwitchChat getAllCategories getSubscription
         getSubscriptions getSubscriptionChecks getPlaylist getPlaylists getSnipStatus getArchives downloadArchive
         downloadFileFromServer downloads download getFileFormats searchVideos getSharedLibraries getNotifications
         getComments getCommentRetrievalStatus getDiscoverOptions discover getSpotifyPlaylist getYouTubePlaylist",
    )
});
static WRITE_ROUTES: Routes = LazyLock::new(|| {
    routes(
        "downloadFile downloadFiles generateArgs removeNewestDuplicates removeDuplicates updateFile
         generateThumbnail updateConcurrentStream downloadTwitchChatByVODID enableSharing disableSharing
         incrementViewCount subscribe unsubscribe getSharedLinks deleteSharedLink createBurnLink
         deleteSubscriptionFile downloadVideosForSubscription updateSubscription checkSubscription
         redownloadSubscription cancelCheckSubscription createPlaylist addFileToPlaylist updatePlaylist
         deletePlaylist deleteFile snipFile deleteAllFiles importArchive deleteArchiveItems createPlaybackLink
         clearDownloads clearDownload pauseDownload pauseAllDownloads resumeDownload resumeAllDownloads
         retryDuplicateDownload restartDownload cancelDownload setNotificationsToRead deleteNotification
         deleteAllNotifications retrieveComments createStream syncSpotifyPlaylist syncYouTubePlaylist",
    )
});
/// What always acts on the account that signed in, even once the one it stands in for is gone.
static ACCOUNT_ROUTES: Routes = LazyLock::new(|| routes("stopShadow listAPITokens generateAPIToken revokeAPIToken"));
/// Reads that name what they are for in the path.
const NAMED_READS: [&str; 4] =
    ["/api/thumbnail/", "/api/subscriptionartwork/", "/api/resolveplayerlink/", "/api/streamremote/"];

fn may(method: &Method, path: &str, full: bool) -> bool {
    let path = path.strip_suffix('/').unwrap_or(path).to_lowercase();
    if method == Method::GET || method == Method::HEAD {
        let is_named =
            |prefix: &&str| path.strip_prefix(*prefix).is_some_and(|name| !name.is_empty() && !name.contains('/'));
        return GET_ROUTES.contains(&path) || NAMED_READS.iter().any(is_named);
    }
    method == Method::POST && (READ_ROUTES.contains(&path) || (full && WRITE_ROUTES.contains(&path)))
}

pub struct Session {
    pub user: Value,
    pub permissions: Option<Vec<String>>,
    unavailable: bool,
}

fn includes(user: &Value, list: &str, permission: &str) -> bool {
    user.list(list).iter().any(|held| held.as_str() == Some(permission))
}

/// Who an account acts as.
pub async fn resolve(app: &App, actor: &Value) -> Result<Session> {
    let Some(assignment) = actor.field("shadow").filter(|_| actor.is_truthy("shadow")) else {
        return Ok(Session { user: actor.clone(), permissions: None, unavailable: false });
    };
    let target = match assignment.text("target_uid") {
        Some(uid) => app.db.get("users", &Filter::by("uid", uid)).await?,
        None => None,
    };
    let policy = policy(assignment);
    let target_can_be = |target: &Value| target.value("uid") != actor.value("uid") && !target.is_truthy("shadow");
    let unavailable = policy.is_none() || !target.as_ref().is_some_and(target_can_be);
    let overridden = |permission: &str| {
        includes(actor, "permission_overrides", permission) && !includes(actor, "permissions", permission)
    };
    let permissions: Vec<String> = policy
        .filter(|_| !unavailable)
        .unwrap_or(&[])
        .iter()
        .filter(|permission| !overridden(permission))
        .map(|permission| permission.to_string())
        .collect();
    let target_uid = assignment.value("target_uid");
    let of_target = |name: &str| target.as_ref().map(|target| target.value(name));
    // The target's credentials, role and overrides stay its own.
    let mut user = json!({
        "uid": of_target("uid").unwrap_or_else(|| target_uid.clone()),
        "name": of_target("name").filter(crate::js::truthy).unwrap_or(target_uid),
    });
    if let Some(created) = of_target("created") {
        user["created"] = created;
    }
    user["role"] = "shadow".into();
    user["permissions"] = json!(permissions);
    user["permission_overrides"] = json!([]);
    user["shadow_session"] = json!({
        "actor_uid": actor.value("uid"),
        "actor_name": actor.value("name"),
        "access": assignment.value("access"),
        "unavailable": unavailable,
        // Anybody else stays on it until an administrator changes it in Settings.
        "can_stop": actor.text("role") == Some("admin"),
    });
    Ok(Session { user, permissions: Some(permissions), unavailable })
}

/// Puts a request on the account its caller stands in for, and checks that it may do that. The
/// assignment is read each time, so a change counts without a new sign-in.
pub async fn apply(app: &App, request: &mut Request) -> Result<Access> {
    let assigned = request.user.as_ref().is_some_and(|user| user.is_truthy("shadow"));
    let route = request.path.strip_suffix('/').unwrap_or(&request.path).to_lowercase();
    if !assigned || (request.method == Method::POST && ACCOUNT_ROUTES.contains(&route)) {
        return Ok(Access::Granted);
    }
    let actor = request.user.take().expect("just looked at");
    let session = resolve(app, &actor).await?;
    let full = actor["shadow"].text("access") == Some("full");
    request.actor = Some(actor);
    request.user = Some(session.user);
    request.permissions = session.permissions;
    if session.unavailable {
        let error = "The shadow target is unavailable until an administrator ends this assignment.";
        return Ok(Access::refused(403, error));
    }
    if may(&request.method, &request.path, full) {
        return Ok(Access::Granted);
    }
    Ok(Access::refused(403, "This action is not allowed while shadowing."))
}

/// Changes an account from the settings page. Gives what is wrong with the change, if anything.
pub async fn update_user(app: &App, change: &Value) -> Result<Option<&'static str>> {
    let _changing = app.accounts.lock().await;
    let Some(uid) = change.text("uid") else { return Ok(Some("A user id is required.")) };
    let Some(user) = app.db.get("users", &Filter::by("uid", uid)).await? else {
        return Ok(Some("The account does not exist."));
    };
    let mut updates = Map::new();
    if let Some(name) = change.field("name") {
        let name = name.as_str().map(crate::js::trim).filter(|name| !name.is_empty());
        let Some(name) = name else { return Ok(Some("A name is required.")) };
        updates.insert("name".into(), name.into());
    }
    if let Some(role) = change.field("role") {
        let known = match role.as_str() {
            Some(role) => app.db.get("roles", &Filter::by("key", role)).await?.is_some(),
            None => false,
        };
        if !known {
            return Ok(Some("Unknown role."));
        }
        updates.insert("role".into(), role.clone());
    }
    if let Some(assignment) = change.field("shadow") {
        if !assignment.is_null() {
            let target = assignment.text("target_uid").filter(|_| policy(assignment).is_some());
            let Some(target) = target else { return Ok(Some("Select a target and shadow access level.")) };
            if Some(target) == user.text("uid") {
                return Ok(Some("An account cannot shadow itself."));
            }
            let Some(target) = app.db.get("users", &Filter::by("uid", target)).await? else {
                return Ok(Some("The shadow target does not exist."));
            };
            if target.is_truthy("shadow") {
                return Ok(Some("Choose an account that is not shadowing another account."));
            }
            if app.db.get("users", &Filter::by("shadow.target_uid", uid)).await?.is_some() {
                return Ok(Some("Remove assignments targeting this account before it can shadow another account."));
            }
        }
        let kept = assignment
            .is_object()
            .then(|| json!({"target_uid": assignment.value("target_uid"), "access": assignment.value("access")}));
        updates.insert("shadow".into(), kept.into());
    }
    app.db.update("users", &Filter::by("uid", uid), Value::Object(updates)).await?;
    Ok(None)
}

/// Ends every assignment to a deleted account, which would pass to a later one with its uid.
pub async fn end_assignments_to(app: &App, uid: &str) -> Result<()> {
    let _changing = app.accounts.lock().await;
    app.db.update_all("users", &Filter::by("shadow.target_uid", uid), json!({"shadow": null})).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_that_only_reads_writes_nothing() {
        for (method, path, full, allowed) in [
            (Method::POST, "/api/getAllFiles", false, true),
            (Method::POST, "/API/getallfiles/", false, true),
            (Method::POST, "/api/deleteFile", false, false),
            (Method::POST, "/api/deleteFile", true, true),
            (Method::POST, "/api/getUsers", true, false),
            (Method::POST, "/api/setConfig", true, false),
            (Method::GET, "/api/thumbnail/abc", false, true),
            (Method::HEAD, "/api/stream", false, true),
            (Method::GET, "/api/thumbnail/", false, false),
            (Method::GET, "/api/thumbnail/a/b", false, false),
            (Method::GET, "/api/getFile", true, false),
            (Method::DELETE, "/api/adminAPIKey/1", true, false),
        ] {
            assert_eq!(may(&method, path, full), allowed, "{method} {path}");
        }
    }
}
