//! JSON documents kept in one file: db.json, users.json and the local database.

use crate::error::{Error, Result};
use crate::js;
use serde_json::{Map, Value};
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Replaces a file in one step, so a crash or a full disk part way through leaves the old one
/// whole. A file that cannot be replaced, such as one bind-mounted into a container by itself,
/// is written in place instead.
pub fn write_file(path: &Path, contents: impl AsRef<[u8]>) -> io::Result<()> {
    let contents = contents.as_ref();
    // The file itself when the path is a link to it, or the link would be what is replaced.
    let target = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mode = fs::metadata(&target).map(|metadata| metadata.permissions().mode() & 0o7777);
    let mut temporary = target.clone().into_os_string();
    temporary.push(format!(".{}.tmp", std::process::id()));
    let temporary = PathBuf::from(temporary);

    let replaced = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(mode.as_ref().map_or(0o666, |mode| *mode))
            .open(&temporary)?;
        file.write_all(contents)?;
        file.sync_all()?;
        if let Ok(mode) = mode {
            fs::set_permissions(&temporary, fs::Permissions::from_mode(mode))?;
        }
        fs::rename(&temporary, &target)
    })();
    if replaced.is_err() {
        let _ = fs::remove_file(&temporary);
        return fs::write(&target, contents);
    }
    Ok(())
}

pub struct JsonFile {
    path: PathBuf,
    data: Mutex<Value>,
}

impl JsonFile {
    /// Reads the document, or starts an empty one when there is no file yet.
    ///
    /// A file that is there but does not hold a JSON object stops the start. Going on with an
    /// empty document would replace whatever could still be recovered from it.
    pub fn open(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        if let Some(folder) = path.parent() {
            fs::create_dir_all(folder)?;
        }
        let data = Self::read(&path)?;
        Ok(Self { path, data: Mutex::new(data) })
    }

    fn read(path: &Path) -> Result<Value> {
        let text = match fs::read_to_string(path) {
            Ok(text) => text,
            Err(error) if error.kind() == io::ErrorKind::NotFound => String::new(),
            Err(error) => return Err(Error::from(error).context(format!("{} cannot be read", path.display()))),
        };
        if text.trim().is_empty() {
            return Ok(Value::Object(Map::new()));
        }
        let advice = "Restore it from a backup or fix it, or move it away to start without it";
        match js::parse(&text) {
            Ok(value) if value.is_object() => Ok(value),
            Ok(_) => Err(Error::new(format!("{} does not hold a JSON object. {advice}.", path.display()))),
            Err(error) => Err(Error::new(format!("{} is not valid JSON ({error}). {advice}.", path.display()))),
        }
    }

    pub fn view<T>(&self, look: impl FnOnce(&Value) -> T) -> T {
        look(&self.data.lock().expect("no change to a document panics"))
    }

    pub fn get(&self, key: &str) -> Value {
        self.view(|data| data.get(key).cloned().unwrap_or(Value::Null))
    }

    /// Changes the document and writes it before returning. When it cannot be written, the
    /// change is undone, so what is in memory never gets ahead of what is on disk.
    pub fn change<T>(&self, edit: impl FnOnce(&mut Map<String, Value>) -> T) -> Result<T> {
        // Writing blocks, so the runtime is told, which lets other requests carry on.
        let work = || {
            let mut data = self.data.lock().expect("no change to a document panics");
            let result = edit(data.as_object_mut().expect("only objects are opened"));
            let text = js::stringify_pretty(&data) + "\n";
            if let Err(error) = write_file(&self.path, &text) {
                *data = Self::read(&self.path)?;
                return Err(Error::from(error).context(format!("{} could not be written", self.path.display())));
            }
            Ok(result)
        };
        match tokio::runtime::Handle::try_current().map(|runtime| runtime.runtime_flavor()) {
            Ok(tokio::runtime::RuntimeFlavor::MultiThread) => tokio::task::block_in_place(work),
            _ => work(),
        }
    }

    /// Changes the document without writing it, for what is not worth a write of its own. The
    /// next change that is written takes it along.
    pub fn change_in_memory<T>(&self, edit: impl FnOnce(&mut Map<String, Value>) -> T) -> T {
        let mut data = self.data.lock().expect("no change to a document panics");
        edit(data.as_object_mut().expect("only objects are opened"))
    }

    pub fn set(&self, key: &str, value: Value) -> Result<()> {
        self.change(|data| {
            data.insert(key.to_string(), value);
        })
    }

    /// Adds the keys the document lacks.
    pub fn set_defaults(&self, defaults: Value) -> Result<()> {
        self.change(|data| {
            for (key, value) in defaults.as_object().into_iter().flatten() {
                if !data.contains_key(key) {
                    data.insert(key.clone(), value.clone());
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use serde_json::json;

    #[test]
    fn keeps_the_mode_and_the_link_of_the_file_it_replaces() {
        let dir = TempDir::new();
        let real = dir.path().join("real.json");
        let link = dir.path().join("link.json");
        fs::write(&real, "old").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o600)).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_file(&link, "new").unwrap();
        assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(fs::read_to_string(&real).unwrap(), "new");
        assert_eq!(fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn refuses_a_damaged_file_and_leaves_it_alone() {
        let dir = TempDir::new();
        let path = dir.path().join("db.json");
        for damaged in ["{\"files\": [", "[]", "null"] {
            fs::write(&path, damaged).unwrap();
            assert!(JsonFile::open(&path).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), damaged);
        }
        fs::write(&path, "").unwrap();
        JsonFile::open(&path).unwrap().set("a", json!(1)).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "{\n  \"a\": 1\n}\n");
    }

    #[test]
    fn writes_in_place_what_cannot_be_replaced() {
        let dir = TempDir::new();
        let path = dir.path().join("a.json");
        // Where the new file would be made is taken by a folder.
        fs::create_dir(dir.path().join(format!("a.json.{}.tmp", std::process::id()))).unwrap();
        write_file(&path, "new").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
    }

    #[test]
    fn a_change_that_cannot_be_written_is_undone() {
        let dir = TempDir::new();
        let path = dir.path().join("db/db.json");
        let file = JsonFile::open(&path).unwrap();
        file.set("a", json!(1)).unwrap();
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
        assert!(file.set("a", json!(2)).unwrap_err().message.contains("could not be written"));
        assert_eq!(file.get("a"), Value::Null);
        // A folder is there but is no document.
        assert!(JsonFile::open(dir.path()).err().unwrap().message.contains("cannot be read"));
        assert!(JsonFile::open("").is_ok());
    }
}
