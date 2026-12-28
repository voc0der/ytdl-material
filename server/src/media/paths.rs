//! Which files may be read, sent and removed.
//!
//! A media path comes out of a record, and records can be edited, so whatever turns one into a
//! read has to check that it still leads into a media folder. Links are followed first, because
//! it is where a path leads that counts.

use crate::config::Config;
use crate::js;
use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

/// The system stops following links after about this many, so nothing opens through more.
const MOST_LINKS: usize = 40;

/// An absolute path without `.` and `..`, worked out on paper as `path.resolve` does.
pub fn resolve(path: impl AsRef<Path>) -> PathBuf {
    let path = path.as_ref();
    let mut resolved = PathBuf::from("/");
    let start = if path.is_absolute() { None } else { std::env::current_dir().ok() };
    let parts = start.iter().flat_map(|start| start.components()).chain(path.components());
    for part in parts {
        match part {
            Component::Normal(name) => resolved.push(name),
            Component::ParentDir => {
                resolved.pop();
            }
            _ => {}
        }
    }
    resolved
}

/// `path.join`, which leaves a relative path relative.
pub fn join(base: &str, parts: &[&str]) -> String {
    let whole = std::iter::once(base).chain(parts.iter().copied()).filter(|part| !part.is_empty());
    let whole = whole.collect::<Vec<_>>().join("/");
    let mut joined: Vec<&str> = Vec::new();
    for part in whole.split('/') {
        match part {
            "" | "." => {}
            ".." if joined.last().is_some_and(|last| *last != "..") => {
                joined.pop();
            }
            ".." if whole.starts_with('/') => {}
            part => joined.push(part),
        }
    }
    let root = if whole.starts_with('/') { "/" } else { "" };
    let end = if whole.ends_with('/') && !joined.is_empty() { "/" } else { "" };
    let joined = format!("{root}{}{end}", joined.join("/"));
    if joined.is_empty() { ".".into() } else { joined }
}

/// Where a path leads once every link in it is followed. What does not exist yet is taken as
/// written from the last folder that does, and a link to nothing is followed to where a write
/// through it would land.
pub fn real(path: impl AsRef<Path>) -> PathBuf {
    follow(path.as_ref(), 0)
}

fn follow(path: &Path, links: usize) -> PathBuf {
    let mut missing: Vec<&std::ffi::OsStr> = Vec::new();
    let with_missing = |mut found: PathBuf, missing: &[&std::ffi::OsStr]| {
        for name in missing.iter().rev() {
            found.push(name);
        }
        resolve(found)
    };
    // Left as written: after a link, `..` is the parent of where it leads, not of the link.
    let mut candidate = if path.as_os_str().is_empty() { Path::new(".") } else { path };
    loop {
        if let Ok(found) = fs::canonicalize(candidate) {
            return with_missing(found, &missing);
        }
        let folder = candidate.parent().filter(|parent| !parent.as_os_str().is_empty()).unwrap_or(Path::new("."));
        if links < MOST_LINKS
            && let (Ok(target), Ok(folder)) = (fs::read_link(candidate), fs::canonicalize(folder))
        {
            return follow(&with_missing(folder.join(target), &missing), links + 1);
        }
        let mut parts = candidate.components();
        let Some(last) = parts.next_back() else { return resolve(path) };
        missing.push(last.as_os_str());
        candidate = parts.as_path();
        if candidate.as_os_str().is_empty() {
            candidate = Path::new(".");
        }
    }
}

/// The folders media is kept in, or, for an account, those it may be in: its own and the ones
/// that belong to nobody. Files stay there when an account is given media from before it was
/// made, so an account's own folder would not be enough.
fn roots(config: &Config, owner: Option<&str>) -> Vec<PathBuf> {
    let configured = |key: &str| Some(config.text(key)).filter(|folder| !js::trim(folder).is_empty());
    let users = configured("ytdl_users_base_path");
    let mut roots: Vec<PathBuf> = [
        configured("ytdl_video_folder_path"),
        configured("ytdl_audio_folder_path"),
        users.clone(),
        configured("ytdl_subscriptions_base_path"),
    ]
    .into_iter()
    .flatten()
    .map(real)
    .collect();
    let owner = owner.filter(|owner| !owner.is_empty() && config.multi_user());
    if let (Some(owner), Some(users)) = (owner, users) {
        let every_user = real(&users);
        roots.retain(|root| *root != every_user);
        let own = resolve(Path::new(&users).join(owner));
        // A uid that leads out of the folder names nothing the account owns.
        if own != resolve(&users) && own.starts_with(resolve(&users)) {
            roots.push(real(own));
        }
    }
    roots
}

pub fn is_inside(config: &Config, path: &str, owner: Option<&str>) -> bool {
    if js::trim(path).is_empty() {
        return false;
    }
    let found = real(path);
    roots(config, owner).iter().any(|root| found.starts_with(root))
}

/// Whether a path is a file in a media folder, and not the folder.
pub fn is_servable(config: &Config, path: &str, owner: Option<&str>) -> bool {
    is_inside(config, path, owner) && fs::metadata(path).is_ok_and(|metadata| metadata.is_file())
}

/// Those of the paths that lead to a file in the folder the media itself is in.
pub fn keep_siblings(media: &str, candidates: impl IntoIterator<Item = String>) -> Vec<String> {
    if js::trim(media).is_empty() {
        return Vec::new();
    }
    let folder = resolve(media).parent().map(real);
    candidates.into_iter().filter(|candidate| real(candidate).parent().map(PathBuf::from) == folder).collect()
}

fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The extension with its dot, or nothing.
pub fn extension(path: &str) -> &str {
    let name = base_name(path);
    match name.rfind('.') {
        Some(at) if at > 0 && name != ".." => &name[at..],
        _ => "",
    }
}

/// The path without its extension, which leaves a dot in a folder's name alone.
pub fn without_extension(path: &str) -> &str {
    &path[..path.len() - extension(path).len()]
}

/// A path in the one form that paths are compared in.
pub fn comparable(path: &str) -> String {
    resolve(path).to_string_lossy().into_owned()
}

/// Drops the paths that name the same file as one before them.
pub fn unique(paths: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    paths.into_iter().filter(|path| !path.is_empty() && seen.insert(comparable(path))).collect()
}

/// Every file below a folder whose name ends in one of the extensions, given with their dots.
/// Folders behind links are left out.
pub fn find(folder: &str, extensions: &[&str]) -> Vec<String> {
    let mut found = Vec::new();
    let mut folders = vec![PathBuf::from(folder)];
    while let Some(folder) = folders.pop() {
        let Ok(entries) = fs::read_dir(&folder) else { continue };
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                folders.push(entry.path());
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if extensions.iter().any(|extension| name.ends_with(extension)) {
                found.push(entry.path().to_string_lossy().into_owned());
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use std::os::unix::fs::symlink;

    #[test]
    fn names_are_taken_apart() {
        for (path, expected) in [
            ("/a/b.mp4", ".mp4"),
            ("/a.b/c", ""),
            ("/a/.hidden", ""),
            ("/a/.hidden.jpg", ".jpg"),
            ("/a/b.", "."),
            ("/a/..", ""),
            ("a.b.c", ".c"),
        ] {
            assert_eq!(extension(path), expected, "{path}");
        }
        assert_eq!(without_extension("/media.v2/video/clip"), "/media.v2/video/clip");
        assert_eq!(join("users/", &["ann", "video"]), "users/ann/video");
        assert_eq!(join("/users/", &["../ann"]), "/ann");
        assert_eq!(join("./users", &["a", "..", "b/"]), "users/b/");
        assert_eq!(join("", &["..", "a"]), "../a");
    }

    #[test]
    fn follows_links_to_where_they_lead() {
        let dir = TempDir::new();
        let root = fs::canonicalize(dir.path()).unwrap();
        fs::create_dir_all(root.join("media/sub")).unwrap();
        fs::create_dir_all(root.join("outside/deep")).unwrap();
        fs::write(root.join("outside/secret"), "").unwrap();
        symlink(root.join("outside/secret"), root.join("media/link")).unwrap();
        symlink(root.join("outside/deep"), root.join("media/folder")).unwrap();
        symlink("../outside/new", root.join("media/dangling")).unwrap();
        symlink("loop", root.join("media/loop")).unwrap();
        for (path, leads_to) in [
            ("media/link", "outside/secret"),
            ("media/folder/new/file", "outside/deep/new/file"),
            ("media/folder/../secret", "outside/secret"),
            ("media/dangling", "outside/new"),
            ("media/sub/new", "media/sub/new"),
            ("media/missing/../../x", "x"),
        ] {
            assert_eq!(real(root.join(path)), root.join(leads_to), "{path}");
        }
        assert!(real(root.join("media/loop")).starts_with(&root));
        let siblings = keep_siblings(
            &root.join("media/a.mp4").to_string_lossy(),
            ["media/a.jpg", "media/link", "media/sub/x"].map(|path| root.join(path).to_string_lossy().into_owned()),
        );
        assert_eq!(siblings, [root.join("media/a.jpg").to_string_lossy()]);
    }

    #[test]
    fn an_account_reaches_its_own_folder_and_the_shared_ones() {
        let dir = TempDir::new();
        let root = dir.path();
        for folder in ["video", "audio", "users/ann", "users/bob", "subs"] {
            fs::create_dir_all(root.join(folder)).unwrap();
        }
        let file = root.join("config.json");
        let folder = |name: &str| root.join(name).to_string_lossy().into_owned();
        fs::write(&file, "{}").unwrap();
        let config = Config::at(&file);
        config.set_all(vec![
            ("ytdl_video_folder_path".into(), folder("video").into()),
            ("ytdl_audio_folder_path".into(), folder("audio").into()),
            ("ytdl_users_base_path".into(), folder("users").into()),
            ("ytdl_subscriptions_base_path".into(), folder("subs").into()),
            ("ytdl_multi_user_mode".into(), true.into()),
        ]);
        let may = |path: &str, owner| is_inside(&config, &folder(path), owner);
        assert!(may("users/ann/a.mp4", Some("ann")) && may("video/a.mp4", Some("ann")));
        assert!(!may("users/bob/a.mp4", Some("ann")) && may("users/bob/a.mp4", None));
        assert!(!may("users/bob/a.mp4", Some("..")) && !may("users/bob/a.mp4", Some("ann/../bob/..")));
        assert!(!may("users/ann/../../secret", Some("ann")) && !may("videos/a.mp4", None));
        assert!(!is_servable(&config, &folder("video"), None) && !is_inside(&config, " ", None));
    }

    #[test]
    fn a_folder_is_searched_with_all_that_is_in_it() {
        let dir = TempDir::new();
        let at = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
        fs::create_dir_all(at("a/b")).unwrap();
        for name in ["one.MP4", "a/two.mp4", "a/b/three.webm", "a/b/four.txt"] {
            fs::write(at(name), "x").unwrap();
        }
        symlink(at("a"), at("link")).unwrap();
        let mut found = find(&at(""), &[".mp4", ".webm"]);
        found.sort();
        assert_eq!(found.iter().map(|path| base_name(path)).collect::<Vec<_>>(), ["three.webm", "two.mp4", "one.MP4"]);
        assert!(find(&at("no"), &[".mp4"]).is_empty() && keep_siblings(" ", [at("one.MP4")]).is_empty());
        assert_eq!(keep_siblings(&at("one.MP4"), [at("one.jpg"), at("a/two.jpg")]), [at("one.jpg")]);
    }
}
