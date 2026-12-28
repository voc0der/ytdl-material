//! What stands between a request and a file. Media paths come out of records, which can be edited.

use super::{check, examples, made_of};
use crate::config::Config;
use crate::http::files::{Part, parse_range};
use crate::library::folders;
use crate::media::paths;
use crate::testing::TempDir;
use proptest::collection::vec;
use proptest::option;
use proptest::prelude::*;
use proptest::sample::select;
use proptest::test_runner::TestCaseResult;
use serde_json::json;
use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};

/// Media folders with files, and links from inside them to another one, out of them and to nothing.
struct Media {
    dir: TempDir,
    /// The settings of one user, and of several.
    configs: [Config; 2],
}

impl Media {
    fn new() -> Self {
        let dir = TempDir::new();
        let base = dir.path();
        // The one in media/video/outside has the name of the file outside: a path that reads as
        // one and opens the other counts as what it opens.
        for file in [
            "media/video/clip.mp4",
            "media/video/..clip.mp4",
            "media/video/sub/inner.mp4",
            "media/video/outside/secret.mp4",
            "media/audio/song.mp3",
            "media/users/alice/video/a.mp4",
            "media/users/bob/video/b.mp4",
            "media/subscriptions/channels/x/s.mp4",
            "media/video2/clip.mp4",
            "outside/secret.mp4",
        ] {
            fs::create_dir_all(base.join(file).parent().unwrap()).unwrap();
            fs::write(base.join(file), "x").unwrap();
        }
        for (to, name) in [
            ("../audio/song.mp3", "to-audio"),
            ("../../outside/secret.mp4", "to-outside"),
            ("../../outside", "dir-out"),
            ("../../outside/missing.mp4", "dangling"),
        ] {
            symlink(to, base.join("media/video").join(name)).unwrap();
        }
        let configs = [false, true].map(|several| {
            let config = Config::at(base.join(format!("{several}.json")));
            config.initialize().unwrap();
            let folder = |name: &str| json!(base.join("media").join(name));
            config.set_all(vec![
                ("ytdl_video_folder_path".into(), folder("video")),
                ("ytdl_audio_folder_path".into(), folder("audio")),
                ("ytdl_users_base_path".into(), folder("users")),
                ("ytdl_subscriptions_base_path".into(), folder("subscriptions")),
                ("ytdl_multi_user_mode".into(), several.into()),
            ]);
            config
        });
        Self { dir, configs }
    }

    fn at(&self, path: &str) -> String {
        format!("{}/{path}", self.dir.path().display())
    }

    /// Where the media of a user may be: anywhere, or with several users what they share and the
    /// user's own folder.
    fn roots(&self, owner: Option<&str>, several: bool) -> Vec<PathBuf> {
        let media = self.dir.path().join("media");
        let shared = ["video", "audio", "subscriptions"].map(|name| media.join(name));
        let own = match owner.filter(|owner| several && !owner.is_empty()) {
            None => Some(media.join("users")),
            Some("alice" | "../users/alice") => Some(media.join("users/alice")),
            Some(owner) => ["bob", "carol"].contains(&owner).then(|| media.join("users").join(owner)),
        };
        shared.into_iter().chain(own).collect()
    }
}

type Asked = (String, Option<&'static str>, bool);

/// A path below the folder, the user who asks, and whether there are several.
fn asked() -> impl Strategy<Value = Asked> {
    const PARTS: [&str; 28] = [
        "media",
        "video",
        "audio",
        "users",
        "subscriptions",
        "alice",
        "bob",
        "channels",
        "x",
        "sub",
        "clip.mp4",
        "..clip.mp4",
        "inner.mp4",
        "song.mp3",
        "a.mp4",
        "b.mp4",
        "s.mp4",
        "video2",
        "outside",
        "secret.mp4",
        "to-audio",
        "to-outside",
        "dir-out",
        "dangling",
        "missing",
        "..",
        ".",
        "",
    ];
    const OWNERS: [&str; 7] = ["alice", "bob", "carol", "..", "alice/..", "../users/alice", ""];
    // Mostly paths that lead somewhere, which parts at random seldom do.
    const STARTS: [&str; 5] = ["", "media/", "media/video/", "media/users/", "media/video/dir-out/"];
    let path = (select(&STARTS[..]), vec(select(&PARTS[..]), 1..=5))
        .prop_map(|(start, parts)| start.to_string() + &parts.join("/"));
    (path, option::of(select(&OWNERS[..])), any::<bool>())
}

#[test]
fn a_path_is_inside_the_media_folders_exactly_when_the_file_it_opens_is() {
    let media = Media::new();
    let property = |(path, owner, several): Asked| -> TestCaseResult {
        let path = media.at(&path);
        // One that opens nothing has nothing to compare.
        let Ok(opened) = fs::canonicalize(&path) else { return Ok(()) };
        let expected = media.roots(owner, several).iter().any(|root| opened.starts_with(root));
        let config = &media.configs[several as usize];
        prop_assert_eq!(paths::is_inside(config, &path, owner), expected, "{} opens {:?}", path, opened);
        prop_assert_eq!(paths::is_servable(config, &path, owner), expected && opened.is_file(), "{}", path);
        Ok(())
    };
    let found =
        ["media/video/..clip.mp4", "media/video/dir-out/../outside/secret.mp4", "media/media/../video/to-audio"];
    examples(found.map(|path| (path.to_string(), None, false)), property);
    check(asked(), property);
}

#[test]
fn a_subscription_has_one_folder_inside_that_of_its_kind() {
    const CHARACTERS: &str = "ab./\\ \t\n\r\0:*?\u{a0}\u{2028}\u{200b}";
    let dir = TempDir::new();
    let config = Config::at(dir.path().join("default.json"));
    config.initialize().unwrap();
    let base = Path::new("/srv/subscriptions");
    let name = prop_oneof![made_of(CHARACTERS, 8), "\\PC{0,8}", vec(any::<char>(), 0..8).prop_map(String::from_iter)];
    let replacement = select(&["", "_", ".", "..", "/", "\\", " ", "x", "\0"][..]);
    let settings = (any::<bool>(), made_of(CHARACTERS, 4), replacement);
    check(
        (name, settings, any::<bool>(), any::<bool>()),
        |(name, (replace, invalid, with), is_playlist, own_folder)| {
            config.set_all(vec![
                ("ytdl_subscriptions_base_path".into(), json!(base)),
                ("ytdl_replace_invalid_filename_chars".into(), replace.into()),
                ("ytdl_invalid_filename_chars".into(), invalid.into()),
                ("ytdl_invalid_filename_replacement".into(), with.into()),
            ]);
            let subscription =
                json!({"name": name, "id": "id", "isPlaylist": is_playlist, "use_subfolder": own_folder});
            let places = folders::places(&config, &subscription);
            let kind = base.join(if is_playlist { "playlists" } else { "channels" });
            if own_folder {
                prop_assert_eq!(Path::new(&places.downloads).parent(), Some(kind.as_path()), "{:?}", places.downloads);
                prop_assert_eq!(places.metadata, places.downloads);
            } else {
                prop_assert_eq!(Path::new(&places.downloads), kind.as_path());
                let metadata = kind.join(".metadata");
                prop_assert_eq!(
                    Path::new(&places.metadata).parent(),
                    Some(metadata.as_path()),
                    "{:?}",
                    places.metadata
                );
            }
            Ok(())
        },
    );
}

#[test]
fn a_range_that_is_answered_is_inside_the_file() {
    let size = prop_oneof![Just(0), 0..1000u64, 0..1u64 << 40, Just(u64::MAX)];
    let number = || prop_oneof![(0..2000u32).prop_map(|number| number.to_string()), "[0-9]{0,30}"];
    let unit = select(&["bytes=", "Bytes=", "bytes =", " bytes=", "items="][..]);
    let end = select(&["", " ", ",0-1", "-", "\t"][..]);
    let odd = (unit, number(), select(&["-", "--", ","][..]), number(), end);
    let header = prop_oneof![
        (number(), number()).prop_map(|(start, end)| format!("bytes={start}-{end}")),
        odd.prop_map(|(unit, start, dash, to, end)| format!("{unit}{start}{dash}{to}{end}")),
        made_of("bytes=-0123456789, \t;", 24),
        "\\PC{0,24}",
    ];
    check((header, size), |(header, size)| {
        if let Part::Range(start, length) = parse_range(Some(&header), size) {
            prop_assert!(length > 0 && start < size && length <= size - start, "{start}, {length} of {size}");
        }
        Ok(())
    });
}

#[test]
fn a_plain_range_is_answered_with_the_bytes_it_names() {
    let most = 1u64 << 40;
    check((0..most, 0..most, 0..most), |(size, one, other)| {
        let (start, end) = (one.min(other), one.max(other));
        if end < size {
            let range = parse_range(Some(&format!("bytes={start}-{end}")), size);
            prop_assert_eq!(range, Part::Range(start, end - start + 1));
        }
        if one > 0 && size > 0 {
            let length = one.min(size);
            let last = parse_range(Some(&format!("bytes=-{one}")), size);
            prop_assert_eq!(last, Part::Range(size - length, length));
        }
        Ok(())
    });
}
