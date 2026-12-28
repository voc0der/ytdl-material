//! Password sign-in against an LDAP directory.
//!
//! The server binds as its own account, looks for the one entry the name belongs to, and then
//! binds as that entry with the password it was given.

use super::{NewUser, accounts};
use crate::app::App;
use crate::db::Filter;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::log;
use crate::tls::{self, Check};
use ldap3::{LdapConnAsync, LdapConnSettings, LdapError, Scope, SearchEntry};
use rustls::pki_types::ServerName;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use url::Url;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);

const INVALID_CREDENTIALS: u32 = 49;

/// Settings of a library this app once used. Nothing reads them, and whoever has set one should
/// not have to wonder why it does nothing.
const IGNORED: [&str; 7] = [
    "groupSearchBase",
    "groupSearchFilter",
    "groupSearchAttributes",
    "groupDnProperty",
    "includeRaw",
    "cache",
    "reconnect",
];

struct Directory {
    url: Url,
    /// Upgrades a connection that starts out unencrypted.
    start_tls: bool,
    tls: rustls::ClientConfig,
    bind_dn: Option<String>,
    bind_password: String,
    base: String,
    filter: String,
    scope: Scope,
    /// What of an entry names it when its password is tried.
    bind_property: String,
    connect_timeout: Duration,
    answer_timeout: Duration,
}

fn milliseconds(settings: &Value, name: &str, fallback: Duration) -> Duration {
    let configured = js::finite(settings.field(name)).filter(|time| *time > 0.0);
    configured.map_or(fallback, |time| Duration::from_millis(time as u64))
}

/// Reads the `tlsOptions` of the config, which are those of Node's `tls.connect`. One that is not
/// known here could be asking for a stricter check, so it is refused rather than passed over.
fn tls_config(options: &Value) -> Result<rustls::ClientConfig> {
    let pem = |value: &Value| -> Vec<u8> {
        let parts = value.as_array().map_or(std::slice::from_ref(value), Vec::as_slice);
        parts.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n").into_bytes()
    };
    let mut roots = tls::usual_roots();
    let (mut host, mut certificates, mut key) = (None, None, None);
    for (name, value) in options.as_object().into_iter().flatten().filter(|(_, value)| !value.is_null()) {
        match name.as_str() {
            "rejectUnauthorized" => {}
            "ca" => roots = tls::roots(tls::certificates(&pem(value))?)?,
            "cert" => certificates = Some(tls::certificates(&pem(value))?),
            "key" => key = Some(tls::private_key(&pem(value))?),
            "servername" => {
                host = value.as_str().and_then(|name| ServerName::try_from(name.to_string()).ok());
                if host.is_none() {
                    return Err(Error::new("LDAP tlsOptions.servername is not a host name"));
                }
            }
            name => return Err(Error::new(format!("LDAP tlsOptions.{name} is not supported by this server"))),
        }
    }
    let check = match host {
        _ if options.value("rejectUnauthorized") == false => Check::Nothing,
        Some(host) => Check::Name(host),
        None => Check::Everything,
    };
    tls::client(check, roots, certificates.zip(key))
}

impl Directory {
    /// Reads the settings anew for each sign-in, so a change needs no restart.
    fn from_settings(settings: &Value) -> Result<Self> {
        for name in IGNORED.iter().filter(|name| settings.field(name).is_some()) {
            log::warn(format!(
                "LDAP option '{name}' is set but is no longer supported, and is being ignored. If you depend on it, \
                 please open an issue describing what it is doing for you."
            ));
        }
        let text = |name: &str| settings.text(name).filter(|text| !js::trim(text).is_empty()).map(String::from);
        let missing: Vec<_> =
            ["url", "searchBase", "searchFilter"].into_iter().filter(|name| text(name).is_none()).collect();
        let (Some(url), Some(base), Some(filter)) = (text("url"), text("searchBase"), text("searchFilter")) else {
            return Err(Error::new(format!("LDAP is not configured: missing {}.", missing.join(", "))));
        };
        let mut url = Url::parse(url.trim())
            .ok()
            .filter(|url| ["ldap", "ldaps"].contains(&url.scheme()))
            .ok_or_else(|| Error::new("The LDAP URL has to start with ldap:// or ldaps://"))?;

        let options = settings.value("tlsOptions");
        let start_tls = settings.field("starttls").is_some_and(|value| *value == true) && url.scheme() == "ldap";
        // Options for TLS turn it on, whatever the address says. Without this the passwords would be
        // sent in the clear.
        let has_options = options.as_object().is_some_and(|options| !options.is_empty());
        if has_options && !start_tls && url.scheme() == "ldap" {
            let port = url.port().unwrap_or(389);
            url = Url::parse(&url.as_str().replacen("ldap:", "ldaps:", 1))?;
            url.set_port(Some(port)).map_err(|()| Error::new("The LDAP URL names no host"))?;
        }
        let scope = match text("searchScope").as_deref() {
            None | Some("sub") => Scope::Subtree,
            Some("one") => Scope::OneLevel,
            Some("base") => Scope::Base,
            Some(scope) => return Err(Error::new(format!("Unknown LDAP searchScope {}", log::quote(scope)))),
        };
        Ok(Self {
            url,
            start_tls,
            tls: tls_config(&options)?,
            bind_dn: text("bindDN").or_else(|| text("adminDn")),
            bind_password: settings
                .text("bindCredentials")
                .or_else(|| settings.text("adminPassword"))
                .unwrap_or("")
                .into(),
            base,
            filter,
            scope,
            bind_property: text("bindProperty").unwrap_or_else(|| "dn".into()),
            connect_timeout: milliseconds(settings, "connectTimeout", CONNECT_TIMEOUT),
            answer_timeout: milliseconds(settings, "timeout", ANSWER_TIMEOUT),
        })
    }

    /// The uid of the entry a name and password belong to, or None when they belong to none.
    async fn check(self, name: String, password: String) -> std::result::Result<Option<String>, LdapError> {
        let settings = LdapConnSettings::new()
            .set_conn_timeout(self.connect_timeout)
            .set_config(Arc::new(self.tls.clone()))
            .set_starttls(self.start_tls);
        let (connection, mut ldap) = LdapConnAsync::from_url_with_settings(settings, &self.url).await?;
        // It ends once the last handle to it is gone, as this function returns.
        tokio::spawn(connection.drive());

        if let Some(account) = &self.bind_dn {
            let bound = ldap.with_timeout(self.answer_timeout).simple_bind(account, &self.bind_password).await?;
            if bound.rc == INVALID_CREDENTIALS {
                log::error(format!(
                    "LDAP service account bind failed for '{account}'. Check the bind DN and bind credentials in your \
                     LDAP settings -- until they are right, every login will be rejected."
                ));
                return Ok(None);
            }
            bound.success()?;
        }

        let filter = filter_for(&self.filter, &name);
        let wanted = vec!["uid", self.bind_property.as_str()];
        let found = ldap.with_timeout(self.answer_timeout).search(&self.base, self.scope, &filter, wanted).await?;
        let (found, _) = found.success()?;
        let mut entries = found.into_iter().filter(|entry| !entry.is_ref() && !entry.is_intermediate());
        let Some(entry) = entries.next().map(SearchEntry::construct) else { return Ok(None) };
        let others = entries.count();
        if others > 0 {
            // Any of them would be somebody nobody named.
            log::error(format!(
                "LDAP search for {} matched {} entries using filter '{}'. Refusing the login: the filter must identify \
                 exactly one user.",
                log::quote(&name),
                others + 1,
                self.filter
            ));
            return Ok(None);
        }

        let target =
            if self.bind_property == "dn" { Some(entry.dn.as_str()) } else { only(&entry, &self.bind_property) };
        let Some(target) = target.filter(|target| !target.is_empty()) else {
            log::error(format!(
                "LDAP entry for {} has no usable '{}' to bind with.",
                log::quote(&name),
                self.bind_property
            ));
            return Ok(None);
        };
        let bound = ldap.with_timeout(self.answer_timeout).simple_bind(target, &password).await?;
        if bound.rc == INVALID_CREDENTIALS {
            return Ok(None);
        }
        bound.success()?;
        let uid = only(&entry, "uid");
        if !uid.is_some_and(accounts::is_safe_uid) {
            log::error(format!(
                "LDAP login rejected: the directory returned an unusable uid ({}). A uid must be a non-empty string, \
                 and cannot be '.', '..', or contain a path separator.",
                uid.map_or("none, or several".into(), log::quote)
            ));
            return Ok(None);
        }
        // Whether the directory hears that this is over changes nothing.
        let _ = ldap.with_timeout(self.answer_timeout).unbind().await;
        Ok(uid.map(String::from))
    }
}

/// The filter with a name in it, which cannot add to what the filter asks.
fn filter_for(filter: &str, name: &str) -> String {
    filter.replace("{{username}}", &ldap3::ldap_escape(name))
}

/// The value of an attribute that has just one. Names of attributes have no case.
fn only<'a>(entry: &'a SearchEntry, name: &str) -> Option<&'a str> {
    let (_, values) = entry.attrs.iter().find(|(known, _)| known.eq_ignore_ascii_case(name))?;
    match &values[..] {
        [value] => Some(value),
        _ => None,
    }
}

/// The account a name and password of the directory belong to, made on its first sign-in.
pub async fn sign_in(app: &App, name: &str, password: &str) -> Result<Option<Value>> {
    let directory = Directory::from_settings(&app.config.get("ytdl_ldap_config"))?;
    let checking = directory.check(name.to_string(), password.to_string());
    // In a task of its own, because the client panics on an answer it cannot make sense of.
    let uid = tokio::spawn(checking).await?.map_err(|error| Error::new(format!("LDAP: {error}")))?;
    let Some(uid) = uid else { return Ok(None) };

    let _changing = app.accounts.lock().await;
    let by_uid = Filter::by("uid", uid.as_str());
    if let Some(user) = app.db.get("users", &by_uid).await? {
        return Ok(Some(user));
    }
    let user = accounts::new_user(NewUser { uid: &uid, name: &uid, hash: None, method: "ldap", role: "user" });
    app.db.insert("users", user).await?;
    log::verbose(format!("Generated new user {uid} using LDAP"));
    app.db.get("users", &by_uid).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn settings(changes: Value) -> Value {
        let mut settings = json!({"url": "ldap://directory.test", "searchBase": "dc=test", "searchFilter": "(uid=x)"});
        for (name, value) in changes.as_object().into_iter().flatten() {
            settings[name] = value.clone();
        }
        settings
    }

    fn address(changes: Value) -> (String, bool) {
        let directory = Directory::from_settings(&settings(changes)).unwrap();
        (directory.url.to_string(), directory.start_tls)
    }

    #[test]
    fn a_name_cannot_change_what_the_filter_asks() {
        let filter = "(|(uid={{username}})(mail={{username}}))";
        assert_eq!(filter_for(filter, "jdoe"), "(|(uid=jdoe)(mail=jdoe))");
        assert_eq!(filter_for("(uid={{username}})", "a*b(c)\\d\0"), "(uid=a\\2ab\\28c\\29\\5cd\\00)");
    }

    #[test]
    fn options_for_tls_turn_it_on() {
        assert_eq!(address(json!({})), ("ldap://directory.test".into(), false));
        assert_eq!(address(json!({"tlsOptions": {}})), ("ldap://directory.test".into(), false));
        let relaxed = json!({"rejectUnauthorized": false});
        assert_eq!(address(json!({"tlsOptions": relaxed})), ("ldaps://directory.test:389".into(), false));
        let upgraded = address(json!({"tlsOptions": relaxed, "starttls": true}));
        assert_eq!(upgraded, ("ldap://directory.test".into(), true));
        assert!(!address(json!({"url": "ldaps://directory.test", "starttls": true})).1);
    }

    #[test]
    fn refuses_settings_it_would_have_to_guess_at() {
        let error = |settings: &Value| Directory::from_settings(settings).err().unwrap().message;
        assert_eq!(
            error(&json!({"url": " ", "searchBase": "x"})),
            "LDAP is not configured: missing url, searchFilter."
        );
        assert!(error(&settings(json!({"url": "http://directory.test"}))).contains("ldaps://"));
        assert!(error(&settings(json!({"searchScope": "near"}))).contains("near"));
        assert!(error(&settings(json!({"tlsOptions": {"minVersion": "TLSv1.3"}}))).contains("minVersion"));
        assert!(error(&settings(json!({"tlsOptions": {"servername": 5}}))).contains("servername"));
    }

    #[test]
    fn certificates_are_given_as_they_are_in_the_files() {
        let key = rcgen::KeyPair::generate().unwrap();
        let certificate = rcgen::CertificateParams::new(vec!["a.test".into()]).unwrap().self_signed(&key).unwrap();
        let (certificate, key) = (certificate.pem(), key.serialize_pem());
        let with = |options: Value| Directory::from_settings(&settings(json!({"tlsOptions": options})));
        let all = json!({"ca": [certificate, certificate], "cert": certificate, "key": key, "servername": "a.test"});
        assert!(with(all).is_ok());
        assert!(with(json!({"key": certificate})).is_err());
    }

    #[test]
    fn a_search_goes_as_deep_as_the_settings_say() {
        let scope = |name: &str| Directory::from_settings(&settings(json!({"searchScope": name}))).unwrap().scope;
        assert!(matches!([scope("sub"), scope("one"), scope("base")], [Scope::Subtree, Scope::OneLevel, Scope::Base]));
    }

    #[test]
    fn an_attribute_with_two_values_is_none() {
        let attrs = [("UID", vec!["a"]), ("mail", vec!["a", "b"])];
        let attrs = attrs.map(|(name, values)| (name.to_string(), values.into_iter().map(String::from).collect()));
        let entry = SearchEntry { dn: "x".into(), attrs: attrs.into(), bin_attrs: Default::default() };
        assert_eq!((only(&entry, "uid"), only(&entry, "mail"), only(&entry, "sn")), (Some("a"), None, None));
    }
}
