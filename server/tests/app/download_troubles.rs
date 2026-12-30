//! Downloads that yt-dlp makes something odd of.

use crate::download_queue::stored;
use crate::downloads::Server;
use crate::harness::{App, Folder, list, text};
use crate::site::{self, playlist, watch};
use serde_json::{Value, json};

#[test]
fn each_way_in_which_nothing_comes_of_a_download_is_told_apart() {
    let server = Server::start(&[]);
    let removing = json!({"additionalArgs": "--sponsorblock-remove,,sponsor"});
    let clip = json!({"cropFileSettings": {"cropFileStart": 0, "cropFileEnd": 0.4}});
    for (video, options, kind, said) in [
        (json!({"found": {"_filename": null}}), json!({}), "no_downloadable_items", "No downloadable items were found"),
        (json!({"silent": true}), json!({}), "no_output", "No output received for video download"),
        (json!({"fetched": {"_filename": null}}), json!({}), "no_metadata", "failed to result in metadata object"),
        (json!({"lost": true}), json!({"type": "audio"}), "no_metadata", "failed to result in metadata object"),
        (json!({"lost": true}), removing, "no_metadata", "failed to result in metadata object"),
        (json!({"sidecar": "{"}), clip, "unknown_error", "Unexpected error while downloading file: Could not read"),
    ] {
        server.videos(json!({"one": video}));
        let failed = server.ended(&server.queue(&watch("one"), options));
        assert_eq!(failed["error_type"], kind, "{failed}");
        assert!(text(&failed["error"]).contains(said), "{failed}");
        assert_eq!(server.0.database()["files"], json!([]));
    }
    for said in [
        "Skipping output item without _filename",
        "Failed to apply ID3 tag to audio file",
        "Could not find associated JSON file for audio file",
        "back in sync after cutting it",
        "as a clip in its info JSON",
        "Failed to register downloaded file",
        "Could not add downloaded file",
    ] {
        server.0.logged(said);
    }
}

#[test]
fn what_is_only_a_little_wrong_is_put_right() {
    let server = Server::start(&[("ytdl_generate_nfo_files", "true")]);
    // Merging formats can leave the extension of one of them on.
    server.videos(json!({"one": {"ending": ".webm"}}));
    let download = server.fetch(&watch("one"), json!({}));
    let path = server.0.root.at("video/Video one.mp4");
    assert_eq!(server.file(&download["file_uids"][0])["path"], path.to_str().unwrap());
    assert!(path.exists() && !server.0.root.has("video/Video one.mp4.webm"));
    // One without a file of its own is in the library all the same.
    std::fs::create_dir(server.0.root.at("video/Video two.nfo")).unwrap();
    server.fetch(&watch("two"), json!({}));
    server.0.logged("Could not write the NFO file");
    // Nothing was cut from this one.
    server.fetch(&watch("three"), json!({"additionalArgs": "--sponsorblock-remove,,sponsor"}));
    assert!(!server.0.output().contains("back in sync"));
}

#[test]
fn a_playlist_can_have_a_video_twice_and_some_that_are_known() {
    let server = Server::start(&[("ytdl_warn_on_duplicate", "true"), ("ytdl_allow_playlist_categorization", "false")]);
    server.site(json!({}), json!({"twice": ["a", "a"], "more": ["a", "b", "c"]}));
    let twice =
        server.fetch("https://example.com/watch?v=a&list=twice", json!({"additionalArgs": "--max-downloads,,9"}));
    assert_eq!(list(&twice["file_uids"]).len(), 1);
    let lookup = &site::calls(&server.0.root)[0];
    assert!(lookup.contains(&"--ignore-errors".into()), "{lookup:?}");

    let more = server.fetch(&playlist("more"), json!({"additionalArgs": "--max-downloads,,9"}));
    assert_eq!(more["duplicate_skip_count"], 1);
    let titles: Vec<_> = list(&more["file_uids"]).iter().map(|uid| text(&server.file(uid)["title"])).collect();
    assert_eq!(titles, ["Video a", "Video b", "Video c"]);
    let calls = site::calls(&server.0.root);
    let fetched = calls.last().unwrap().join(" ");
    assert!(fetched.contains("--playlist-items 2-3") && !fetched.contains("--max-downloads"), "{fetched}");
}

#[test]
fn what_is_known_of_a_video_is_not_asked_for() {
    let prepare = |root: &Folder| {
        site::install(root);
        site::set(root, json!({}), json!({"pair": ["a", "b"]}));
        let known = json!({"id": "one", "title": "Video one", "extractor": "generic", "webpage_url": watch("one"),
            "_filename": root.at("video/Video one.mp4"), "duration": 1});
        let queue = [
            stored("one", json!({"prefetched_info": [known]})),
            // It was one video when it was skipped.
            stored("pair", json!({"url": playlist("pair"), "options": {"duplicateAction": "copy"}})),
        ];
        root.write_json("appdata/local_db.json", &json!({"download_queue": queue}));
    };
    let server = Server(App::prepared(&[], prepare));
    let one = server.ended("one");
    assert_eq!((&one["error"], &one["title"]), (&Value::Null, &json!("Video one")));
    let of = |calls: Vec<Vec<String>>| calls.iter().filter(|call| call.contains(&watch("one"))).count();
    assert_eq!(of(site::calls(&server.0.root)), 1);
    assert_eq!(server.ended("pair")["error_type"], "duplicate_retry_failed");
}

#[test]
fn the_formats_of_a_video_can_be_asked_for() {
    let server = Server::start(&[]);
    let videos = json!({"gone": {"lookup_error": "This video has been removed"}, "one": {"info": {"formats": [1, 2]}}});
    server.site(videos, json!({"pair": ["a", "b"]}));
    let formats = |url: &str| server.post("getFileFormats", json!({"url": url}));
    let found = formats(&watch("one"));
    assert_eq!((&found["result"]["title"], &found["result"]["formats"]), (&json!("Video one"), &json!([1, 2])));
    assert_eq!(formats(&playlist("pair"))["result"], Value::Null);
    assert_eq!(formats(&watch("gone")), json!({"result": null, "success": null}));
    server.0.logged("This video has been removed");
    server.0.post("/api/getFileFormats").json(json!({})).expect(500);
    server.0.logged("The request has no url");
}

#[test]
fn what_may_not_be_asked_for_is_refused() {
    let server = Server::start(&[("ytdl_multi_user_mode", "true")]);
    let [admin, bob] = ["admin", "bob"].map(|name| server.0.join(name));
    let ask = |route: &str, token: &str, options: Value| {
        let mut request = json!({"url": watch("one"), "type": "video"});
        crate::harness::merge(&mut request, options);
        server.0.post(&format!("/api/{route}")).jwt(token).json(request)
    };
    let refused = ask("downloadFile", &bob, json!({"additionalArgs": "-f,,best"})).expect(403).json();
    assert_eq!(refused["error"], "Missing the 'advanced_download' permission");
    for route in ["downloadFile", "generateArgs"] {
        let refused = ask(route, &admin, json!({"additionalArgs": "--exec,,rm"})).expect(400).json();
        assert_eq!(refused["error"], "These arguments are not allowed: --exec");
    }
    let playlist = "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M";
    let refused = ask("downloadFile", &admin, json!({"url": playlist})).expect(400).json();
    assert!(text(&refused["error"]).contains("/api/syncSpotifyPlaylist"), "{refused}");
    // Everyone has a folder of their own.
    for kind in ["video", "audio"] {
        let made = ask("generateArgs", &admin, json!({"type": kind})).ok()["args"].take();
        let folder = format!("{}/", server.0.root.at(&format!("users/admin/{kind}")).display());
        assert!(list(&made).iter().any(|argument| text(argument).starts_with(&folder)), "{made}");
    }
}

#[test]
fn yt_dlp_is_run_the_way_the_settings_say() {
    let env = [
        ("ytdl_enable_curl_cffi", "true"),
        ("ytdl_use_ytdlp_impersonation", "true"),
        ("ytdl_ytdlp_impersonation_python_path", "/opt/impersonation"),
        ("PYTHONPATH", "/opt/others"),
        ("ytdl_js_runtimes", " node "),
        ("ytdl_include_thumbnail", "false"),
        ("ytdl_custom_args", "--no-mtime"),
        ("ytdl_logger_level", "debug"),
    ];
    let start = |env: &[(&str, &str)]| {
        let program = "#!/bin/sh\necho \"$PYTHONPATH\" > appdata/python\nexec appdata/bin/real \"$@\"\n";
        Server(with_program(env, json!({}), program))
    };
    let mut alone = env;
    alone[3].1 = "";
    let server = start(&alone);
    server.fetch(&watch("one"), json!({}));
    assert_eq!(server.0.root.read("appdata/python"), "/opt/impersonation\n");
    let server = start(&env);
    server.fetch(&watch("one"), json!({}));
    assert_eq!(server.0.root.read("appdata/python"), "/opt/impersonation:/opt/others\n");
    let last = site::calls(&server.0.root).pop().unwrap();
    assert_eq!(last[..2], ["--js-runtimes", "node"]);
    for (argument, is_given) in
        [("--impersonate=", true), ("--no-mtime", true), ("-o", true), ("--write-thumbnail", false)]
    {
        assert_eq!(last.iter().any(|given| given == argument), is_given, "{argument}: {last:?}");
    }

    let mode = std::os::unix::fs::PermissionsExt::from_mode(0o600);
    std::fs::set_permissions(server.0.root.at("appdata/bin/yt-dlp"), mode).unwrap();
    let failed = server.ended(&server.queue(&watch("two"), json!({})));
    assert!(text(&failed["error"]).contains("yt-dlp could not be started"), "{failed}");
}

#[test]
fn a_clip_can_go_to_the_end_and_needs_ffmpeg() {
    let options = json!({"cropFileSettings": {"cropFileStart": 0.4}});
    let length = |env: &[(&str, &str)]| {
        let server = Server::start(env);
        let download = server.fetch(&watch("one"), options.clone());
        let duration = server.file(&download["file_uids"][0])["duration"].as_f64().unwrap();
        (duration, server)
    };
    let ((whole, server), (cut, _)) = (length(&[("FFMPEG_PATH", "/nowhere/ffmpeg")]), length(&[]));
    server.0.logged("No such file or directory");
    assert!(cut < whole, "{cut} {whole}");

    // Nor does it matter that nobody knows how long the video is.
    let server = Server::start(&[]);
    server.videos(json!({"one": {"info": {"duration": null}}}));
    let download = server.fetch(&watch("one"), options);
    assert!(server.file(&download["file_uids"][0])["duration"].as_f64().unwrap() < whole);
}

/// A server whose yt-dlp is this script, which has the usual one beside it as `real`.
fn with_program(env: &[(&str, &str)], videos: Value, program: &str) -> App {
    App::prepared(env, |root| {
        site::install(root);
        site::set(root, videos, json!({}));
        std::fs::rename(root.at("appdata/bin/yt-dlp"), root.at("appdata/bin/real")).unwrap();
        root.write_program("appdata/bin/yt-dlp", program);
    })
}

#[test]
fn a_clip_that_cannot_take_the_place_of_its_video_is_told_of() {
    let tools = Folder::new();
    // What it makes is fine, but there is a folder where it is to go by then.
    let program = tools.write_program(
        "ffmpeg",
        "#!/bin/sh\nfor last; do :; done\ncase \"$last\" in *.cropped.*) ;; *) exec ffmpeg \"$@\";; esac\n\
         video=${last%.cropped.*}\ncp \"$video\" \"$last\" && rm \"$video\" && mkdir \"$video\"\n",
    );
    let server = Server::start(&[("FFMPEG_PATH", program.to_str().unwrap())]);
    server.ended(&server.queue(&watch("one"), json!({"cropFileSettings": {"cropFileEnd": 0.4}})));
    server.0.logged("Could not replace '");
    assert_eq!(server.0.root.list("video").iter().filter(|name| name.contains(".cropped.")).count(), 0);
}

#[test]
fn nothing_starts_any_more_while_the_server_stops() {
    let held = json!({"held": true});
    // One of them takes its time to end.
    let program = "#!/bin/sh\ncase \"$*\" in *slow*) trap 'sleep 0.5; exit 1' TERM; appdata/bin/real \"$@\"; exit;; esac\n\
                   exec appdata/bin/real \"$@\"\n";
    let app = with_program(&[("ytdl_max_concurrent_downloads", "2")], json!({"slow": held, "quick": held}), program);
    let server = Server(app);
    let uids = ["slow", "quick", "next"].map(|id| server.queue(&watch(id), json!({})));
    for uid in &uids[..2] {
        server.until(uid, "under way", |download| download["percent_complete"].is_string());
    }
    let (status, root) = server.0.stop();
    assert!(status.success());
    let next = site::calls(&root).iter().any(|call| call.contains(&watch("next")));
    let queue = root.read_json("appdata/local_db.json")["download_queue"].take();
    assert!(!next && list(&queue).iter().all(|download| download["finished"] == false), "{queue}");
}
