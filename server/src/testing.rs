//! Helpers for unit tests.

use crate::http::Request;
use http::{HeaderMap, HeaderName, HeaderValue, Method};
use std::path::{Path, PathBuf};

/// A request for a path, from this machine.
pub fn request(path: &str, headers: &[(&'static str, &'static str)]) -> Request {
    let headers = headers.iter().map(|(name, value)| (HeaderName::from_static(name), HeaderValue::from_static(value)));
    Request {
        method: Method::GET,
        path: path.into(),
        raw_query: String::new(),
        query: Default::default(),
        headers: headers.collect::<HeaderMap>(),
        body: None,
        upload: None,
        secure: false,
        peer: [127, 0, 0, 1].into(),
        ip: "127.0.0.1".into(),
        params: Vec::new(),
        user: None,
        actor: None,
        permissions: None,
        shared: false,
        with_api_token: false,
        with_admin_key: false,
        signed_in_at: None,
        library_owner: None,
        playback: None,
    }
}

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
