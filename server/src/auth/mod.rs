//! Who is calling, and what they may do.
//!
//! Establishing who and asking whether they may are separate steps, and a route names both. In
//! single-user mode there are no accounts, so nobody is asked anything.

pub mod accounts;
pub mod header;
pub mod ldap;
pub mod oidc;
pub mod session;
pub mod shadow;
pub mod tokens;

pub use accounts::NewUser;

use crate::app::App;
use crate::db::Filter;
use crate::error::{Error, Result};
use crate::http::{Request, Response};
use crate::js::Fields;
use crate::library::{playback, playlists, shares};
use crate::{data, log};
use serde_json::{Map, Value, json};

pub enum Access {
    Granted,
    Refused(Response),
}

impl Access {
    pub fn refused(status: u16, error: &str) -> Self {
        Self::Refused(Response::refusal(status, error))
    }

    fn unauthorized() -> Self {
        Self::Refused(Response::status(401))
    }
}

/// How a route finds out who is calling.
#[derive(Clone, Copy, PartialEq)]
pub enum Identity {
    /// It does not ask.
    Unasked,
    /// A credential is looked at when there is one, and one that is no good is as none.
    IfPresent,
    /// A credential or a share link is needed.
    Needed,
    /// The same, or a playback link, which is good for one file on this route alone.
    NeededOrPlaybackLink,
}

/// What the caller has to be.
#[derive(Clone, Copy, PartialEq)]
pub enum Need {
    Nothing,
    SignedIn,
    SignedInOrShared,
    Admin,
    Permission(&'static str),
}

#[derive(Clone, Copy)]
pub struct Guard {
    pub identity: Identity,
    pub need: Need,
    /// A profile token does not do: it could make itself a replacement.
    pub no_token: bool,
    /// The request may name another account's library to read from.
    pub library: bool,
}

impl Guard {
    const fn new(identity: Identity, need: Need) -> Self {
        Self { identity, need, no_token: false, library: false }
    }

    pub const OPEN: Self = Self::new(Identity::Unasked, Need::Nothing);
    pub const IF_PRESENT: Self = Self::new(Identity::IfPresent, Need::Nothing);
    pub const IDENTIFIED: Self = Self::new(Identity::Needed, Need::Nothing);
    pub const SIGNED_IN: Self = Self::new(Identity::Needed, Need::SignedIn);
    pub const SHARED: Self = Self::new(Identity::Needed, Need::SignedInOrShared);
    pub const STREAM: Self = Self::new(Identity::NeededOrPlaybackLink, Need::SignedInOrShared);
    pub const ADMIN: Self = Self::new(Identity::Needed, Need::Admin);

    pub const fn may(permission: &'static str) -> Self {
        Self::new(Identity::Needed, Need::Permission(permission))
    }

    pub const fn without_token(mut self) -> Self {
        self.no_token = true;
        self
    }

    pub const fn of_library(mut self) -> Self {
        self.library = true;
        self
    }

    pub async fn check(&self, app: &'static App, request: &mut Request) -> Result<Access> {
        if self.identity == Identity::NeededOrPlaybackLink && request.query.contains_key("playback_token") {
            if let Access::Refused(response) = playback::authorize(app, request).await? {
                return Ok(Access::Refused(response));
            }
            return self.library(app, request).await;
        }
        if !app.config.multi_user() {
            return Ok(Access::Granted);
        }
        if let Access::Refused(response) = identify(app, request, self.identity).await? {
            return Ok(Access::Refused(response));
        }
        if let Access::Refused(response) = self.needed(app, request).await? {
            return Ok(Access::Refused(response));
        }
        if self.no_token && request.with_api_token {
            return Ok(Access::Refused(Response::status(403)));
        }
        self.library(app, request).await
    }

    async fn needed(&self, app: &App, request: &Request) -> Result<Access> {
        let refused = |status, error: &str| {
            log::error(format!("Refusing {} {}: {error}", request.method, request.path));
            Ok(Access::refused(status, error))
        };
        let signed_in = request.user.is_some();
        match self.need {
            Need::Nothing => Ok(Access::Granted),
            Need::SignedInOrShared if request.shared => Ok(Access::Granted),
            _ if !signed_in => refused(401, "Authentication required"),
            Need::SignedIn | Need::SignedInOrShared => Ok(Access::Granted),
            Need::Admin if request.is_admin() => Ok(Access::Granted),
            Need::Admin => refused(403, "Administrator access required"),
            Need::Permission(permission) => {
                if may(app, request, permission).await? {
                    return Ok(Access::Granted);
                }
                refused(403, &format!("Missing the '{permission}' permission"))
            }
        }
    }

    /// Resolves whose library a read is for. Anybody else's needs an owner who shares it, and is
    /// refused otherwise rather than answered from the caller's own.
    async fn library(&self, app: &App, request: &mut Request) -> Result<Access> {
        let Some(asked) = request.query.get("library").filter(|_| self.library && app.config.multi_user()) else {
            return Ok(Access::Granted);
        };
        let refused = |status, error: &str| {
            log::warn(format!("Refusing {} {}: {error}", request.method, request.path));
            Ok(Access::refused(status, error))
        };
        let Some(asked) = asked.as_str() else { return refused(400, "library must be a single user id") };
        if asked.is_empty() {
            return Ok(Access::Granted);
        }
        let Some(caller) = &request.user else { return refused(401, "Authentication required to browse a library") };
        if caller.text("uid") == Some(asked) {
            return Ok(Access::Granted);
        }
        let owner = app.db.get("users", &Filter::by("uid", asked)).await?;
        if !owner.is_some_and(|owner| owner.is_true("library_shared")) {
            return refused(403, "That library is not shared");
        }
        request.library_owner = Some(asked.to_string());
        Ok(Access::Granted)
    }
}

/// Whether the caller has a permission. An administrator is not a special case: the role holds
/// every permission, and one taken away from an administrator is meant to be gone.
pub async fn may(app: &App, request: &Request, permission: &str) -> Result<bool> {
    if !app.config.multi_user() {
        return Ok(true);
    }
    if let Some(permissions) = &request.permissions {
        return Ok(permissions.iter().any(|held| held == permission));
    }
    let Some(uid) = request.user_uid() else { return Ok(false) };
    let allowed = accounts::permissions(app, uid).await?.iter().any(|held| held == permission);
    if !allowed {
        log::verbose(format!("User {uid} failed to get permission {permission}"));
    }
    Ok(allowed)
}

/// The token of an Authorization header that holds one bearer token and nothing else.
fn bearer(request: &Request) -> Option<&str> {
    let (scheme, token) = request.header("authorization")?.split_once(' ')?;
    let token = token.trim_start_matches(' ');
    let one = scheme.eq_ignore_ascii_case("bearer") && !token.is_empty() && !token.contains(char::is_whitespace);
    one.then_some(token)
}

pub fn has_admin_key(app: &App, request: &Request) -> bool {
    bearer(request).is_some_and(|token| tokens::is_admin_key(app, token))
}

/// Who may call without having signed in: whoever is trying to.
fn is_open_path(path: &str) -> bool {
    ["/api/auth/register", "/api/auth/oidc/login", "/api/auth/oidc/callback", "/api/auth/oidc/status"]
        .iter()
        .any(|open| path.contains(open))
}

/// The routes a share link reaches, matched whole.
const SHARED_PATHS: [&str; 7] = [
    "/api/getFile",
    "/api/stream",
    "/api/streamSubtitle",
    "/api/trickplay",
    "/api/getPlaylist",
    "/api/downloadFileFromServer",
    "/api/getComments",
];

/// Where a request names a share: the query of a read, and the body of anything else, which is
/// where the route goes on to read what it acts on.
fn share_named(request: &Request) -> Option<Map<String, Value>> {
    if !SHARED_PATHS.contains(&request.path.as_str()) {
        return None;
    }
    let named = if request.is_read() { Some(&request.query) } else { request.body.as_ref().and_then(Value::as_object) };
    named.filter(|named| named.is_truthy("uuid")).cloned()
}

async fn is_open_share(app: &App, share: &Map<String, Value>) -> Result<bool> {
    let is_id = |name: &&str| share.field(name).is_none_or(|value| value.is_null() || value.is_string());
    let (uid, playlist_id) = (share.filled("uid"), share.filled("playlist_id"));
    if !["uuid", "uid", "playlist_id", "sub_id"].iter().all(is_id) || (uid.is_none() && playlist_id.is_none()) {
        return Ok(false);
    }
    let owner = share.text("uuid");
    let Some(playlist_id) = playlist_id else {
        let filter = Filter::by("uid", share.value("uid")).and("user_uid", share.value("uuid"));
        return Ok(app.db.get("files", &filter).await?.is_some_and(|file| shares::is_shared(&file)));
    };
    // A shared playlist opens the files that are in it, and not the rest of its owner's.
    let playlist = playlists::get(app, playlist_id, owner, true).await?;
    Ok(playlist.is_some_and(|playlist| {
        uid.is_none_or(|uid| playlist.list("uids").iter().any(|listed| listed.as_str() == Some(uid)))
    }))
}

async fn sign_in_with_token(app: &'static App, request: &mut Request) -> Result<bool> {
    let Some(token) = bearer(request) else { return Ok(false) };
    let path = request.path.strip_suffix('/').unwrap_or(&request.path);
    let user = tokens::resolve(app, token, path.eq_ignore_ascii_case("/api/rss")).await?;
    request.with_api_token = user.is_some();
    request.user = user;
    Ok(request.with_api_token)
}

/// Signs in with the session token in the query.
pub async fn sign_in_with_session(app: &App, request: &mut Request) -> Result<bool> {
    let session = match request.query.filled("jwt") {
        Some(token) => session::resolve(app, token).await?,
        None => None,
    };
    let Some((user, began)) = session else { return Ok(false) };
    request.user = Some(user);
    request.signed_in_at = Some(began);
    Ok(true)
}

async fn identify(app: &'static App, request: &mut Request, identity: Identity) -> Result<Access> {
    if identity == Identity::Unasked {
        return Ok(Access::Granted);
    }
    if has_admin_key(app, request) {
        return with_admin_key(app, request).await;
    }
    let optional = identity == Identity::IfPresent || is_open_path(&request.path);
    let share = share_named(request).filter(|_| identity != Identity::IfPresent);
    if let Some(share) = share {
        request.shared = is_open_share(app, &share).await?;
        return Ok(if request.shared { Access::Granted } else { Access::unauthorized() });
    }
    let known = if bearer(request).is_some() {
        sign_in_with_token(app, request).await?
    } else {
        sign_in_with_session(app, request).await?
    };
    if !known && !optional {
        return Ok(Access::unauthorized());
    }
    shadow::apply(app, request).await
}

/// The admin key acts on the library it names, without changing whose it is.
async fn with_admin_key(app: &App, request: &mut Request) -> Result<Access> {
    let owner = match request.query.get("library") {
        None => "admin".to_string(),
        Some(owner) => {
            let owner = owner.as_str().filter(|owner| accounts::is_safe_uid(owner)).map(String::from);
            let known = match &owner {
                Some(owner) => app.db.get("users", &Filter::by("uid", owner.as_str())).await?.is_some(),
                None => false,
            };
            match owner.filter(|_| known) {
                Some(owner) => owner,
                None => return Ok(Access::refused(400, "Select an existing account for the library.")),
            }
        }
    };
    request.with_admin_key = true;
    request.permissions = Some(data::AVAILABLE_PERMISSIONS.iter().map(|permission| permission.to_string()).collect());
    request.user = Some(json!({"uid": owner, "role": "admin"}));
    Ok(Access::Granted)
}

/// The uid of the caller, for a handler that only a signed-in one reaches.
pub fn caller(request: &Request) -> Result<&str> {
    request.user_uid().ok_or_else(|| Error::refused(401, "Authentication required"))
}
