//! Signing in, and managing accounts.

use super::routes;
use crate::app::App;
use crate::auth::{Guard, accounts, caller, ldap, oidc, session, shadow, tokens};
use crate::db::Filter;
use crate::error::Result;
use crate::http::{Request, Response, encode_component};
use crate::js::{self, Fields};
use crate::log;
use http::header;
use serde_json::{Value, json};

routes! {
    GET "/api/auth/oidc/status" Guard::OPEN => oidc_status;
    GET "/api/auth/oidc/login" Guard::OPEN => oidc_login;
    GET "/api/auth/oidc/callback" Guard::OPEN => oidc_callback;
    POST "/api/auth/header/login" Guard::OPEN => header_login;
    GET "/api/auth/header/status" Guard::ADMIN => header_status;
    POST "/api/auth/register" Guard::IDENTIFIED => register;
    POST "/api/auth/login" Guard::OPEN => login;
    POST "/api/auth/jwtAuth" Guard::OPEN => renew;
    GET "/api/adminAPIKey" Guard::ADMIN.without_token() => admin_key;
    POST "/api/adminAPIKey" Guard::ADMIN.without_token() => generate_admin_key;
    DELETE "/api/adminAPIKey/:id" Guard::ADMIN.without_token() => revoke_admin_key;
    POST "/api/listAPITokens" Guard::SIGNED_IN.without_token() => list_tokens;
    POST "/api/generateAPIToken" Guard::SIGNED_IN.without_token() => generate_token;
    POST "/api/revokeAPIToken" Guard::SIGNED_IN.without_token() => revoke_token;
    POST "/api/getSharedLibraries" Guard::SIGNED_IN => shared_libraries;
    POST "/api/setLibrarySharing" Guard::SIGNED_IN => set_library_sharing;
    POST "/api/auth/changePassword" Guard::SIGNED_IN => change_password;
    POST "/api/auth/adminExists" Guard::OPEN => admin_exists;
    POST "/api/getUsers" Guard::ADMIN => users;
    POST "/api/getRoles" Guard::ADMIN => roles;
    POST "/api/updateUser" Guard::ADMIN => update_user;
    POST "/api/stopShadow" Guard::ADMIN.without_token() => stop_shadow;
    POST "/api/deleteUser" Guard::ADMIN => delete_user;
    POST "/api/changeUserPermissions" Guard::ADMIN => change_user_permission;
    POST "/api/changeRolePermissions" Guard::ADMIN => change_role_permission;
}

fn success(success: bool) -> Response {
    Response::json(json!({"success": success}))
}

async fn oidc_status(app: &'static App, _: Request) -> Result<Response> {
    Ok(Response::json(oidc::status(app)))
}

/// The provider, when OIDC is on. It can be turned on in the settings of a server that was
/// started without it, and then there is none until the next start.
fn provider(app: &'static App) -> std::result::Result<&'static oidc::Provider, Response> {
    if !oidc::is_enabled(app.config) {
        return Err(Response::html("OIDC is disabled.").with_status(404));
    }
    app.oidc.as_ref().ok_or_else(|| {
        log::error("OIDC was turned on after this server started. Restart it to sign in.");
        Response::status(500)
    })
}

async fn oidc_login(app: &'static App, request: Request) -> Result<Response> {
    let provider = match provider(app) {
        Ok(provider) => provider,
        Err(answer) => return Ok(answer),
    };
    let return_to = request.query.field("returnTo").map(js::to_text).unwrap_or_default();
    let address = provider.begin(app.config, &return_to, request.query.field("handoff"));
    Ok(Response::redirect(&request, 302, address.as_str()))
}

async fn oidc_callback(app: &'static App, request: Request) -> Result<Response> {
    let provider = match provider(app) {
        Ok(provider) => provider,
        Err(answer) => return Ok(answer),
    };
    let signed_in = match provider.finish(&request.query).await {
        Ok(signed_in) => signed_in,
        Err(error) => {
            log::error(format!("OIDC callback failed: {error}"));
            return Ok(Response::status(401));
        }
    };
    if !oidc::is_allowed(app.config, &signed_in.claims) {
        log::error("OIDC login rejected: user does not match allowed groups policy.");
        return Ok(Response::status(403));
    }
    let Some(user) = oidc::account(app, &signed_in.claims).await? else { return Ok(Response::status(403)) };
    // The page takes the token only beside the value its own tab sent with the sign-in, so
    // neither a link nor somebody else's callback can sign it in.
    let mut address = format!(
        "{}/login#oidc_token={}&redirect={}",
        app.origin(),
        encode_component(&session::issue(app, &user, None)),
        encode_component(&signed_in.return_to)
    );
    if let Some(handoff) = signed_in.handoff {
        address += &format!("&handoff={}", encode_component(&handoff));
    }
    Ok(Response::redirect(&request, 302, &address))
}

async fn header_login(app: &'static App, request: Request) -> Result<Response> {
    let Some(header_auth) = &app.header_auth else {
        return Ok(Response::refusal(404, "Header sign-in is disabled."));
    };
    match header_auth.sign_in(app, &request).await? {
        Err((status, error)) => Ok(Response::refusal(status, error)),
        Ok(user) => Ok(Response::json(accounts::sign_in_answer(app, &user, None).await?).uncached()),
    }
}

async fn header_status(app: &'static App, request: Request) -> Result<Response> {
    let status = app.header_auth.as_ref().map_or(json!({"enabled": false}), |header_auth| header_auth.status(&request));
    Ok(Response::json(status).uncached())
}

/// What a request sent as a name, for one line of the log.
fn quoted(value: Option<&Value>) -> String {
    let text = value.filter(|value| !value.is_null()).map(js::to_text).unwrap_or_default();
    log::quote(js::slice_to(&text, 100))
}

/// Says no when accounts are signed in some other way than with a password.
fn without_passwords(app: &App, what: &str) -> Option<Response> {
    let instead = if oidc::is_enabled(app.config) {
        "OIDC"
    } else if app.header_auth.is_some() {
        "header sign-in"
    } else {
        return None;
    };
    Some(Response::html(format!("{what} is disabled when {instead} is enabled.")).with_status(403))
}

async fn register(app: &'static App, request: Request) -> Result<Response> {
    if let Some(refusal) = without_passwords(app, "Registration") {
        return Ok(refusal);
    }
    let body = request.body()?;
    let uid = body.value("userid");
    let refuse = |why: &str| {
        log::error(format!("Registration failed for user {}. {why}", quoted(Some(&uid))));
        Ok(Response::status(409))
    };
    // Closing registration keeps strangers out. An administrator still adds accounts.
    let is_open = app.config.is_on("ytdl_allow_registration") || request.is_admin();
    if uid != "admin" && !is_open {
        return refuse("Registration is disabled.");
    }
    let Some(password) = body.filled("password") else { return refuse("A password must be provided.") };
    let Some(name) = body.filled("username").filter(|_| js::truthy(&uid)) else {
        return refuse("Username or userid is invalid.");
    };
    Ok(match accounts::register(app, &uid, name, password).await? {
        Some(user) => Response::json(json!({"user": accounts::presentable(user)})),
        None => Response::status(409),
    })
}

async fn login(app: &'static App, request: Request) -> Result<Response> {
    if let Some(refusal) = without_passwords(app, "Password login") {
        return Ok(refusal);
    }
    let given = |name| {
        let from_body = request.body.as_ref().and_then(|body| body.filled(name));
        from_body.or_else(|| request.query.filled(name))
    };
    let (Some(name), Some(password)) = (given("username"), given("password")) else {
        return Ok(Response::untyped(400));
    };
    // Accounts with a password of their own always come first. The directory is only asked when it
    // is set up, or it would be sent every wrong password.
    let mut user = accounts::sign_in(app, name, password).await?;
    if user.is_none() && app.config.text("ytdl_auth_method") == "ldap" {
        user = ldap::sign_in(app, name, password).await?;
    }
    if let Some(user) = user {
        return Ok(Response::json(accounts::sign_in_answer(app, &user, None).await?));
    }
    let name = quoted(request.body.as_ref().and_then(|body| body.field("username")));
    log::warn(format!("Failed password sign-in for {name} from {}.", request.ip));
    Ok(Response::untyped(401))
}

/// Renews a session, which still ends when it would have.
async fn renew(app: &'static App, mut request: Request) -> Result<Response> {
    if !crate::auth::sign_in_with_session(app, &mut request).await? {
        return Ok(Response::untyped(401));
    }
    let user = request.user.take().unwrap_or_default();
    Ok(Response::json(accounts::sign_in_answer(app, &user, request.signed_in_at).await?))
}

async fn admin_key(app: &'static App, _: Request) -> Result<Response> {
    Ok(Response::json(tokens::admin_key_status(app)).uncached())
}

async fn generate_admin_key(app: &'static App, _: Request) -> Result<Response> {
    Ok(match tokens::generate_admin_key(app)? {
        Some(key) => Response::json(key).with_status(201).uncached(),
        None => Response::status(409),
    })
}

async fn revoke_admin_key(app: &'static App, request: Request) -> Result<Response> {
    Ok(if tokens::revoke_admin_key(app, request.param("id"))? { Response::status(204) } else { Response::status(409) })
}

fn no_tokens() -> Result<Response> {
    let error = "API tokens are only used in multi-user mode. Single-user mode does not require a credential.";
    Ok(Response::refusal(400, error))
}

async fn list_tokens(app: &'static App, request: Request) -> Result<Response> {
    if !app.config.multi_user() {
        return no_tokens();
    }
    Ok(Response::json(json!({"success": true, "tokens": tokens::list(app, caller(&request)?).await?})))
}

async fn generate_token(app: &'static App, request: Request) -> Result<Response> {
    if !app.config.multi_user() {
        return no_tokens();
    }
    let field = |name| request.body.as_ref().and_then(|body| body.field(name));
    Ok(match tokens::issue(app, caller(&request)?, field("label"), field("type")).await? {
        Err(error) => Response::refusal(400, &error),
        Ok(token) => {
            let mut answer = json!({"success": true});
            for (name, value) in token.as_object().into_iter().flatten() {
                answer[name] = value.clone();
            }
            Response::json(answer)
        }
    })
}

async fn revoke_token(app: &'static App, request: Request) -> Result<Response> {
    if !app.config.multi_user() {
        return no_tokens();
    }
    let id = request.body.as_ref().and_then(|body| body.text("token_id")).unwrap_or("");
    Ok(success(tokens::revoke(app, caller(&request)?, id).await?))
}

async fn shared_libraries(app: &'static App, request: Request) -> Result<Response> {
    if !app.config.multi_user() {
        return Ok(Response::json(json!({"libraries": []})));
    }
    let owners = app.db.find("users", &Filter::by("library_shared", true)).await?;
    let others = owners.iter().filter(|owner| owner.text("uid") != request.user_uid());
    let mut libraries: Vec<(String, Value)> = others
        .map(|owner| {
            let uid = owner.text("uid").unwrap_or("");
            let name = owner.filled("name").unwrap_or(uid);
            (name.to_lowercase(), json!({"uid": uid, "name": name}))
        })
        .collect();
    libraries.sort_by(|(left, _), (right, _)| left.cmp(right));
    let libraries: Vec<Value> = libraries.into_iter().map(|(_, library)| library).collect();
    Ok(Response::json(json!({"libraries": libraries})))
}

async fn set_library_sharing(app: &'static App, request: Request) -> Result<Response> {
    if !app.config.multi_user() {
        let error = "Libraries are only shared in multi-user mode, where there is more than one.";
        return Ok(Response::refusal(400, error));
    }
    let Some(enabled) = request.body.as_ref().and_then(|body| body.field("enabled")).and_then(Value::as_bool) else {
        return Ok(Response::refusal(400, "enabled must be true or false"));
    };
    let account = Filter::by("uid", caller(&request)?);
    if app.db.get("users", &account).await?.is_none() {
        return Ok(success(false));
    }
    app.db.update("users", &account, json!({"library_shared": enabled})).await?;
    Ok(success(true))
}

async fn change_password(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let Some(password) = body.filled("new_password") else {
        return Ok(Response::refusal(400, "A new password must be provided"));
    };
    if !app.config.multi_user() {
        accounts::change_password(app, &body.value("user_uid"), password).await?;
        return Ok(success(true));
    }
    let own = caller(&request)?;
    let target = Some(body.value("user_uid")).filter(js::truthy).unwrap_or_else(|| own.into());
    let is_own = target == own;
    if !is_own && !request.is_admin() {
        log::error(format!("User {own} tried to change the password of {}.", quoted(Some(&target))));
        return Ok(Response::refusal(403, "Only an administrator can change another user's password"));
    }
    // Administrators too: an unattended browser is signed in all the same, and theirs is the
    // account most worth taking over.
    if is_own
        && !request.with_admin_key
        && let Some(refusal) = prove_password(app, &request, own).await?
    {
        return Ok(refusal);
    }
    accounts::change_password(app, &target, password).await?;
    if is_own && let Some(began) = request.signed_in_at {
        // The change ended every session of the account. This one carries on, and ends when it
        // would have.
        let user = app.db.get("users", &Filter::by("uid", target)).await?.unwrap_or_default();
        return Ok(Response::json(json!({"success": true, "token": session::issue(app, &user, Some(began))})));
    }
    Ok(success(true))
}

/// Checks the password a caller is replacing, and answers for them when it is wrong. Every try
/// counts against the account until one is right, from whatever address, and once there were too
/// many even the right one waits: a borrowed session could guess it here otherwise.
async fn prove_password(app: &App, request: &Request, uid: &str) -> Result<Option<Response>> {
    let limiter = &app.limits.reauthentication;
    let hit = limiter.hit(uid).await;
    if limiter.is_over(&hit) {
        log::warn(format!(
            "Refused to change the password of {} from {}: too many wrong current passwords.",
            log::quote(uid),
            request.ip
        ));
        let refusal = Response::refusal(429, "Too many wrong current passwords. Please wait and try again.");
        return Ok(Some(refusal.with(header::RETRY_AFTER, hit.seconds_left().max(1).to_string())));
    }
    let given = request.body.as_ref().and_then(|body| body.text("current_password"));
    if !accounts::has_password(app, uid, given).await? {
        log::warn(format!(
            "Wrong current password given to change the password of {} from {}.",
            log::quote(uid),
            request.ip
        ));
        return Ok(Some(Response::refusal(403, "The current password is incorrect")));
    }
    limiter.forget(uid).await;
    Ok(None)
}

async fn admin_exists(app: &'static App, _: Request) -> Result<Response> {
    let exists = app.db.get("users", &Filter::by("uid", "admin")).await?.is_some();
    Ok(Response::json(json!({"exists": exists})))
}

async fn users(app: &'static App, _: Request) -> Result<Response> {
    let users = app.db.find("users", &Filter::all()).await?;
    let users: Vec<Value> = users.into_iter().map(accounts::presentable).collect();
    Ok(Response::json(json!({"users": users})))
}

async fn roles(app: &'static App, _: Request) -> Result<Response> {
    Ok(Response::json(json!({"roles": app.db.find("roles", &Filter::all()).await?})))
}

async fn update_user(app: &'static App, request: Request) -> Result<Response> {
    Ok(match shadow::update_user(app, &request.body()?.value("change_object")).await? {
        Some(error) => Response::json(json!({"success": false, "status": 400, "error": error})).with_status(400),
        None => success(true),
    })
}

/// Ends the caller's own assignment to another account.
async fn stop_shadow(app: &'static App, request: Request) -> Result<Response> {
    let Some(uid) = request.user_uid() else { return Ok(Response::status(400)) };
    let account = Filter::by("uid", uid);
    app.db.update("users", &account, json!({"shadow": null})).await?;
    if request.with_admin_key {
        return Ok(success(true));
    }
    let user = app.db.get("users", &account).await?.unwrap_or_default();
    Ok(Response::json(accounts::sign_in_answer(app, &user, request.signed_in_at).await?))
}

async fn delete_user(app: &'static App, request: Request) -> Result<Response> {
    let uid = request.body()?.value("uid");
    let deleted = accounts::delete(app, &uid).await?;
    if deleted && let Some(uid) = uid.as_str() {
        // Neither may outlive the account: a later one could be given the same uid.
        tokens::revoke_all(app, uid).await?;
        app.db.remove("burn_links", &Filter::by("user_uid", uid)).await?;
    }
    Ok(success(deleted))
}

async fn change_user_permission(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let (Some(permission), Some(setting)) = (body.filled("permission"), body.filled("new_value")) else {
        return Ok(Response::status(400));
    };
    accounts::change_user_permission(app, &body.value("user_uid"), permission, setting).await?;
    Ok(success(true))
}

async fn change_role_permission(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let (Some(permission), Some(setting)) = (body.filled("permission"), body.filled("new_value")) else {
        return Ok(Response::status(400));
    };
    accounts::change_role_permission(app, &body.value("role"), permission, setting == "yes").await?;
    Ok(success(true))
}
