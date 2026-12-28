//! The config file: appdata/default.json, or wherever YTDL_CONFIG_PATH points.

use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::{data, jsonfile, log};
use serde_json::{Map, Value};
use std::env;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

pub const ROOT_KEY: &str = "YtdlMaterial";
/// The root key before the project was renamed.
const LEGACY_ROOT_KEY: &str = concat!("Youtube", "DLMaterial");

const IMPERSONATION_VARIABLES: [&str; 4] = [
    "ytdl_enable_ytdlp_impersonation_dependencies",
    "YTDL_ENABLE_YTDLP_IMPERSONATION_DEPENDENCIES",
    "ytdl_enable_curl_cffi",
    "YTDL_ENABLE_CURL_CFFI",
];

/// A setting that no longer exists. It is removed at startup, and whoever relied on it is told
/// what replaced it: `on` when it was turned on, `off` when it was turned off.
struct Retired {
    path: &'static str,
    on: Option<&'static str>,
    off: Option<&'static str>,
}

const fn retired(path: &'static str) -> Retired {
    Retired { path, on: None, off: None }
}

const RETIRED_ITEMS: [Retired; 11] = [
    Retired {
        path: "YtdlMaterial.Downloader.use_extractor_client_fallback",
        on: Some(
            "The 'use extractor client fallback' setting has been removed. It always applied a fixed \
             yt-dlp client list (--extractor-args youtube:player_client=tv,web) which no longer works and now \
             causes the HTTP 403 download errors it was meant to prevent. yt-dlp now selects its own clients. \
             If you still need to pin one, add it to your global custom args, for example: \
             --extractor-args,,youtube:player_client=default",
        ),
        off: None,
    },
    Retired {
        path: "YtdlMaterial.Advanced.allow_advanced_download",
        on: None,
        off: Some(
            "The 'allow advanced download' setting has been removed. Advanced download options are \
             now always available from the Download button menu, so users who previously could not reach them \
             will see them. Access is still controlled by the 'advanced_download' user permission, which can \
             be revoked per role under Settings if you want to keep it hidden.",
        ),
    },
    retired("YtdlMaterial.API.use_API_key"),
    retired("YtdlMaterial.API.API_key"),
    Retired {
        path: "YtdlMaterial.Subscriptions.redownload_fresh_uploads",
        on: Some(
            "The 'redownload fresh uploads' setting has been removed. It never replaced a file \
             with a better copy, so downloads are unchanged.",
        ),
        off: None,
    },
    retired("YtdlMaterial.Advanced.ai.provider"),
    retired("YtdlMaterial.Advanced.ai.transcription_provider"),
    retired("YtdlMaterial.Advanced.ai.transcription_url"),
    retired("YtdlMaterial.Advanced.ai.transcription_model"),
    retired("YtdlMaterial.Advanced.ai.transcription_api_key"),
    retired("YtdlMaterial.Advanced.ai.language"),
];

const DOWNLOADER_PATH: &str = "YtdlMaterial.Advanced.default_downloader";

#[derive(Clone, PartialEq)]
struct Stamp {
    modified: SystemTime,
    length: u64,
}

type Listener = Box<dyn Fn(&str) + Send + Sync>;

pub struct Config {
    path: PathBuf,
    /// The file as last read, and what it looked like then. Every setting is read from the
    /// file, so that an edit by hand counts at once, but it is only parsed again when it changed.
    cached: Mutex<Option<(Stamp, Arc<Value>)>>,
    /// One change at a time: each reads the file, edits it and writes it back.
    writing: Mutex<()>,
    listeners: Mutex<Vec<Listener>>,
}

impl Config {
    pub fn from_env() -> Self {
        let debug = env::var("YTDL_MODE").as_deref() == Ok("debug");
        let path = env::var("YTDL_CONFIG_PATH")
            .ok()
            .filter(|path| !path.is_empty())
            .unwrap_or_else(|| if debug { "../src/assets/default.json".into() } else { "appdata/default.json".into() });
        Self::at(path)
    }

    pub fn at(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into(), cached: Mutex::default(), writing: Mutex::default(), listeners: Mutex::default() }
    }

    /// Prepares the file at startup: makes it when it is missing, drops retired settings and
    /// adds new ones. One that is there but cannot be read stops the start, because the
    /// defaults would turn multi-user mode off and open the server to anyone.
    pub fn initialize(&self) -> Result<()> {
        if !self.path.exists() {
            log::info("Cannot find config file. Creating one with default values...");
            self.write(&default_config())?;
        }
        self.read().map_err(|error| {
            Error::new(format!(
                "The config file {} cannot be used: {error}. Restore it from a backup or fix it, or move it \
                 away to start again with the default settings.",
                self.path.display()
            ))
        })?;
        self.remove_retired()?;
        self.add_missing()
    }

    fn remove_retired(&self) -> Result<()> {
        let mut config = (*self.read()?).clone();
        let mut changed = false;
        for item in &RETIRED_ITEMS {
            let Some(stored) = js::get_path(&config, item.path).cloned() else { continue };
            if let Some(warning) = if js::truthy(&stored) { item.on } else { item.off } {
                log::warn(warning);
            }
            js::remove_path(&mut config, item.path);
            changed = true;
        }
        if js::get_path(&config, DOWNLOADER_PATH).and_then(Value::as_str) == Some("youtube-dlc") {
            log::warn(
                "The youtube-dlc downloader has been removed; its upstream stopped publishing releases in 2020. \
                 The default downloader has been switched to yt-dlp. The old appdata/bin/youtube-dlc binary is no \
                 longer used and can be deleted.",
            );
            js::set_path(object(&mut config), DOWNLOADER_PATH, "yt-dlp".into());
            changed = true;
        }
        if changed { self.write(&config) } else { Ok(()) }
    }

    fn add_missing(&self) -> Result<()> {
        let mut config = (*self.read()?).clone();
        let defaults = default_config();
        let mut changed = false;
        for (key, path) in data::CONFIG_ITEMS.iter() {
            if js::get_path(&config, path).is_some() {
                continue;
            }
            let Some(default) = js::get_path(&defaults, path) else { continue };
            log::warn(format!("Cannot find config with key '{key}'. Creating one with the default value..."));
            js::set_path(object(&mut config), path, default.clone());
            changed = true;
        }
        if changed { self.write(&config) } else { Ok(()) }
    }

    fn read(&self) -> Result<Arc<Value>> {
        let metadata = fs::metadata(&self.path)?;
        let stamp = Stamp { modified: metadata.modified()?, length: metadata.len() };
        let mut cached = self.cached.lock().expect("reading the config never panics");
        if let Some((seen, config)) = cached.as_ref()
            && *seen == stamp
        {
            return Ok(config.clone());
        }

        let text = fs::read_to_string(&self.path)?;
        if text.trim().is_empty() {
            return Err(Error::new("it is empty"));
        }
        let mut config = js::parse(&text)?;
        if !config.is_object() {
            return Err(Error::new("it does not hold a JSON object"));
        }
        if normalize_root(&mut config) {
            jsonfile::write_file(&self.path, js::stringify_pretty(&config))?;
            log::info(format!("Migrated config root key to '{ROOT_KEY}'."));
            // Written just now, so the stamp is not the file's any more.
            *cached = None;
            return Ok(Arc::new(config));
        }
        let config = Arc::new(config);
        *cached = Some((stamp, config.clone()));
        Ok(config)
    }

    fn write(&self, config: &Value) -> Result<()> {
        jsonfile::write_file(&self.path, js::stringify_pretty(config))?;
        *self.cached.lock().expect("reading the config never panics") = None;
        Ok(())
    }

    /// The whole file, or None when it can no longer be read.
    pub fn file(&self) -> Option<Arc<Value>> {
        self.read().inspect_err(|error| log::error(format!("Failed to get config file: {error}"))).ok()
    }

    /// The file without what is not for everyone who is signed in.
    pub fn redacted_file(&self) -> Option<Value> {
        self.file().map(|config| without(&config, &data::SENSITIVE_CONFIG_PATHS))
    }

    /// The file for a caller who has not signed in, in multi-user mode.
    pub fn anonymous_file(&self) -> Option<Value> {
        self.redacted_file().map(|config| without(&config, &data::AUTHENTICATED_ONLY_CONFIG_PATHS))
    }

    /// Replaces the file with one a client sent. Says whether it was saved.
    pub fn replace(&self, config: Value) -> bool {
        self.save(|current| {
            *current = config;
            normalize_root(current);
        })
    }

    /// Edits the file. A secret the edit leaves out is kept: a client is not shown the secrets,
    /// so one that is missing was never seen, not cleared.
    fn save(&self, edit: impl FnOnce(&mut Value)) -> bool {
        let saved = (|| -> Result<Vec<&'static str>> {
            let _writing = self.writing.lock().expect("saving the config never panics");
            let old = self.read()?;
            let mut new = (*old).clone();
            edit(&mut new);
            for path in data::SENSITIVE_CONFIG_PATHS.iter().chain(data::AUTHENTICATED_ONLY_CONFIG_PATHS.iter()) {
                if let (None, Some(kept)) = (js::get_path(&new, path), js::get_path(&old, path)) {
                    js::set_path(object(&mut new), path, kept.clone());
                }
            }
            self.write(&new)?;
            let changed = data::CONFIG_ITEMS.iter().filter(|(_, path)| {
                js::get_path(&old, path).is_some() && js::get_path(&old, path) != js::get_path(&new, path)
            });
            Ok(changed.map(|(key, _)| *key).collect())
        })();
        match saved {
            Ok(changed) => {
                let listeners = self.listeners.lock().expect("config listeners never panic");
                for key in changed {
                    listeners.iter().for_each(|listener| listener(key));
                }
                true
            }
            Err(error) => {
                log::error(format!("Failed to save the config file: {error}"));
                false
            }
        }
    }

    /// Calls back with the key of each setting that changes.
    pub fn on_change(&self, listener: impl Fn(&str) + Send + Sync + 'static) {
        self.listeners.lock().expect("config listeners never panic").push(Box::new(listener));
    }

    /// A setting, or null when it is not set.
    pub fn get(&self, key: &str) -> Value {
        let Some(path) = data::config_path(key) else {
            log::error(format!("Config item with key '{key}' is not recognized."));
            return Value::Null;
        };
        let stored = self.file().and_then(|config| js::get_path(&config, path).cloned());
        stored.or_else(|| js::get_path(&default_config(), path).cloned()).unwrap_or(Value::Null)
    }

    pub fn is_on(&self, key: &str) -> bool {
        js::truthy(&self.get(key))
    }

    /// A setting as text, empty when it is not set.
    pub fn text(&self, key: &str) -> String {
        match self.get(key) {
            Value::Null => String::new(),
            value => js::to_text(&value),
        }
    }

    /// Where the app is, with the port it listens on.
    pub fn base_url(&self) -> String {
        format!("{}:{}", self.text("ytdl_url"), self.text("ytdl_port"))
    }

    /// Where people reach the app, which behind a proxy is not at the port it listens on.
    pub fn public_url(&self) -> String {
        self.text("ytdl_url").trim_end_matches('/').into()
    }

    pub fn multi_user(&self) -> bool {
        self.is_on("ytdl_multi_user_mode")
    }

    pub fn set(&self, key: &str, value: Value) -> bool {
        self.set_all(vec![(key.to_string(), value)])
    }

    pub fn set_all(&self, items: Vec<(String, Value)>) -> bool {
        self.save(|config| {
            for (key, value) in items {
                let Some(path) = data::config_path(&key) else { continue };
                // The environment only holds text.
                let value = match value.as_str() {
                    Some("true") => Value::Bool(true),
                    Some("false") => Value::Bool(false),
                    _ => value,
                };
                js::set_path(object(config), path, value);
            }
        })
    }

    /// Saves the settings given as environment variables, under their key in either case.
    pub fn apply_environment(&self) {
        self.apply(|key| env::var(key).or_else(|_| env::var(key.to_uppercase())).ok());
    }

    fn apply(&self, given: impl Fn(&str) -> Option<String>) {
        let items: Vec<_> = data::CONFIG_ITEMS
            .iter()
            .filter_map(|(key, _)| Some((key.to_string(), Value::String(given(key)?))))
            .collect();
        if items.is_empty() {
            return;
        }
        if self.set_all(items) {
            log::info("Config items set using ENV variables.");
        } else {
            log::error("ERROR: Failed to set config items using ENV variables.");
        }
    }
}

fn object(config: &mut Value) -> &mut Map<String, Value> {
    if !config.is_object() {
        *config = Value::Object(Map::new());
    }
    config.as_object_mut().expect("just made an object")
}

fn without(config: &Value, paths: &[&str]) -> Value {
    let mut config = config.clone();
    for path in paths {
        js::remove_path(&mut config, path);
    }
    config
}

/// Moves settings from the old root key to the new one. Says whether there were any to move.
pub fn normalize_root(config: &mut Value) -> bool {
    let Some(root) = config.as_object_mut() else { return false };
    if root.contains_key(ROOT_KEY) {
        return false;
    }
    let Some(settings) = root.shift_remove(LEGACY_ROOT_KEY) else { return false };
    root.insert(ROOT_KEY.into(), settings);
    true
}

pub fn impersonation_available() -> bool {
    IMPERSONATION_VARIABLES
        .iter()
        .filter_map(|variable| env::var(variable).ok())
        .any(|value| matches!(value.trim().to_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

fn default_config() -> Value {
    let mut config = data::DEFAULT_CONFIG.clone();
    if impersonation_available() {
        js::set_path(object(&mut config), "YtdlMaterial.Downloader.use_ytdlp_impersonation", true.into());
    }
    config
}

/// "true" and true alike, and the fallback for anything that is neither true nor false.
pub fn parse_bool(value: Option<&Value>, fallback: bool) -> bool {
    match value {
        Some(Value::Bool(value)) => *value,
        Some(Value::String(text)) => match text.trim().to_lowercase().as_str() {
            "true" => true,
            "false" => false,
            _ => fallback,
        },
        _ => fallback,
    }
}

/// The items of a comma-separated setting, or of a list.
pub fn parse_list(value: &Value) -> Vec<String> {
    let items: Vec<String> = match value {
        Value::Array(items) => items.iter().map(js::to_text).collect(),
        value if js::truthy(value) => js::to_text(value).split(',').map(str::to_string).collect(),
        _ => Vec::new(),
    };
    items.iter().map(|item| js::trim(item).to_string()).filter(|item| !item.is_empty()).collect()
}

/// The section of a config a client sent, such as Users.
pub fn section<'a>(config: &'a Value, name: &str) -> Option<&'a Value> {
    config.field(ROOT_KEY)?.field(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use serde_json::json;

    fn config_with(dir: &TempDir, content: &Value) -> Config {
        let path = dir.path().join("default.json");
        fs::write(&path, js::stringify(content)).unwrap();
        Config::at(path)
    }

    #[test]
    fn a_config_that_cannot_be_read_is_refused_and_kept() {
        let dir = TempDir::new();
        let path = dir.path().join("default.json");
        for damaged in ["", "{\"YtdlMaterial\": {", "[]"] {
            fs::write(&path, damaged).unwrap();
            let error = Config::at(&path).initialize().unwrap_err();
            assert!(error.message.contains("cannot be used"), "{error}");
            assert_eq!(fs::read_to_string(&path).unwrap(), damaged);
        }
    }

    #[test]
    fn startup_migrates_the_file() {
        let dir = TempDir::new();
        let mut old = Map::new();
        old.insert(
            LEGACY_ROOT_KEY.into(),
            json!({"API": {"API_key": "x", "use_API_key": true}, "Advanced": {"default_downloader": "youtube-dlc"}}),
        );
        let config = config_with(&dir, &Value::Object(old));
        config.initialize().unwrap();
        let file = config.file().unwrap();
        assert_eq!(file.as_object().unwrap().keys().collect::<Vec<_>>(), [ROOT_KEY]);
        assert_eq!(js::get_path(&file, "YtdlMaterial.API.API_key"), None);
        assert_eq!(config.get("ytdl_default_downloader"), json!("yt-dlp"));
        assert_eq!(config.get("ytdl_port"), json!("17442"));
    }

    #[test]
    fn a_save_keeps_the_secrets_it_was_not_shown() {
        let dir = TempDir::new();
        let config = config_with(&dir, &json!({"YtdlMaterial": {}}));
        config.initialize().unwrap();
        config.set("ytdl_telegram_bot_token", json!("secret"));
        let shown = config.anonymous_file().unwrap();
        assert!(!js::stringify(&shown).contains("secret"));
        assert!(config.replace(shown));
        assert_eq!(config.get("ytdl_telegram_bot_token"), json!("secret"));

        // Sent empty, it was cleared on purpose.
        config.set("ytdl_telegram_bot_token", json!(""));
        assert_eq!(config.get("ytdl_telegram_bot_token"), json!(""));
    }

    #[test]
    fn reports_what_changed() {
        let dir = TempDir::new();
        let config = config_with(&dir, &json!({"YtdlMaterial": {}}));
        config.initialize().unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        config.on_change(move |key| sink.lock().unwrap().push(key.to_string()));
        config.set("ytdl_multi_user_mode", json!("true"));
        config.set("ytdl_multi_user_mode", json!(true));
        assert!(config.multi_user());
        assert_eq!(*seen.lock().unwrap(), ["ytdl_multi_user_mode"]);
    }

    #[test]
    fn a_setting_that_is_gone_leaves_the_file() {
        let dir = TempDir::new();
        let old = json!({"YtdlMaterial": {
            "Downloader": {"use_extractor_client_fallback": true},
            "Advanced": {"allow_advanced_download": false},
            "API": {"use_API_key": false},
        }});
        let config = config_with(&dir, &old);
        config.initialize().unwrap();
        let file = config.file().unwrap();
        for item in RETIRED_ITEMS.iter().chain([&retired("YtdlMaterial.API.use_API_key")]) {
            assert_eq!(js::get_path(&file, item.path), None, "{}", item.path);
        }
    }

    #[test]
    fn a_file_that_is_gone_is_told_of() {
        assert!(Config::from_env().path.ends_with("default.json"));
        let config = Config::at("not/there.json");
        assert!(!config.set("ytdl_port", json!("1")));
        config.apply(|_| None);
        config.apply(|key| Some(key.to_string()));
        assert!(!std::path::Path::new("not").exists());
        // It is as if nothing had been set yet.
        assert_eq!((config.get("ytdl_port"), config.get("ytdl_no_such_key")), (json!("17442"), Value::Null));
    }

    #[test]
    fn reads_what_people_write() {
        let bool = |value: Value| parse_bool(Some(&value), true);
        assert_eq!([json!(" FALSE "), json!("maybe"), json!(0), json!(false)].map(bool), [false, true, true, false]);
        assert_eq!(parse_list(&json!([" a", 1, ""])), ["a", "1"]);
        assert_eq!((parse_list(&json!("a, b,")), parse_list(&json!(""))), (vec!["a".into(), "b".into()], vec![]));
        let mut nothing = Value::Null;
        object(&mut nothing).insert("a".into(), json!(1));
        assert_eq!(nothing, json!({"a": 1}));
    }
}
