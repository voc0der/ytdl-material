//! The server's state, and what it does as it starts.

use crate::auth::header::HeaderAuth;
use crate::auth::{accounts, oidc};
use crate::config::Config;
use crate::data;
use crate::db::Db;
use crate::downloads::queue;
use crate::error::Result;
use crate::http::ip::{AddressList, TrustProxy};
use crate::http::limit::Limits;
use crate::js;
use crate::jsonfile::JsonFile;
use crate::library::{archive, comments, conversion, copies, folders, shares, snips};
use crate::media::transcoding;
use crate::{ai, discover, hooks, log, migration, notifications, remote, subscriptions, tasks, update, ytdlp};
use serde_json::{Value, json};
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, PoisonError, RwLock};
use url::Url;

pub struct App {
    pub config: &'static Config,
    pub db: Db,
    /// Where the interface and the API's description are.
    pub folder: PathBuf,
    pub users_file: JsonFile,
    /// Signs session tokens.
    pub secret: String,
    pub limits: Limits,
    pub header_auth: Option<HeaderAuth>,
    pub oidc: Option<oidc::Provider>,
    /// The API's description, when it is served.
    pub api_description: Option<PathBuf>,
    pub runtime: Value,
    pub version_info: Value,
    pub updates: update::Updates,
    pub transcoding: transcoding::Transcoding,

    /// Held while an account is looked for and then written.
    pub accounts: tokio::sync::Mutex<()>,
    pub playlist_sync: tokio::sync::Mutex<()>,
    /// Held while a synced playlist is read and then written.
    pub syncs: tokio::sync::Mutex<()>,
    pub task_start: tokio::sync::Mutex<()>,
    /// Held while a link that works once is used up.
    pub burning: tokio::sync::Mutex<()>,

    pub jobs: tasks::Jobs,
    pub comments: comments::Comments,
    pub snips: snips::Snips,
    pub copies: copies::Copies,
    pub queue: queue::Queue,
    /// The checks of subscriptions.
    pub checks: subscriptions::Checks,
    pub discover: discover::Discover,
    pub ai: ai::Ai,
    /// Links that are played without being downloaded.
    pub remote: remote::Remote,
    pub outgoing: notifications::Outgoing,
    pub hooks: hooks::Queue,
    /// Every run of yt-dlp.
    pub processes: ytdlp::Processes,
    /// Held while yt-dlp is replaced by its latest release.
    pub ytdlp_update: tokio::sync::Mutex<()>,
    /// Told when the server is to stop, for the process manager to start it again.
    pub restart: tokio::sync::Notify,

    live: RwLock<Arc<Live>>,
}

/// What follows the settings, worked out once each time they are saved.
struct Live {
    origin: String,
    trust_proxy: Arc<TrustProxy>,
    whitelist: Option<AddressList>,
}

/// A variable of the install, in either of the cases it is written in.
fn environment(name: &'static str) -> Option<(String, String)> {
    [name.to_string(), name.to_uppercase()].into_iter().find_map(|name| {
        let value = std::env::var(&name).ok()?;
        Some((name, value))
    })
}

fn parse_umask(text: &str) -> Option<libc::mode_t> {
    let text = text.trim();
    let digits = text.strip_prefix("0o").or_else(|| text.strip_prefix("0O")).unwrap_or(text);
    libc::mode_t::from_str_radix(digits, 8).ok().filter(|mask| *mask <= 0o777)
}

/// Sets the umask, and says how the process runs, for the settings page. Reading the umask means
/// setting it, so this is done before anything else runs.
pub fn set_up_process() -> Value {
    let wanted = environment("ytdl_umask");
    let wanted = wanted.as_ref().and_then(|(_, text)| parse_umask(text));
    // SAFETY: these calls only read or replace numbers of this process, and cannot fail.
    let (umask, uid, gid) = unsafe {
        let current = libc::umask(0o022);
        let umask = wanted.unwrap_or(current);
        libc::umask(umask);
        (umask, libc::getuid(), libc::getgid())
    };
    let trust_proxy = environment("ytdl_trust_proxy").map(|(_, text)| text.trim().to_string());
    json!({
        "trust_proxy": trust_proxy.filter(|text| !text.is_empty()),
        "log_level": log::env_override().map(|(level, variable)| json!({"level": level, "variable": variable})),
        "uid": uid,
        "gid": gid,
        "umask": umask,
    })
}

/// The address the app is reached at. One without a scheme is read as http.
fn server_url(config: &Config) -> Url {
    let configured = config.text("ytdl_url");
    let configured = if configured.is_empty() { "http://example.com".into() } else { configured };
    let scheme = configured.split_once("://").map(|(scheme, _)| scheme);
    let has_scheme = scheme.is_some_and(|scheme| {
        scheme.starts_with(|char: char| char.is_ascii_alphabetic())
            && scheme.chars().all(|char| char.is_ascii_alphanumeric() || "+.-".contains(char))
    });
    let candidate = if has_scheme { configured.clone() } else { format!("http://{configured}") };
    Url::parse(&candidate).ok().filter(|url| ["http", "https"].contains(&url.scheme())).unwrap_or_else(|| {
        log::warn(format!(
            "The configured URL '{configured}' is not a web address, so http://example.com is used instead."
        ));
        Url::parse("http://example.com").expect("the default is an address")
    })
}

fn origin(config: &Config) -> String {
    let variable = |name| std::env::var(name).unwrap_or_default();
    let codespace = variable("CODESPACES");
    let configured = server_url(config);
    if codespace.is_empty() {
        return configured.origin().ascii_serialization();
    }
    format!("https://{}-4200.{}", variable("CODESPACE_NAME"), variable("GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN"))
}

impl Live {
    fn load(config: &Config) -> Result<Self> {
        let agent = config.text("ytdl_custom_downloading_agent");
        let agents = ["aria2c", "avconv", "axel", "curl", "ffmpeg", "httpie", "wget"];
        if !config.is_on("ytdl_use_default_downloading_agent") && agents.contains(&agent.as_str()) {
            log::info(format!("Using non-default downloading agent '{agent}'"));
        }
        let origin = origin(config);
        if log::env_override().is_none() {
            log::set_configured_level(&config.text("ytdl_logger_level"));
        }

        let whitelist = config.text("ytdl_reverse_proxy_whitelist");
        let whitelist = Some(whitelist).filter(|text| !text.trim().is_empty()).map(|text| AddressList::parse(&text));
        for entry in whitelist.iter().flat_map(|list| &list.invalid) {
            log::warn(format!("Invalid CIDR range in whitelist: {entry}"));
        }
        let trust_proxy = Arc::new(trust_proxy(whitelist.as_ref())?);

        keep_libraries_apart(config);
        check_default_language(config);
        Ok(Self { origin, trust_proxy, whitelist })
    }
}

fn trust_proxy(whitelist: Option<&AddressList>) -> Result<TrustProxy> {
    if let Some((name, value)) = environment("ytdl_trust_proxy")
        && let Some(trusted) = TrustProxy::parse(&value)?
    {
        log::info(format!("Express trust proxy configured from {name}: {}", log::quote(value.trim())));
        return Ok(trusted);
    }
    match whitelist.filter(|list| !list.entries.is_empty()).cloned() {
        Some(list) => {
            log::info("Express trust proxy configured from reverse proxy whitelist.");
            Ok(TrustProxy::Listed(list))
        }
        None => Ok(TrustProxy::Nobody),
    }
}

/// Users cannot share one copy of a video yet, whatever the environment or a saved file says.
fn keep_libraries_apart(config: &Config) {
    if config.get("ytdl_dedupe_library") == Value::Bool(false) {
        return;
    }
    log::warn(
        "ytdl_dedupe_library cannot be turned on yet: users do not share one copy of a video, \
         and each keeps their own. It has been set to false.",
    );
    config.set("ytdl_dedupe_library", false.into());
}

/// Browsers load the catalog of the language by its name, so it has to be spelled as that is.
fn check_default_language(config: &Config) {
    let configured = config.get("ytdl_default_language");
    let text = if configured.is_null() { String::new() } else { js::to_text(&configured) };
    let wanted = text.trim().replace('_', "-").to_lowercase();
    let known = data::INTERFACE_LANGUAGES.iter().find(|language| language.to_lowercase() == wanted);
    if known.is_none() && !wanted.is_empty() {
        log::warn(format!(
            "ytdl_default_language is '{text}', which the interface is not translated into, so English is used \
             instead. Use one of: {}.",
            data::INTERFACE_LANGUAGES.join(", ")
        ));
    }
    let language = known.copied().unwrap_or("en");
    if configured.as_str() != Some(language) {
        config.set("ytdl_default_language", language.into());
    }
}

fn documentation(config: &Config, folder: &Path) -> Option<PathBuf> {
    if !config.is_on("ytdl_enable_documentation_api") {
        return None;
    }
    let name = "Public API v1.yaml";
    let candidates = [folder.join("..").join(name), folder.join(name)];
    let found = candidates.iter().find(|path| path.exists()).cloned();
    match &found {
        Some(_) => log::info("Documentation API enabled at /docs. Restart required for config changes to take effect."),
        None => {
            let checked: Vec<_> = candidates.iter().map(|path| path.display().to_string()).collect();
            log::error(format!(
                "Documentation API startup failed: OpenAPI spec not found. Checked: {}",
                checked.join(", ")
            ));
        }
    }
    found
}

fn read_json(path: &str) -> Option<Value> {
    fs::read_to_string(path).ok().and_then(|text| js::parse(&text).ok())
}

impl App {
    /// Reads the settings and opens the data. Nothing answers requests until this is done.
    pub async fn start(runtime: Value) -> Result<&'static Self> {
        let config: &'static Config = Box::leak(Box::new(Config::from_env()));
        config.initialize()?;
        let db_file_defaults = json!({
            "playlists": [],
            "files": [],
            "configWriteFlag": false,
            "downloads": {},
            "subscriptions": [],
            "files_to_db_migration_complete": false,
            "tasks_manager_role_migration_complete": false,
            "archives_migration_complete": false,
        });
        let db_file = JsonFile::open("appdata/db.json")?;
        db_file.set_defaults(db_file_defaults)?;
        let users_file = JsonFile::open("appdata/users.json")?;
        let admin = ["filemanager", "settings", "subscriptions", "sharing", "advanced_download", "downloads_manager"];
        users_file.set_defaults(json!({
            "users": [],
            "roles": {
                "admin": {"permissions": admin},
                "user": {"permissions": ["filemanager", "subscriptions", "sharing"]},
            },
        }))?;
        if users_file.get("jwt_secret").as_str().is_none_or(str::is_empty) {
            users_file.set("jwt_secret", crate::auth::tokens::random_text().into())?;
        }
        let secret = users_file.get("jwt_secret").as_str().unwrap_or_default().to_string();

        config.apply_environment();
        // Heroku chooses the port, and says which it is.
        let given = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        if let (Some(_), Some(port)) = (given("USING_HEROKU"), given("PORT")) {
            config.set("ytdl_port", port.into());
        }
        // Ahead of OIDC, for a server set up for both to be told that, and not whatever is made of
        // the provider first.
        let header_auth =
            HeaderAuth::from_config(config).map_err(|error| error.context("Header sign-in startup failed"))?;
        let provider = oidc::Provider::from_config(config).await;
        let oidc = provider.map_err(|error| error.context("OIDC startup failed"))?;
        let live = Live::load(config)?;
        let folder = std::env::var_os("YTDL_APP_DIR").map_or_else(|| ".".into(), PathBuf::from);
        let hooks = hooks::Queue::start(folder.join("hooks"));
        let missing = json!({"type": "N/A", "tag": "N/A", "commit": "N/A", "date": "N/A"});

        let app = Self {
            config,
            db: Db::open(config)?,
            api_description: documentation(config, &folder),
            folder,
            users_file,
            secret,
            limits: Limits::default(),
            header_auth,
            oidc,
            runtime,
            version_info: read_json("version.json").unwrap_or(missing),
            updates: update::Updates::new(),
            transcoding: Default::default(),
            accounts: Default::default(),
            playlist_sync: Default::default(),
            syncs: Default::default(),
            task_start: Default::default(),
            burning: Default::default(),
            jobs: Default::default(),
            comments: Default::default(),
            snips: Default::default(),
            copies: Default::default(),
            queue: Default::default(),
            checks: Default::default(),
            discover: Default::default(),
            ai: Default::default(),
            remote: Default::default(),
            outgoing: Default::default(),
            hooks,
            processes: Default::default(),
            ytdlp_update: Default::default(),
            restart: Default::default(),
            live: RwLock::new(Arc::new(live)),
        };
        let app: &'static Self = Box::leak(Box::new(app));
        app.limits.redis.clone().connect(config.text("ytdl_redis_connection_string"));
        app.db.connect().await?;
        migration::run(app, &db_file).await?;
        accounts::set_up_roles(app).await?;
        app.add_task_permission(&db_file).await?;
        tasks::set_up(app).await?;
        app.check_old_archives(&db_file).await?;
        if let Some((_, uid)) = environment("ytdl_oidc_migrate_videos").filter(|(_, uid)| !uid.is_empty()) {
            oidc::give_unowned_media(app, &uid).await?;
        }
        shares::assign_missing(app).await?;
        shares::apply_expiry_limit(app).await?;
        notifications::start(app);
        // Before anything else can reach the files of a conversion that a stop cut off.
        let recovered = conversion::recover(app).await;
        recovered.unwrap_or_else(|error| log::error(format!("Could not clean up a cut off codec conversion: {error}")));
        queue::start(app).await?;
        tokio::spawn(async move {
            if let Err(error) = ytdlp::check_for_update(app, &ytdlp::default_fork(config)).await {
                log::error(error.to_string());
            }
        });

        tokio::spawn(transcoding::run_flight_test(app));
        config.on_change(move |key| {
            app.ai.on_change(key);
            app.outgoing.on_change(key);
            if key == "ytdl_transcoding" {
                tokio::spawn(transcoding::run_flight_test(app));
            }
        });
        subscriptions::start(app).await?;
        Ok(app)
    }

    async fn add_task_permission(&self, db_file: &JsonFile) -> Result<()> {
        let flag = "tasks_manager_role_migration_complete";
        if js::truthy(&db_file.get(flag)) {
            return Ok(());
        }
        log::info("Checking if tasks manager role permissions exist for admin user...");
        accounts::change_role_permission(self, &"admin".into(), "tasks_manager", true).await?;
        log::info("Task manager permissions check complete!");
        db_file.set(flag, true.into())
    }

    /// Lists of what was downloaded that were kept as text are read in once.
    async fn check_old_archives(&self, db_file: &JsonFile) -> Result<()> {
        let flag = "archives_migration_complete";
        if js::truthy(&db_file.get(flag)) {
            return Ok(());
        }
        let folders = folders::all(self).await?;
        if folders.iter().any(|folder| !archive::old_lists(folder).is_empty()) {
            log::info("Reading the lists of earlier downloads into the database.");
            archive::import_old_lists(self).await?;
        }
        db_file.set(flag, true.into())
    }

    /// Stops what is under way, as the server is stopping.
    pub async fn stop(&self) {
        self.remote.close();
        self.ai.close().await;
        self.checks.close().await;
        self.queue.close().await;
        self.processes.close().await;
    }

    fn live(&self) -> Arc<Live> {
        self.live.read().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// Takes up settings that were just saved.
    pub fn reload(&self) -> Result<()> {
        let live = Arc::new(Live::load(self.config)?);
        *self.live.write().unwrap_or_else(PoisonError::into_inner) = live;
        Ok(())
    }

    pub fn origin(&self) -> String {
        self.live().origin.clone()
    }

    pub fn trust_proxy(&self) -> Arc<TrustProxy> {
        self.live().trust_proxy.clone()
    }

    /// Whether the settings let this machine, a reverse proxy when there is one, connect.
    pub fn allows_peer(&self, peer: IpAddr) -> bool {
        let allowed = self.live().whitelist.as_ref().is_none_or(|list| list.contains(peer));
        if !allowed {
            let peer = crate::http::ip::normalize(peer);
            log::warn(format!("Access denied for reverse proxy IP {peer} - not in whitelist"));
        }
        allowed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_umask_is_octal() {
        assert_eq!(parse_umask("022"), Some(0o022));
        assert_eq!(parse_umask(" 0o27 "), Some(0o027));
        assert!(parse_umask("9").is_none() && parse_umask("").is_none() && parse_umask("7777").is_none());
    }
}
