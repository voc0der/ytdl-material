//! The files of `data`, which are built into the program: the config and its defaults, the tables
//! of the database, and lists that more than one part of the server goes by.

use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

macro_rules! embedded {
    ($name:ident, $file:literal) => {
        pub static $name: LazyLock<Value> = LazyLock::new(|| {
            serde_json::from_str(include_str!(concat!("../data/", $file))).expect(concat!($file, " is valid"))
        });
    };
}

embedded!(DEFAULT_CONFIG, "default-config.json");
embedded!(DEFAULT_CATEGORIES, "default-categories.json");
embedded!(TABLES, "tables.json");
embedded!(CONFIG_ITEM_PATHS, "config-items.json");
embedded!(CONSTANTS, "constants.json");
embedded!(MIME, "mime-types.json");
embedded!(COMPRESSIBLE, "compressible-types.json");

fn constant_list(name: &str) -> Vec<&'static str> {
    CONSTANTS[name].as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}

pub static VERSION: LazyLock<&'static str> = LazyLock::new(|| CONSTANTS["version"].as_str().expect("a version"));
pub static AVAILABLE_PERMISSIONS: LazyLock<Vec<&'static str>> =
    LazyLock::new(|| constant_list("available_permissions"));
pub static INTERFACE_LANGUAGES: LazyLock<Vec<&'static str>> = LazyLock::new(|| constant_list("interface_languages"));
pub static SENSITIVE_CONFIG_PATHS: LazyLock<Vec<&'static str>> =
    LazyLock::new(|| constant_list("sensitive_config_paths"));
pub static AUTHENTICATED_ONLY_CONFIG_PATHS: LazyLock<Vec<&'static str>> =
    LazyLock::new(|| constant_list("authenticated_only_config_paths"));

/// The options of yt-dlp that a download may set.
pub static ALLOWED_DOWNLOAD_ARGS: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| constant_list("allowed_download_args").into_iter().collect());
/// The options of yt-dlp that take a value.
pub static ARGS_WITH_VALUES: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| constant_list("args_with_values").into_iter().collect());

/// Config item keys and the paths they are stored at, in the order the config lists them.
pub static CONFIG_ITEMS: LazyLock<Vec<(&'static str, &'static str)>> = LazyLock::new(|| {
    CONFIG_ITEM_PATHS
        .as_object()
        .expect("config items are an object")
        .iter()
        .filter_map(|(key, path)| Some((key.as_str(), path.as_str()?)))
        .collect()
});

static CONFIG_PATHS_BY_KEY: LazyLock<HashMap<&'static str, &'static str>> =
    LazyLock::new(|| CONFIG_ITEMS.iter().copied().collect());

pub fn config_path(key: &str) -> Option<&'static str> {
    CONFIG_PATHS_BY_KEY.get(key).copied()
}

static COMPRESSIBLE_TYPES: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| COMPRESSIBLE.as_array().into_iter().flatten().filter_map(Value::as_str).collect());

pub fn is_compressible(content_type: &str) -> bool {
    let essence = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    COMPRESSIBLE_TYPES.contains(essence.as_str())
        || essence.starts_with("text/")
        || ["+json", "+text", "+xml"].iter().any(|suffix| essence.ends_with(suffix))
}

fn mime_entry(path: &str, index: usize) -> Option<&'static str> {
    let extension = path.rsplit(['/', '\\']).next()?.rsplit_once('.')?.1.to_ascii_lowercase();
    MIME.get(&extension)?.get(index)?.as_str()
}

/// The type a file name stands for, as `mime.lookup` gives it.
pub fn mime_lookup(path: &str) -> Option<&'static str> {
    mime_entry(path, 0)
}

/// The same, with a charset where the type has one, as `mime.contentType` gives it.
pub fn mime_content_type(path: &str) -> Option<&'static str> {
    mime_entry(path, 1)
}
