//! `ytdl_log_level` holds the logger at its level, and is not a setting, so the saved one never
//! hears of it. The settings page showed the saved one, Info, on a server logging at debug.

use crate::harness::App;
use serde_json::json;

#[test]
fn a_level_from_the_environment_is_in_the_config_with_its_variable() {
    let app = App::with(&[("ytdl_log_level", "DEBUG")]);

    let config = app.get("/api/config").ok();

    assert_eq!(config["server_runtime"]["log_level"], json!({"level": "debug", "variable": "ytdl_log_level"}));
    assert_eq!(config["config_file"]["YtdlMaterial"]["Advanced"]["logger_level"], "info");
}
