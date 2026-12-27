//! Sign-in by a header that a reverse proxy sets once it has authenticated the visitor itself.
//!
//! The headers are a claim with nothing behind it but where it came from, so they are only read
//! from a connection that one of the listed proxies opened. Who those are is settled when the
//! server starts, and settings that cannot be used stop it from starting.

use super::{NewUser, accounts};
use crate::app::App;
use crate::config::{self, Config};
use crate::db::Filter;
use crate::error::{Error, Result};
use crate::http::Request;
use crate::http::ip::{self, AddressList};
use crate::js::Fields;
use crate::log;
use serde_json::{Value, json};
use std::net::IpAddr;

/// Headers that already mean something, and so cannot also name a user.
const RESERVED: [&str; 12] = [
    "authorization",
    "connection",
    "content-length",
    "content-type",
    "cookie",
    "forwarded",
    "host",
    "transfer-encoding",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
];

const REFUSED: &str = "Your reverse proxy did not sign you in. The server log says why.";
const UNUSABLE: &str =
    "Your reverse proxy signed you in as an account that cannot be used here. The server log says why.";

pub struct HeaderAuth {
    trusted: AddressList,
    user_header: String,
    /// Empty when groups are not read. There is no default: a header the proxy does not set is one
    /// the browser can.
    groups_header: String,
    auto_register: bool,
    admin_group: String,
    allowed_groups: Vec<String>,
}

/// Why a server cannot run with header sign-in on: anything else that says who somebody is.
fn conflict(multi_user: bool, oidc: bool, method: Option<&str>) -> Option<&'static str> {
    if !multi_user {
        Some("Header sign-in needs multi-user mode (ytdl_multi_user_mode).")
    } else if oidc {
        Some("Header sign-in cannot be enabled together with OIDC (ytdl_oidc_enabled). Turn one of them off.")
    } else if method == Some("ldap") {
        Some(
            "Header sign-in cannot be enabled together with LDAP (ytdl_auth_method). Set the auth method back to \
             internal, or turn header sign-in off.",
        )
    } else {
        None
    }
}

/// The same check on a config that is about to be saved, which would stop the next start.
pub fn conflict_in(root: &Value) -> Option<&'static str> {
    let users = root.value("Users");
    let advanced = root.value("Advanced");
    let oidc = config::parse_bool(users.value("oidc").field("enabled"), false);
    conflict(advanced.is_truthy("multi_user_mode"), oidc, users.text("auth_method"))
}

fn check_name(setting: &str, name: &str) -> Result<()> {
    if name.parse::<http::HeaderName>().is_err() {
        return Err(Error::new(format!("{setting} {} is not a valid header name.", log::quote(name))));
    }
    if RESERVED.contains(&name.to_lowercase().as_str()) {
        return Err(Error::new(format!("{setting} cannot be {name}: that header already means something else.")));
    }
    Ok(())
}

fn in_group(groups: &[String], group: &str) -> bool {
    groups.iter().any(|member_of| member_of.to_lowercase() == group.to_lowercase())
}

impl HeaderAuth {
    /// Reads the settings, or gives None when header sign-in is off.
    pub fn from_config(config: &Config) -> Result<Option<Self>> {
        let is_on = |key, fallback| config::parse_bool(Some(&config.get(key)), fallback);
        if !is_on("ytdl_header_auth_enabled", false) {
            return Ok(None);
        }
        let text = |key: &str, fallback: &str| {
            let configured = config.text(key);
            let configured = configured.trim();
            if configured.is_empty() { fallback.to_string() } else { configured.to_string() }
        };
        let method = config.text("ytdl_auth_method");
        if let Some(conflict) = conflict(config.multi_user(), is_on("ytdl_oidc_enabled", false), Some(&method)) {
            return Err(Error::new(conflict));
        }

        let trusted = AddressList::parse(&config.text("ytdl_header_auth_trusted_proxies"));
        let setting = "ytdl_header_auth_trusted_proxies";
        if !trusted.invalid.is_empty() {
            return Err(Error::new(format!(
                "{setting} has entries that are not IP addresses or CIDR ranges: {}. Host names are not accepted.",
                trusted.invalid.join(", ")
            )));
        }
        if trusted.entries.is_empty() {
            let error = format!("{setting} is empty. List the address of the proxy that sets the header.");
            return Err(Error::new(error));
        }
        let everybody: Vec<_> = trusted
            .entries
            .iter()
            .filter(|entry| entry.net.prefix_len() == 0)
            .map(|entry| entry.text.as_str())
            .collect();
        if !everybody.is_empty() {
            return Err(Error::new(format!(
                "{setting} cannot contain {}: that trusts every address, so anybody could send the header.",
                everybody.join(", ")
            )));
        }

        let settings = Self {
            trusted,
            user_header: text("ytdl_header_auth_user_header", "Remote-User"),
            groups_header: text("ytdl_header_auth_groups_header", ""),
            auto_register: is_on("ytdl_header_auth_auto_register", true),
            admin_group: text("ytdl_header_auth_admin_group", "admin"),
            allowed_groups: config::parse_list(&config.get("ytdl_header_auth_allowed_groups")),
        };
        check_name("ytdl_header_auth_user_header", &settings.user_header)?;
        if !settings.groups_header.is_empty() {
            check_name("ytdl_header_auth_groups_header", &settings.groups_header)?;
            if settings.groups_header.eq_ignore_ascii_case(&settings.user_header) {
                let name = &settings.groups_header;
                let error = format!("ytdl_header_auth_groups_header cannot be {name}: that header names the user.");
                return Err(Error::new(error));
            }
        } else if !settings.allowed_groups.is_empty() {
            return Err(Error::new(
                "ytdl_header_auth_allowed_groups needs ytdl_header_auth_groups_header: name the header your proxy puts \
                 the groups in.",
            ));
        }
        settings.announce();
        Ok(Some(settings))
    }

    fn proxies(&self) -> Vec<&str> {
        self.trusted.entries.iter().map(|entry| entry.text.as_str()).collect()
    }

    fn announce(&self) {
        let (user, groups, proxies) = (&self.user_header, &self.groups_header, self.proxies().join(", "));
        if groups.is_empty() {
            log::info(format!("Header sign-in enabled: reading {user} from {proxies}."));
            log::warn(
                "Header sign-in: ytdl_header_auth_groups_header is not set, so nobody who signs in through the proxy \
                 will be an administrator.",
            );
        } else {
            log::info(format!(
                "Header sign-in enabled: reading {user} and {groups} from {proxies}. Members of '{}' are \
                 administrators.",
                self.admin_group
            ));
        }
        if !self.allowed_groups.is_empty() {
            let allowed: Vec<_> = self.allowed_groups.iter().map(|group| format!("'{group}'")).collect();
            log::info(format!("Header sign-in: only members of {} can sign in.", allowed.join(", ")));
        }
    }

    /// Every copy of a header, kept apart.
    fn values(request: &Request, name: &str) -> Vec<String> {
        if name.is_empty() {
            return Vec::new();
        }
        let values = request.headers.get_all(name).iter();
        values.map(|value| String::from_utf8_lossy(value.as_bytes()).trim().to_string()).collect()
    }

    /// The name and groups a request carries, if it is entitled to carry any. Only the machine
    /// that opened the connection counts, because X-Forwarded-For is what that machine wrote.
    fn identity(&self, request: &Request) -> std::result::Result<(String, Vec<String>), String> {
        let peer = ip::normalize(request.peer);
        if !self.trusted.contains(peer) {
            return Err(format!("the request came from {peer}, which is not in ytdl_header_auth_trusted_proxies."));
        }
        let repeated = |name: &str| {
            format!(
                "the request from {peer} carried {name} more than once. The proxy has to replace the header, not add \
                 to one the client sent."
            )
        };
        let names = Self::values(request, &self.user_header);
        let Some(name) = names.iter().find(|name| !name.is_empty()) else {
            return Err(format!("the proxy at {peer} did not send {}.", self.user_header));
        };
        if names.len() > 1 {
            return Err(repeated(&self.user_header));
        }
        let groups = Self::values(request, &self.groups_header);
        if groups.len() > 1 {
            return Err(repeated(&self.groups_header));
        }
        // Authelia and oauth2-proxy separate groups with commas, Authentik with |.
        let groups = groups.first().map_or("", String::as_str).split([',', '|']).map(str::trim);
        Ok((name.clone(), groups.filter(|group| !group.is_empty()).map(String::from).collect()))
    }

    /// Signs in whoever the proxy says the request is from, or says why not.
    pub async fn sign_in(
        &self,
        app: &App,
        request: &Request,
    ) -> Result<std::result::Result<Value, (u16, &'static str)>> {
        let (name, groups) = match self.identity(request) {
            Ok(identity) => identity,
            Err(problem) => {
                log::warn(format!("Header sign-in refused: {problem}"));
                return Ok(Err((401, REFUSED)));
            }
        };
        if !self.allowed_groups.is_empty() && !self.allowed_groups.iter().any(|group| in_group(&groups, group)) {
            log::warn(format!(
                "Header sign-in refused: {} is in none of ytdl_header_auth_allowed_groups ({}).",
                log::quote(&name),
                self.allowed_groups.join(", ")
            ));
            return Ok(Err((403, UNUSABLE)));
        }
        let role = if in_group(&groups, &self.admin_group) { "admin" } else { "user" };
        Ok(self.account(app, &name, role).await?.ok_or((403, UNUSABLE)))
    }

    /// The account a name belongs to, made on its first sign-in when that is allowed. It is found
    /// by its uid alone: a name is a label, and a rename would hand over a library. The role
    /// follows the groups at every sign-in.
    async fn account(&self, app: &App, uid: &str, role: &str) -> Result<Option<Value>> {
        let _changing = app.accounts.lock().await;
        if !accounts::is_plain_uid(uid) {
            log::error(format!(
                "Header sign-in refused: {} is not a usable user name. A name can only contain letters, digits, and . \
                 _ @ -",
                log::quote(uid)
            ));
            return Ok(None);
        }
        let by_uid = Filter::by("uid", uid);
        let Some(user) = app.db.get("users", &by_uid).await? else {
            if !self.auto_register {
                log::error(format!(
                    "Header sign-in refused: there is no account '{uid}', and registering one on first sign-in is off."
                ));
                return Ok(None);
            }
            // Two accounts with one name would leave password sign-in guessing between them.
            if app.db.get("users", &Filter::by("name", uid)).await?.is_some() {
                log::error(format!(
                    "Header sign-in refused: a different account is already named '{uid}'. Rename it, or remove it, \
                     first."
                ));
                return Ok(None);
            }
            let user = accounts::new_user(NewUser { uid, name: uid, hash: None, method: "header", role });
            app.db.insert("users", user).await?;
            log::info(format!("Created the account '{uid}' on its first header sign-in."));
            return app.db.get("users", &by_uid).await;
        };
        if user.text("role") == Some(role) {
            return Ok(Some(user));
        }
        app.db.update("users", &by_uid, json!({"role": role})).await?;
        let made = if role == "admin" { "an administrator" } else { "an ordinary user" };
        log::info(format!("Header sign-in made '{uid}' {made}, following ytdl_header_auth_admin_group."));
        app.db.get("users", &by_uid).await
    }

    /// The settings in force, and what the server made of the request that asks.
    pub fn status(&self, request: &Request) -> Value {
        let peer: IpAddr = ip::normalize(request.peer);
        json!({
            "enabled": true,
            "user_header": self.user_header,
            "groups_header": self.groups_header,
            "trusted_proxies": self.proxies(),
            "auto_register": self.auto_register,
            "admin_group": self.admin_group,
            "allowed_groups": self.allowed_groups,
            "request": {
                "peer": peer.to_string(),
                "trusted": self.trusted.contains(peer),
                "values": Self::values(request, &self.user_header),
                "group_values": Self::values(request, &self.groups_header),
            },
        })
    }
}

/// Whether the config has header sign-in on, whatever the server was started with.
pub fn is_configured(section: Option<&Value>) -> bool {
    section.is_some_and(|section| config::parse_bool(section.field("enabled"), false))
}
