//! The settings of the servers, checked before they are saved.

use super::network::is_elsewhere;
use crate::config::Config;
use crate::js::{self, Fields};
use serde_json::{Value, json};
use url::Url;

const NOT_TEXT: &str = "AI settings must be text values of at most 4096 characters.";
const NO_ADDRESS: &str = "Enter the AI server URL, such as http://192.168.1.10:8080.";
const NOT_LOCAL: &str = "AI servers must use a loopback or private network address.";
const NO_WHISPER: &str = "Enter the Whisper server's address, such as tcp://192.168.1.20:10300.";

fn has_extras(url: &Url) -> bool {
    !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
}

/// The settings as they are saved.
#[derive(Clone)]
pub struct Settings {
    pub enabled: bool,
    pub base_url: String,
    pub model: String,
    pub api_key: String,
    /// Whether the model can see, and hear.
    pub vision: bool,
    pub audio: bool,
    pub whisper_url: String,
}

impl Settings {
    pub fn of(config: &Config) -> Self {
        let text = |name: &str| config.get(&format!("ytdl_ai_{name}")).as_str().unwrap_or("").to_string();
        let is_on = |name: &str| config.get(&format!("ytdl_ai_{name}")) == true;
        Self {
            enabled: is_on("enabled"),
            base_url: text("base_url"),
            model: text("model"),
            api_key: text("api_key"),
            vision: is_on("vision"),
            audio: is_on("audio"),
            whisper_url: text("whisper_url"),
        }
    }

    pub fn check(&self) -> Result<(), String> {
        validate(&json!({
            "enabled": self.enabled,
            "base_url": self.base_url,
            "model": self.model,
            "api_key": self.api_key,
            "whisper_url": self.whisper_url,
        }))
    }
}

/// Where the API is. Both the address of the server and that of its API will do.
pub fn api_root(address: &str) -> Result<String, String> {
    let url = Url::parse(js::trim(address)).map_err(|_| NO_ADDRESS)?;
    if !["http", "https"].contains(&url.scheme()) || has_extras(&url) {
        return Err("AI server URLs must use HTTP or HTTPS, without credentials, a query, or a fragment.".into());
    }
    if is_elsewhere(&url) {
        return Err(NOT_LOCAL.into());
    }
    let path = url.path().trim_end_matches('/');
    let version = if path.to_lowercase().ends_with("/v1") { "" } else { "/v1" };
    Ok(format!("{}{path}{version}", url.origin().ascii_serialization()))
}

/// The address and key of a server, which are saved ahead of the rest for its models to be listed.
pub fn check_server(address: &str, key: &str) -> Result<(), String> {
    if [address, key].iter().any(|text| !is_short(text)) {
        return Err(NOT_TEXT.into());
    }
    api_root(address).map(drop)
}

/// The address of a Whisper server, as a host and port, with or without `tcp://`.
pub fn whisper_address(address: &str) -> Result<Url, String> {
    let address = js::trim(address);
    let address = if address.contains("://") { address.into() } else { format!("tcp://{address}") };
    let url = Url::parse(&address).ok().filter(|url| url.host_str().is_some_and(|host| !host.is_empty()));
    let url = url.ok_or(NO_WHISPER)?;
    if url.scheme() != "tcp" || has_extras(&url) || !["", "/"].contains(&url.path()) {
        return Err("Whisper servers are reached over the Wyoming protocol: enter tcp:// and the host and port, such \
                    as tcp://192.168.1.20:10300."
            .into());
    }
    if is_elsewhere(&url) {
        return Err("Whisper servers must use a loopback or private network address.".into());
    }
    Ok(url)
}

/// Ollama names the models that run in its cloud like this. They would send media off the network.
pub fn is_cloud_model(model: &str) -> bool {
    model.to_lowercase().split(['-', ':']).any(|part| part == "cloud")
}

fn is_short(text: &str) -> bool {
    text.encode_utf16().count() <= 4096
}

pub fn validate(settings: &Value) -> Result<(), String> {
    match settings.field("enabled") {
        None | Some(Value::Bool(false)) => return Ok(()),
        Some(Value::Bool(true)) => {}
        Some(_) => return Err("AI enabled must be true or false.".into()),
    }
    let text = |name| settings.text(name).filter(|text| is_short(text)).ok_or(NOT_TEXT);
    let (server, model) = (text("base_url")?, text("model")?);
    text("api_key")?;
    if ["vision", "audio"].iter().any(|name| settings.field(name).is_some_and(|value| !value.is_boolean())) {
        return Err("Vision and Audio must be true or false.".into());
    }
    let whisper = match settings.field("whisper_url") {
        None | Some(Value::Null) => "",
        Some(_) => text("whisper_url")?,
    };
    let has_whisper = !js::trim(whisper).is_empty();
    if !js::trim(server).is_empty() || !has_whisper {
        api_root(server)?;
    }
    if has_whisper {
        whisper_address(whisper)?;
    }
    if is_cloud_model(model) {
        return Err("Choose a model that runs on your server. Cloud models are not supported.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn what_is_saved_has_to_be_of_the_right_kind() {
        let with = |changes: Value| {
            let mut settings = json!({"enabled": true, "base_url": "http://10.0.0.1", "model": "gemma", "api_key": ""});
            settings.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
            validate(&settings)
        };
        assert_eq!(with(json!({"vision": true, "audio": false})), Ok(()));
        assert_eq!(with(json!({"enabled": "yes"})).unwrap_err(), "AI enabled must be true or false.");
        assert_eq!(with(json!({"audio": "yes"})).unwrap_err(), "Vision and Audio must be true or false.");
        assert_eq!(with(json!({"enabled": false, "audio": "yes"})), Ok(()));
    }

    #[test]
    fn only_local_servers_are_accepted() {
        for (address, is_fine) in [
            ("http://192.168.1.10:8080", true),
            ("http://[::1]:8080/v1", true),
            ("https://ai.lan", true),
            ("http://8.8.8.8", false),
            ("http://user@10.0.0.1", false),
            ("ftp://10.0.0.1", false),
            ("", false),
        ] {
            assert_eq!(api_root(address).is_ok(), is_fine, "{address}");
        }
        for (address, is_fine) in
            [("10.0.0.2", true), ("tcp://whisper:10300", true), ("http://10.0.0.2", false), ("8.8.8.8:10300", false)]
        {
            assert_eq!(whisper_address(address).is_ok(), is_fine, "{address}");
        }
    }

    #[test]
    fn the_api_is_found_with_or_without_its_path() {
        for (address, root) in [
            ("http://10.0.0.1:8080", "http://10.0.0.1:8080/v1"),
            (" http://10.0.0.1:8080/V1/ ", "http://10.0.0.1:8080/V1"),
            ("https://ai.lan/api//", "https://ai.lan/api/v1"),
        ] {
            assert_eq!(api_root(address).as_deref(), Ok(root));
        }
        assert!(check_server("http://10.0.0.1", &"x".repeat(4097)).is_err());
    }

    #[test]
    fn a_cloud_model_is_refused() {
        let settings =
            |model: &str| json!({"enabled": true, "base_url": "http://10.0.0.1", "model": model, "api_key": ""});
        assert!(validate(&settings("gemma")).is_ok() && validate(&settings("cloudy")).is_ok());
        assert!(validate(&settings("gpt-oss:120b-cloud")).is_err());
        assert!(validate(&json!({"enabled": false})).is_ok());
    }
}
