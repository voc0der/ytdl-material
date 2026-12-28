//! The language browsers start in, until someone picks their own. The server only hands out one
//! the interface has, so a typo in the environment gives English and a line in the log.

use crate::harness::{App, HERE, sorted, text};
use regex::Regex;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

const WARNING: &str = "which the interface is not translated into";

fn languages() -> Vec<String> {
    let constants = fs::read_to_string(Path::new(HERE).join("data/constants.json")).unwrap();
    let constants: Value = serde_json::from_str(&constants).unwrap();
    constants["interface_languages"].as_array().unwrap().iter().map(text).collect()
}

fn default_language(app: &App) -> String {
    text(&app.get("/api/config").ok()["config_file"]["YtdlMaterial"]["Themes"]["default_language"])
}

#[test]
fn it_can_be_any_language_the_interface_is_translated_into() {
    let translated = Regex::new("<target[^>]*>[^<]").unwrap();
    let catalogs = Path::new(HERE).join("../src/assets/i18n");
    let mut found = vec!["en".to_owned(), "en-GB".to_owned()];
    for entry in fs::read_dir(catalogs).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap();
        let Some(language) = name.strip_prefix("messages.").and_then(|name| name.strip_suffix(".xlf")) else {
            continue;
        };
        if !["en", "en-GB"].contains(&language) && translated.is_match(&fs::read_to_string(&path).unwrap()) {
            found.push(language.to_owned());
        }
    }

    assert!(found.len() > 2);
    assert_eq!(sorted(found), sorted(languages()));
}

#[test]
fn every_one_of_them_is_documented() {
    let page = fs::read_to_string(Path::new(HERE).join("../docs/reference/environment.md")).unwrap();
    let table = page.split_once("### Languages").unwrap().1.split("\n## ").next().unwrap();
    let row = Regex::new(r"(?m)^\| `([^`]+)` \|").unwrap();
    let documented = row.captures_iter(table).map(|row| row[1].to_owned()).collect();

    assert_eq!(sorted(documented), sorted(languages()));
}

#[test]
fn it_is_english_when_nothing_is_set() {
    let app = App::start();

    assert_eq!(default_language(&app), "en");
    assert!(!app.output().contains(WARNING));
}

#[test]
fn it_reaches_a_browser_that_has_not_signed_in() {
    let app = App::with(&[("ytdl_default_language", "de"), ("ytdl_multi_user_mode", "true")]);

    assert_eq!(default_language(&app), "de");
    assert!(!app.output().contains(WARNING));
}

#[test]
fn it_is_read_however_it_is_written() {
    for (given, language) in [("PT-br", "pt-BR"), (" zh_hant ", "zh-Hant"), ("", "en")] {
        let app = App::with(&[("YTDL_DEFAULT_LANGUAGE", given)]);

        assert_eq!(default_language(&app), language, "for {given:?}");
        assert!(!app.output().contains(WARNING));
    }
}

#[test]
fn it_is_english_for_one_there_is_no_translation_for() {
    let app = App::with(&[("ytdl_default_language", "../xx")]);

    assert_eq!(default_language(&app), "en");
    let output = app.output();
    assert!(output.contains("ytdl_default_language is '../xx'") && output.contains(WARNING), "{output}");
    assert!(output.contains(&languages().join(", ")), "{output}");
}

#[test]
fn it_is_checked_again_when_the_settings_are_saved() {
    let app = App::start();
    let mut config = app.get("/api/config").ok()["config_file"].take();
    let mut save = |language: &str| {
        config["YtdlMaterial"]["Themes"]["default_language"] = json!(language);
        app.post("/api/setConfig").json(json!({"new_config_file": config})).expect(200);
        default_language(&app)
    };

    assert_eq!(save("fr"), "fr");
    assert_eq!(save("klingon"), "en");
    assert!(app.output().contains(WARNING));
}
