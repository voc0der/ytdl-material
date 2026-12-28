//! Sign-in at an OpenID Connect provider, with the authorization code flow and PKCE.
//!
//! The provider is asked about itself once, when the server starts. What an administrator can
//! change while it runs, such as the groups that may sign in, is read at each sign-in.

use super::tokens::random_text;
use super::{NewUser, accounts};
use crate::app::App;
use crate::config::{self, Config};
use crate::db::Filter;
use crate::error::{Error, Result};
use crate::http::client;
use crate::js::{self, Fields};
use crate::log;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::Response;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};
use url::Url;

/// How long a sign-in may take at the provider.
const PENDING_FOR: Duration = Duration::from_secs(600);
/// Starting a sign-in needs no account, so those under way are kept within bounds. Past this the
/// oldest is dropped, and its browser starts again.
const MOST_PENDING: usize = 10_000;
/// How far the provider's clock may be off, in seconds.
const CLOCK_TOLERANCE: f64 = 30.0;
const TENANT: &str = "{tenantid}";

pub fn is_enabled(config: &Config) -> bool {
    config::parse_bool(Some(&config.get("ytdl_oidc_enabled")), false)
}

pub fn status(app: &App) -> Value {
    json!({
        "enabled": is_enabled(app.config),
        "initialized": app.oidc.is_some(),
        "auto_register": auto_register(app.config),
    })
}

fn auto_register(config: &Config) -> bool {
    config::parse_bool(Some(&config.get("ytdl_oidc_auto_register")), true)
}

fn setting(config: &Config, key: &str, fallback: &str) -> String {
    let value = config.get(key);
    if js::truthy(&value) { js::to_text(&value) } else { fallback.to_string() }
}

/// A sign-in that is under way at the provider.
struct Pending {
    state: String,
    nonce: String,
    /// Proves to the provider that whoever redeems the code also asked for it.
    verifier: String,
    return_to: String,
    handoff: Option<String>,
    began: Instant,
}

pub struct Provider {
    client_id: String,
    client_secret: String,
    redirect_uri: Url,
    issuer: String,
    authorization_endpoint: Url,
    token_endpoint: Url,
    metadata: Value,
    pending: Mutex<VecDeque<Pending>>,
}

/// Who signed in, and where their browser goes next.
pub struct SignedIn {
    pub claims: Value,
    pub return_to: String,
    pub handoff: Option<String>,
}

/// Where a browser may be sent after its sign-in: a path of this app. Browsers read a backslash
/// as a slash and drop tabs and line breaks, which would turn some paths into another host.
fn safe_path(text: &str) -> &str {
    let text = js::trim(text);
    let leads_out = !text.starts_with('/') || text.starts_with("//");
    if leads_out || text.contains(|char: char| char == '\\' || char.is_control()) { "/" } else { text }
}

/// The value the login page kept in the tab that starts a sign-in. It comes back beside the
/// session token, and the page takes no token without it. Otherwise a link could sign whoever
/// opens it in as its sender: `state` proves that this server started the sign-in, and not that
/// this browser did.
fn safe_handoff(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    let plain = text.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte));
    (plain && (16..=128).contains(&text.len())).then(|| text.to_string())
}

fn encrypted(url: Url, what: &str) -> Result<Url> {
    if url.scheme() == "https" { Ok(url) } else { Err(Error::new(format!("{what} is not an https address"))) }
}

fn endpoint(metadata: &Value, name: &str) -> Result<Url> {
    let address = metadata.text(name).ok_or_else(|| Error::new(format!("The provider names no {name}")))?;
    encrypted(Url::parse(address).map_err(|error| Error::from(error).context(name))?, name)
}

/// The JSON object a provider answered with, or what it says went wrong.
async fn answer(response: Response) -> Result<Value> {
    let status = response.status().as_u16();
    let body: Option<Value> = serde_json::from_slice(&response.bytes().await?).ok();
    if status != 200 {
        let said = |name| Some(log::quote(js::slice_to(body.as_ref()?.filled(name)?, 200)));
        let said: Vec<_> = ["error", "error_description"].into_iter().filter_map(said).collect();
        return Err(Error::new(format!("The provider answered with status {status} {}", said.join(": ")).trim_end()));
    }
    body.filter(Value::is_object).ok_or_else(|| Error::new("The provider's answer is not a JSON object"))
}

/// What a JSON Web Token says.
///
/// Its signature is not checked. The token was fetched from the provider itself over a connection
/// that was, which OpenID Connect allows in its place (Core 3.1.3.7). No token may be read here that
/// came any other way.
fn read_token(token: &str, algorithms: &[Value]) -> Result<Value> {
    let parts: Vec<_> = token.split('.').collect();
    let [header, payload, _] = parts[..] else { return Err(Error::new("The provider's token is not a signed one")) };
    let read = |part: &str| {
        let value = serde_json::from_slice::<Value>(&URL_SAFE_NO_PAD.decode(part).ok()?).ok()?;
        value.is_object().then_some(value)
    };
    let unreadable = || Error::new("The provider's token cannot be read");
    let header = read(header).ok_or_else(unreadable)?;
    if !algorithms.contains(&header.value("alg")) {
        return Err(Error::new("The provider's token is signed in a way the provider does not announce"));
    }
    if header.field("crit").is_some() {
        return Err(Error::new("The provider's token has extensions that are not known here"));
    }
    let claims = read(payload).ok_or_else(unreadable)?;
    let now = js::now_ms() as f64 / 1000.0;
    let time = |name| match claims.field(name) {
        None => Ok(None),
        Some(value) => value.as_f64().map(Some).ok_or_else(|| Error::new(format!("The token's {name} is not a time"))),
    };
    if time("exp")?.is_some_and(|expires| expires <= now - CLOCK_TOLERANCE) {
        return Err(Error::new("The provider's token has expired"));
    }
    if time("nbf")?.is_some_and(|starts| starts > now + CLOCK_TOLERANCE) {
        return Err(Error::new("The provider's token is not valid yet"));
    }
    time("iat")?;
    Ok(claims)
}

fn is_for(claims: &Value, client_id: &str) -> bool {
    match claims.field("aud") {
        Some(Value::Array(audiences)) => audiences.iter().any(|audience| audience == client_id),
        audience => audience.is_some_and(|audience| audience == client_id),
    }
}

impl Provider {
    /// Reads the settings and asks the provider about itself. Gives None when OIDC is off.
    pub async fn from_config(config: &Config) -> Result<Option<Self>> {
        if !is_enabled(config) {
            return Ok(None);
        }
        if !config.multi_user() {
            return Err(Error::new("multi-user mode must be enabled when OIDC is enabled."));
        }
        let required = ["issuer_url", "client_id", "client_secret", "redirect_uri"];
        let [issuer, client_id, client_secret, redirect_uri] =
            required.map(|name| setting(config, &format!("ytdl_oidc_{name}"), "").trim().to_string());
        if [&issuer, &client_id, &client_secret, &redirect_uri].iter().any(|value| value.is_empty()) {
            return Err(Error::new(
                "OIDC is enabled but one or more required settings are missing (issuer_url, client_id, client_secret, \
                 redirect_uri).",
            ));
        }
        let address =
            |text: &str, name| Url::parse(text).map_err(|_| Error::new(format!("OIDC {name} is not a valid URL.")));
        let issuer = encrypted(address(&issuer, "issuer_url")?, "OIDC issuer_url")?;
        let redirect_uri = address(&redirect_uri, "redirect_uri")?;

        let metadata =
            discover(&issuer).await.map_err(|error| error.context("The provider cannot be asked about itself"))?;
        let provider = Self {
            client_id,
            client_secret,
            redirect_uri,
            issuer: check_issuer(&issuer, &metadata)?,
            authorization_endpoint: endpoint(&metadata, "authorization_endpoint")?,
            token_endpoint: endpoint(&metadata, "token_endpoint")?,
            metadata,
            pending: Mutex::default(),
        };
        log::info("OIDC authentication initialized successfully.");
        Ok(Some(provider))
    }

    /// The address at the provider that a browser signs in at.
    pub fn begin(&self, config: &Config, return_to: &str, handoff: Option<&Value>) -> Url {
        let scope = setting(config, "ytdl_oidc_scope", "openid profile email");
        let pending = Pending {
            state: random_text(),
            nonce: random_text(),
            verifier: random_text(),
            return_to: safe_path(return_to).to_string(),
            handoff: safe_handoff(handoff),
            began: Instant::now(),
        };
        let mut address = self.authorization_endpoint.clone();
        address.query_pairs_mut().extend_pairs([
            ("scope", scope.as_str()),
            ("redirect_uri", self.redirect_uri.as_str()),
            ("code_challenge", &URL_SAFE_NO_PAD.encode(Sha256::digest(&pending.verifier))),
            ("code_challenge_method", "S256"),
            ("response_type", "code"),
            ("state", &pending.state),
            ("nonce", &pending.nonce),
            ("client_id", &self.client_id),
        ]);
        let mut under_way = self.under_way();
        if under_way.len() >= MOST_PENDING {
            under_way.pop_front();
        }
        under_way.push_back(pending);
        address
    }

    /// The sign-ins that have not run out of time, oldest first.
    fn under_way(&self) -> std::sync::MutexGuard<'_, VecDeque<Pending>> {
        let mut under_way = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
        while under_way.front().is_some_and(|oldest| oldest.began.elapsed() > PENDING_FOR) {
            under_way.pop_front();
        }
        under_way
    }

    /// The sign-in a callback belongs to. Each is good for one callback, whatever comes of it.
    fn take(&self, state: &str) -> Option<Pending> {
        let mut under_way = self.under_way();
        let at = under_way.iter().position(|pending| pending.state == state)?;
        under_way.remove(at)
    }

    /// Takes the browser's return from the provider, and asks the provider who it was.
    pub async fn finish(&self, query: &Map<String, Value>) -> Result<SignedIn> {
        let state = match query.field("state") {
            Some(Value::Array(states)) => states.first().and_then(Value::as_str),
            state => state.and_then(Value::as_str),
        };
        let pending = state.and_then(|state| self.take(state));
        let pending = pending.ok_or_else(|| Error::new("OIDC callback rejected: missing or invalid state."))?;

        let tokens = self.redeem(self.code(query)?, &pending.verifier).await?;
        let sent = |name| tokens.filled(name).ok_or_else(|| Error::new(format!("The provider sent no {name}")));
        let (access, token) = (sent("access_token")?, sent("id_token")?);
        if !sent("token_type")?.eq_ignore_ascii_case("bearer") {
            return Err(Error::new("The provider sent a kind of access token that is not known here"));
        }
        let claims = self.check(token, &pending.nonce)?;
        let userinfo = self.userinfo(access, claims.text("sub").unwrap_or_default()).await;
        let mut all = userinfo.unwrap_or_else(|error| {
            log::warn(format!("OIDC userinfo call failed, falling back to ID token claims. {error}"));
            Map::new()
        });
        // The ID token was checked more closely, so it has the last word.
        all.extend(claims.as_object().cloned().unwrap_or_default());
        Ok(SignedIn { claims: all.into(), return_to: pending.return_to, handoff: pending.handoff })
    }

    /// The code a callback brings, unless it brings something else.
    fn code<'a>(&self, query: &'a Map<String, Value>) -> Result<&'a str> {
        let given = |name: &str| match query.field(name) {
            Some(Value::Array(_)) => Err(Error::new(format!("The callback has more than one {name}"))),
            value => Ok(value.and_then(Value::as_str).filter(|text| !text.is_empty())),
        };
        given("state")?;
        match given("iss")? {
            // An answer meant for another provider's client is not one to redeem here.
            Some(issuer) if issuer != self.issuer => return Err(Error::new("The callback is from another issuer")),
            None if self.metadata.value("authorization_response_iss_parameter_supported") == true => {
                return Err(Error::new("The callback does not say which issuer it is from"));
            }
            _ => {}
        }
        if let Some(error) = given("error")? {
            let quoted = |text| log::quote(js::slice_to(text, 200));
            let why = given("error_description")?.map(|text| format!(": {}", quoted(text))).unwrap_or_default();
            return Err(Error::new(format!("The provider refused the sign-in with {}{why}", quoted(error))));
        }
        // What other ways of signing in answer with, which this server never asks for.
        if ["response", "id_token", "token"].iter().any(|name| query.contains_key(*name)) {
            return Err(Error::new("The callback has more than a code in it"));
        }
        given("code")?.ok_or_else(|| Error::new("The callback has no code"))
    }

    async fn redeem(&self, code: &str, verifier: &str) -> Result<Value> {
        let form = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs([
                ("redirect_uri", self.redirect_uri.as_str()),
                ("code", code),
                ("code_verifier", verifier),
                ("grant_type", "authorization_code"),
                ("client_id", &self.client_id),
                ("client_secret", &self.client_secret),
            ])
            .finish();
        let request = client::provider().post(self.token_endpoint.clone()).header("accept", "application/json");
        let request = request.header("content-type", "application/x-www-form-urlencoded;charset=UTF-8").body(form);
        answer(request.send().await?).await.map_err(|error| error.context("The code could not be redeemed"))
    }

    fn algorithms(&self, name: &str) -> Vec<Value> {
        self.metadata.list(name).to_vec()
    }

    /// Whether claims are from this provider. One address of Entra ID serves every tenant, and the
    /// issuer it announces has the tenant left open.
    fn is_issuer(&self, claims: &Value) -> bool {
        let Some(issuer) = claims.text("iss") else { return false };
        match (self.issuer.contains(TENANT), claims.filled("tid")) {
            (true, Some(tenant)) => issuer == self.issuer.replacen(TENANT, tenant, 1),
            _ => issuer == self.issuer,
        }
    }

    /// The claims of an ID token, once it is known to be this provider's answer to this sign-in.
    fn check(&self, token: &str, nonce: &str) -> Result<Value> {
        let mut algorithms = self.algorithms("id_token_signing_alg_values_supported");
        if algorithms.is_empty() {
            algorithms.push("RS256".into());
        }
        let claims = read_token(token, &algorithms)?;
        let refuse = |why: &str| Err(Error::new(format!("OIDC callback rejected: the ID token {why}.")));
        if claims.field("exp").is_none() || claims.field("iat").is_none() || claims.filled("sub").is_none() {
            return refuse("lacks exp, iat or sub");
        }
        if !self.is_issuer(&claims) {
            return refuse("is from another issuer (iss)");
        }
        if !is_for(&claims, &self.client_id) {
            return refuse("is not meant for this client (aud)");
        }
        // Named at all, the client a token was issued to has to be this one. A token for several
        // has to name it.
        let several = claims.list("aud").len() > 1;
        let issued_to = claims.field("azp");
        if issued_to.map_or(several, |client| *client != self.client_id) {
            return refuse("was issued to another client (azp)");
        }
        if claims.text("nonce") != Some(nonce) {
            return refuse("belongs to another sign-in (nonce)");
        }
        Ok(claims)
    }

    async fn userinfo(&self, access: &str, subject: &str) -> Result<Map<String, Value>> {
        let request = client::provider().get(endpoint(&self.metadata, "userinfo_endpoint")?);
        let request = request.header("accept", "application/json, application/jwt").bearer_auth(access);
        let response = request.send().await?;
        let kind = response.headers().get("content-type").and_then(|kind| kind.to_str().ok()).unwrap_or_default();
        let is_token = kind.split(';').next().is_some_and(|kind| kind.trim().eq_ignore_ascii_case("application/jwt"));
        let claims = if is_token && response.status() == 200 {
            let claims =
                read_token(&response.text().await?, &self.algorithms("userinfo_signing_alg_values_supported"))?;
            if claims.field("iss").is_some() && !self.is_issuer(&claims) {
                return Err(Error::new("It is from another issuer"));
            }
            if claims.field("aud").is_some() && !is_for(&claims, &self.client_id) {
                return Err(Error::new("It is not meant for this client"));
            }
            claims
        } else {
            answer(response).await?
        };
        match claims {
            Value::Object(claims) if claims.get("sub").is_some_and(|sub| *sub == subject) => Ok(claims),
            _ => Err(Error::new("It is about another subject")),
        }
    }
}

async fn discover(issuer: &Url) -> Result<Value> {
    let mut address = issuer.clone();
    if !address.as_str().contains("/.well-known/") {
        let path = address.path().trim_end_matches('/').to_string();
        address.set_path(&format!("{path}/.well-known/openid-configuration"));
    }
    answer(client::provider().get(address).header("accept", "application/json").send().await?).await
}

/// The issuer that tokens have to name, which has to be the one that was asked. Two of Microsoft's
/// services announce another.
fn check_issuer(asked: &Url, metadata: &Value) -> Result<String> {
    let announced = metadata.filled("issuer").ok_or_else(|| Error::new("The provider does not name its issuer"))?;
    let host = asked.host_str().unwrap_or_default();
    let is_known = asked.as_str().contains("/.well-known/")
        || Url::parse(announced)?.as_str() == asked.as_str()
        || host == "login.microsoftonline.com"
        || host.ends_with(".b2clogin.com");
    if is_known {
        return Ok(announced.to_string());
    }
    Err(Error::new(format!("The provider names {} as its issuer, and not {asked}", log::quote(announced))))
}

/// A claim as text, when it is one that can be.
fn claim_text(claims: &Value, path: &str) -> Option<String> {
    let text = match js::get_path(claims, path)? {
        Value::String(text) => js::trim(text).to_string(),
        value @ (Value::Number(_) | Value::Bool(_)) => js::to_text(value),
        _ => return None,
    };
    (!text.is_empty()).then_some(text)
}

/// A claim that may be a list, one value, or several with commas between them.
fn claim_list(claims: &Value, path: &str) -> Vec<String> {
    let values = match js::get_path(claims, path) {
        None | Some(Value::Null) => return Vec::new(),
        Some(Value::Array(values)) => values.iter().map(js::to_text).collect(),
        Some(Value::String(text)) => text.split(',').map(String::from).collect(),
        Some(value) => vec![js::to_text(value)],
    };
    values.iter().map(|value| js::trim(value).to_string()).filter(|value| !value.is_empty()).collect()
}

fn holds(values: &[String], wanted: &str) -> bool {
    let wanted = wanted.trim().to_lowercase();
    !wanted.is_empty() && values.iter().any(|value| value.to_lowercase() == wanted)
}

/// The name an account of the provider signs in under: the configured claim, then the usual ones.
///
/// An address only counts once the provider says it checked it. Many let anybody type any address
/// into a profile, and the uid it would become can be an existing account's.
fn user_name(claims: &Value, configured: &str) -> Option<String> {
    let mut names = vec![configured, "preferred_username", "username"];
    if config::parse_bool(js::get_path(claims, "email_verified"), false) {
        names.push("email");
    }
    names.push("sub");
    names.into_iter().find_map(|name| claim_text(claims, name))
}

/// Whether the groups that may sign in, when they are limited, include one of the user's.
pub fn is_allowed(config: &Config, claims: &Value) -> bool {
    let allowed = config::parse_list(&config.get("ytdl_oidc_allowed_groups"));
    let groups = claim_list(claims, &setting(config, "ytdl_oidc_group_claim", "groups"));
    allowed.is_empty() || allowed.iter().any(|group| holds(&groups, group))
}

/// The account that claims belong to, made on its first sign-in when that is allowed. Gives None,
/// and logs why, when there is none to sign in to.
///
/// It is found by the subject, and then by the uid. Never by the display name: that is a label,
/// which many people can set for themselves.
pub async fn account(app: &App, claims: &Value) -> Result<Option<Value>> {
    let text = |key, fallback| setting(app.config, key, fallback);
    let subject = claim_text(claims, "sub");
    let uid = user_name(claims, &text("ytdl_oidc_username_claim", "preferred_username"));
    let Some(uid) = uid.filter(|uid| accounts::is_plain_uid(uid)) else {
        log::error("OIDC login rejected: Could not derive a valid uid/name from OIDC claims.");
        return Ok(None);
    };
    let name = claim_text(claims, &text("ytdl_oidc_display_name_claim", "preferred_username"));
    let name = name.unwrap_or_else(|| uid.clone());
    let groups = claim_list(claims, &text("ytdl_oidc_group_claim", "groups"));
    let admins = claim_list(claims, &text("ytdl_oidc_admin_claim", "groups"));
    let role = if holds(&admins, &text("ytdl_oidc_admin_value", "admin")) { "admin" } else { "user" };

    // Two first sign-ins at once would otherwise both find no account.
    let _changing = app.accounts.lock().await;
    let mut known = None;
    if let Some(subject) = &subject {
        known = app.db.get("users", &Filter::by("oidc_subject", subject.as_str())).await?;
    }
    if known.is_none() {
        known = app.db.get("users", &Filter::by("uid", uid.as_str())).await?;
    }

    let Some(known) = known else {
        if !auto_register(app.config) {
            log::error(format!("OIDC login rejected: user '{uid}' does not exist and auto registration is disabled."));
            return Ok(None);
        }
        // Two accounts with one name would leave password sign-in guessing between them once OIDC
        // is switched off again.
        if app.db.get("users", &Filter::by("name", name.as_str())).await?.is_some() {
            log::error(format!(
                "OIDC login rejected: a different account is already named {}. Rename it, or remove it, first.",
                log::quote(&name)
            ));
            return Ok(None);
        }
        let mut user = accounts::new_user(NewUser { uid: &uid, name: &name, hash: None, method: "oidc", role });
        user["oidc_subject"] = subject.into();
        user["oidc_groups"] = groups.into();
        app.db.insert("users", user).await?;
        return app.db.get("users", &Filter::by("uid", uid)).await;
    };

    let uid = known.text("uid").unwrap_or_default();
    let mut changes = json!({"name": name, "role": role, "auth_method": "oidc", "oidc_groups": groups});
    if let Some(subject) = subject {
        if known.filled("oidc_subject").is_some_and(|mapped| mapped != subject) {
            log::error(format!("OIDC login rejected: existing user '{uid}' is mapped to a different subject."));
            return Ok(None);
        }
        changes["oidc_subject"] = subject.into();
    }
    let by_uid = Filter::by("uid", uid);
    app.db.update("users", &by_uid, changes).await?;
    app.db.get("users", &by_uid).await
}

/// Gives the files and playlists that nobody owns to one account, as the install's environment
/// can ask for once accounts are turned on.
pub async fn give_unowned_media(app: &App, to: &str) -> Result<()> {
    let to = to.trim();
    if !accounts::is_plain_uid(to) {
        return Err(Error::new(format!("Invalid ytdl_oidc_migrate_videos value '{to}'. It must be a valid uid.")));
    }
    let mut user = app.db.get("users", &Filter::by("uid", to)).await?;
    if user.is_none() {
        user = app.db.get("users", &Filter::by("name", to)).await?;
    }
    let Some(uid) = user.as_ref().and_then(|user| user.text("uid")) else {
        return Err(Error::new(format!(
            "ytdl_oidc_migrate_videos requested migration to '{to}', but no such user exists."
        )));
    };
    let unowned = Filter::by("user_uid", Value::Null);
    let files = app.db.count("files", &unowned).await?;
    let playlists = app.db.count("playlists", &unowned).await?;
    if files == 0 && playlists == 0 {
        return Err(Error::new(
            "No unassigned videos/files or playlists exist for ytdl_oidc_migrate_videos. Remove this env variable to \
             continue startup.",
        ));
    }
    for table in ["files", "playlists"] {
        app.db.update_all(table, &unowned, json!({"user_uid": uid})).await?;
    }
    log::info(format!(
        "Migrated {files} unassigned videos/files and {playlists} unassigned playlists to user '{uid}' from \
         ytdl_oidc_migrate_videos."
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ISSUER: &str = "https://id.example.com";

    fn provider(metadata: Value) -> Provider {
        let address = |path: &str| Url::parse(&format!("{ISSUER}{path}")).unwrap();
        Provider {
            client_id: "client".into(),
            client_secret: "secret".into(),
            redirect_uri: Url::parse("https://media.example.com/api/auth/oidc/callback").unwrap(),
            issuer: metadata.text("issuer").unwrap_or(ISSUER).into(),
            authorization_endpoint: address("/authorize?tenant=a"),
            token_endpoint: address("/token"),
            metadata,
            pending: Mutex::default(),
        }
    }

    fn token(header: Value, claims: &Value) -> String {
        let part = |value: &Value| URL_SAFE_NO_PAD.encode(value.to_string());
        format!("{}.{}.c2ln", part(&header), part(claims))
    }

    fn claims() -> Value {
        let now = js::now_ms() / 1000;
        json!({"iss": ISSUER, "aud": "client", "sub": "s", "nonce": "n", "iat": now, "exp": now + 60})
    }

    #[test]
    fn a_sign_in_only_returns_to_a_path_of_this_app() {
        for path in ["", "home", "https://evil.test", "//evil.test", "/\\evil.test", "/\t/evil.test", "/a\u{85}"] {
            assert_eq!(safe_path(path), "/", "{path:?}");
        }
        assert_eq!(safe_path(" /subscriptions?a=b "), "/subscriptions?a=b");
    }

    #[test]
    fn a_handoff_is_plain_and_of_a_sensible_length() {
        let checked = |value: Value| safe_handoff(Some(&value));
        assert_eq!(checked("tab-kept_value-01".into()).as_deref(), Some("tab-kept_value-01"));
        for value in [json!("short"), json!("x".repeat(129)), json!("a&redirect=//evil.test"), json!(["x"]), json!(1)] {
            assert_eq!(checked(value.clone()), None, "{value}");
        }
    }

    #[test]
    fn a_token_has_to_answer_this_sign_in() {
        let provider = provider(json!({"id_token_signing_alg_values_supported": ["ES256"]}));
        let good = json!({"alg": "ES256"});
        let is_good = |header: Value, claims: &Value| provider.check(&token(header, claims), "n").is_ok();
        assert!(is_good(good.clone(), &claims()));
        assert!(!is_good(json!({"alg": "none"}), &claims()) && !is_good(json!({"alg": "RS256"}), &claims()));
        assert!(!is_good(json!({"alg": "ES256", "crit": ["x"]}), &claims()));
        let with = |name: &str, value: Value| {
            let mut claims = claims();
            claims[name] = value;
            is_good(good.clone(), &claims)
        };
        assert!(with("aud", json!(["client"])) && with("azp", json!("client")));
        let refused = [
            ("iss", json!("https://evil.test")),
            ("aud", json!("other")),
            ("aud", json!(["client", "other"])),
            ("azp", json!("other")),
            ("azp", Value::Null),
            ("nonce", json!("other")),
            ("nonce", Value::Null),
            ("sub", json!("")),
            ("exp", json!(1000)),
            ("exp", json!("never")),
            ("nbf", json!(99_999_999_999_i64)),
        ];
        for (name, value) in refused {
            assert!(!with(name, value.clone()), "{name}: {value}");
        }
        for name in ["iss", "aud", "sub", "nonce", "iat", "exp"] {
            let mut claims = claims();
            js::remove_path(&mut claims, name);
            assert!(!is_good(good.clone(), &claims), "{name}");
        }
    }

    #[test]
    fn a_tenant_of_entra_id_fills_in_the_issuer() {
        let provider = provider(json!({"issuer": "https://login.example.com/{tenantid}/v2.0"}));
        let is_issuer = |claims: Value| provider.is_issuer(&claims);
        assert!(is_issuer(json!({"iss": "https://login.example.com/t1/v2.0", "tid": "t1"})));
        assert!(!is_issuer(json!({"iss": "https://login.example.com/t1/v2.0", "tid": "t2"})));
        assert!(!is_issuer(json!({"iss": "https://login.example.com/t1/v2.0"})));
    }

    #[test]
    fn each_sign_in_is_good_for_one_callback() {
        let provider = provider(json!({}));
        let config = Config::at("/nowhere");
        let state = |address: &Url| address.query_pairs().find(|(name, _)| name == "state").unwrap().1.into_owned();
        let first = provider.begin(&config, "/a", None);
        let second = provider.begin(&config, "/b", None);
        assert!(first.as_str().starts_with("https://id.example.com/authorize?tenant=a&scope="));
        assert!(!first.as_str().contains("secret"));
        assert_eq!(provider.take(&state(&second)).unwrap().return_to, "/b");
        assert_eq!(provider.take(&state(&first)).unwrap().return_to, "/a");
        assert!(provider.take(&state(&first)).is_none());

        let oldest = provider.begin(&config, "/", None);
        for _ in 0..MOST_PENDING {
            provider.begin(&config, "/", None);
        }
        assert!(provider.take(&state(&oldest)).is_none());
        assert_eq!(provider.under_way().len(), MOST_PENDING);
    }

    #[test]
    fn a_sign_in_that_took_too_long_is_forgotten() {
        let provider = provider(json!({}));
        let config = Config::at("/nowhere");
        for _ in 0..2 {
            provider.begin(&config, "/", None);
        }
        let long_ago = Instant::now().checked_sub(PENDING_FOR + Duration::from_secs(1)).unwrap();
        provider.under_way().front_mut().unwrap().began = long_ago;
        assert_eq!(provider.under_way().len(), 1);
    }

    #[test]
    fn a_callback_brings_a_code_and_nothing_else() {
        let supports = provider(json!({"authorization_response_iss_parameter_supported": true}));
        let provider = provider(json!({}));
        let query = |value: Value| value.as_object().cloned().unwrap();
        assert_eq!(provider.code(&query(json!({"code": "c", "state": "s"}))).unwrap(), "c");
        assert_eq!(supports.code(&query(json!({"code": "c", "iss": ISSUER}))).unwrap(), "c");
        assert!(supports.code(&query(json!({"code": "c"}))).is_err());
        let refused = [
            json!({}),
            json!({"code": ["c", "d"]}),
            json!({"code": "c", "state": ["s", "s"]}),
            json!({"code": "c", "iss": "https://evil.test"}),
            json!({"code": "c", "error": "access_denied"}),
            json!({"code": "c", "id_token": "x"}),
        ];
        for value in refused {
            assert!(provider.code(&query(value.clone())).is_err(), "{value}");
        }
    }

    #[test]
    fn an_address_names_an_account_only_once_it_was_checked() {
        let name = |claims: Value| user_name(&claims, "login");
        assert_eq!(name(json!({"login": 7, "sub": "s"})).as_deref(), Some("7"));
        assert_eq!(name(json!({"email": "a@example.com", "sub": "s"})).as_deref(), Some("s"));
        let verified = json!({"email": "a@example.com", "email_verified": "True", "sub": "s"});
        assert_eq!(name(verified).as_deref(), Some("a@example.com"));
        assert_eq!(name(json!({"login": {"a": 1}})), None);
    }

    #[test]
    fn groups_are_a_list_or_text() {
        let claims = json!({"realm": {"roles": ["A", 5, " "]}, "groups": "x, Admin"});
        assert_eq!(claim_list(&claims, "realm.roles"), ["A", "5"]);
        assert!(holds(&claim_list(&claims, "groups"), " admin "));
        assert!(!holds(&claim_list(&claims, "groups"), "") && claim_list(&claims, "nope").is_empty());
    }
}
