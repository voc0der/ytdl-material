//! What this app keeps about a file in the metadata beside it, under `ytdl_material`:
//! comments and transcripts.

use super::{Kind, paths, sidecar};
use crate::config::Config;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::jsonfile;
use serde_json::{Map, Value, json};
use std::path::Path;
use std::sync::{Mutex, PoisonError};
use std::{fs, io};

/// Held while metadata is read, changed and written, so that no change undoes another.
static CHANGING: Mutex<()> = Mutex::new(());

fn is_link(path: &str) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_symlink())
}

/// Where a file's metadata is, or would be. One that leads elsewhere is refused, rather than
/// passed over for a second copy beside it.
fn place(config: &Config, file: &Value) -> Result<String> {
    let (path, owner) = (file.text("path").unwrap_or(""), file.text("user_uid"));
    let names = sidecar::info_paths(path, Kind::of(file.is_truthy("isAudio")));
    let found = names.iter().find(|name| Path::new(name).exists() || is_link(name));
    let place = found.unwrap_or(&names[0]).clone();
    let is_safe = paths::is_servable(config, path, owner)
        && paths::is_inside(config, &place, owner)
        && !paths::keep_siblings(path, [place.clone()]).is_empty()
        && !is_link(&place);
    if is_safe {
        return Ok(place);
    }
    Err(Error::new("Media or metadata is outside its managed folder or uses a sidecar symlink."))
}

fn read_at(place: &str, file: &Value) -> Result<Map<String, Value>> {
    let unreadable = || Error::new("Could not read the metadata sidecar; it was left unchanged.");
    let metadata = match fs::read_to_string(place) {
        Ok(text) => js::parse(&text).map_err(|_| unreadable())?,
        // Enough to import the file by, for a download that kept no metadata.
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let id = if file.is_truthy("id") { file.value("id") } else { file.value("uid") };
            let names = [("title", "title"), ("webpage_url", "url"), ("duration", "duration")];
            let mut metadata = Map::from_iter([("id".to_string(), id)]);
            metadata
                .extend(names.iter().filter_map(|(name, field)| Some((name.to_string(), file.field(field)?.clone()))));
            metadata.into()
        }
        Err(_) => return Err(unreadable()),
    };
    match metadata {
        Value::Object(metadata) if metadata.get("ytdl_material").is_none_or(Value::is_object) => Ok(metadata),
        _ => Err(Error::new("The metadata sidecar has an invalid structure; it was left unchanged.")),
    }
}

/// What the app keeps about a file under a name, or None. That it could not be added to either is
/// an error.
pub fn kept(config: &Config, file: &Value, name: &str) -> Result<Option<Value>> {
    let read = || read_at(&place(config, file)?, file);
    let metadata = tokio::task::block_in_place(read)?;
    Ok(metadata.get("ytdl_material").and_then(|own| own.field(name)).cloned())
}

/// Keeps something about a file under a name, or takes it out. Says whether that changed anything.
pub fn keep(config: &Config, file: &Value, name: &str, value: Option<Value>) -> Result<bool> {
    tokio::task::block_in_place(|| {
        let _one = CHANGING.lock().unwrap_or_else(PoisonError::into_inner);
        let place = place(config, file)?;
        let mut metadata = read_at(&place, file)?;
        match value {
            Some(value) => {
                metadata.entry("ytdl_material").or_insert_with(|| json!({}))[name] = value;
            }
            None => {
                let own = metadata.get_mut("ytdl_material").and_then(Value::as_object_mut);
                let Some(own) = own.filter(|own| own.get(name).is_some_and(js::truthy)) else { return Ok(false) };
                own.shift_remove(name);
                if own.is_empty() {
                    metadata.shift_remove("ytdl_material");
                }
            }
        }
        jsonfile::write_file(Path::new(&place), js::stringify_pretty(&metadata.into()))?;
        Ok(true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use std::os::unix::fs::{PermissionsExt, symlink};

    fn library(dir: &TempDir) -> (Config, Value, String) {
        let folder = dir.path().join("video").to_string_lossy().into_owned();
        fs::create_dir_all(&folder).unwrap();
        fs::write(dir.path().join("config.json"), "{}").unwrap();
        let config = Config::at(dir.path().join("config.json"));
        config.set_all(vec![("ytdl_video_folder_path".into(), folder.clone().into())]);
        fs::write(format!("{folder}/a.mp4"), "video").unwrap();
        let file = json!({"uid": "u", "id": "a", "title": "A", "path": format!("{folder}/a.mp4"), "isAudio": false});
        (config, file, format!("{folder}/a.info.json"))
    }

    #[test]
    fn keeps_what_else_is_in_the_metadata() {
        let dir = TempDir::new();
        let (config, file, info) = library(&dir);
        fs::write(&info, r#"{"id":"x","ytdl_material":{"clip":{"start":1}}}"#).unwrap();
        fs::set_permissions(&info, fs::Permissions::from_mode(0o640)).unwrap();
        assert!(!keep(&config, &file, "comments", None).unwrap());
        assert!(keep(&config, &file, "comments", Some(json!([1]))).unwrap());
        assert_eq!(kept(&config, &file, "comments").unwrap(), Some(json!([1])));
        assert!(keep(&config, &file, "comments", None).unwrap());
        let left: Value = serde_json::from_str(&fs::read_to_string(&info).unwrap()).unwrap();
        assert_eq!(left, json!({"id": "x", "ytdl_material": {"clip": {"start": 1}}}));
        assert_eq!(fs::metadata(&info).unwrap().permissions().mode() & 0o777, 0o640);
    }

    #[test]
    fn starts_metadata_for_a_file_without_any() {
        let dir = TempDir::new();
        let (config, file, info) = library(&dir);
        assert_eq!(kept(&config, &file, "comments").unwrap(), None);
        keep(&config, &file, "comments", Some(json!([]))).unwrap();
        let written: Value = serde_json::from_str(&fs::read_to_string(&info).unwrap()).unwrap();
        assert_eq!(written, json!({"id": "a", "title": "A", "ytdl_material": {"comments": []}}));
    }

    #[test]
    fn leaves_metadata_alone_that_it_cannot_make_sense_of() {
        let dir = TempDir::new();
        let (config, file, info) = library(&dir);
        for text in ["{", "[]", r#"{"ytdl_material":[]}"#] {
            fs::write(&info, text).unwrap();
            assert!(keep(&config, &file, "comments", Some(json!([1]))).is_err(), "{text}");
            assert_eq!(fs::read_to_string(&info).unwrap(), text);
        }
        fs::remove_file(&info).unwrap();
        symlink(dir.path().join("config.json"), &info).unwrap();
        assert!(keep(&config, &file, "comments", Some(json!([1]))).is_err());
        assert!(!fs::read_to_string(dir.path().join("config.json")).unwrap().contains("comments"));
    }

    #[test]
    fn metadata_that_cannot_be_read_is_left_as_it_is() {
        let dir = TempDir::new();
        let (config, file, info) = library(&dir);
        fs::create_dir(&info).unwrap();
        let error = keep(&config, &file, "comments", Some(json!([1]))).unwrap_err();
        assert_eq!(error.message, "Could not read the metadata sidecar; it was left unchanged.");
        assert!(fs::metadata(&info).unwrap().is_dir());
    }
}
