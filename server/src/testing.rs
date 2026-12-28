//! Helpers for unit tests.

use std::path::{Path, PathBuf};

/// A folder of a test's own, removed when it ends.
pub struct TempDir(PathBuf);

impl TempDir {
    pub fn new() -> Self {
        Self::new_in(&std::env::temp_dir())
    }

    pub fn new_in(folder: &Path) -> Self {
        let path = folder.join(format!("ytdl-rust-{}", crate::js::uuid()));
        std::fs::create_dir_all(&path).unwrap();
        // Resolved, as paths are compared with what the system resolves them to.
        Self(path.canonicalize().unwrap())
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
