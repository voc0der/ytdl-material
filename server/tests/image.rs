//! The Docker image: what its start script does with the environment it is given, and what the
//! Dockerfile puts in it.

use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

const HERE: &str = env!("CARGO_MANIFEST_DIR");

/// What the script runs, other than Python. Each writes down how it was called.
const PROGRAMS: [(&str, &str); 9] = [
    (
        "id",
        r#"case "$1" in -u) printf "%s" "$TEST_UID" ;; -g) printf "%s" "$TEST_GID" ;; -G) printf "%s" "$TEST_GROUPS" ;; esac"#,
    ),
    // In a file of its own, as it is always called.
    ("find", r#"printf "%s\n" "$*" >> "$TEST_CALLS.find""#),
    (
        "dpkg-query",
        r#"for name do :; done; case " $TEST_PACKAGES " in *" $name "*) printf "install ok installed" ;; *) exit 1 ;; esac"#,
    ),
    ("ls", r#"case "$*" in *iHD_drv_video.so*) [ "$TEST_DRIVER" = intel ] ;; *) [ -n "$TEST_DRIVER" ] ;; esac"#),
    ("rm", "exit 0"),
    ("apt-get", r#"printf "apt-get %s\n" "$*" >> "$TEST_CALLS""#),
    ("gosu", r#"printf "gosu %s\n" "$*" >> "$TEST_CALLS""#),
    ("setpriv", r#"printf "setpriv %s\n" "$*" >> "$TEST_CALLS""#),
    ("server", r#"printf "server %s\n" "$*" >> "$TEST_CALLS""#),
];

/// Installs nothing, and says that curl_cffi is there once it was asked to. It reads the settings
/// with the real one.
const PYTHON: &str = r#"case "$1" in
  -m) printf "pip %s\n" "$*" >> "$TEST_CALLS"; : > "$TEST_INSTALLED"; exit 0 ;;
  -I) exec "$TEST_PYTHON" "$@" ;;
esac
cat > /dev/null
[ -f "$TEST_INSTALLED" ]"#;

struct Container {
    folder: PathBuf,
    env: Vec<(&'static str, String)>,
}

struct Started {
    ok: bool,
    /// How the programs were called that change something, in order.
    calls: String,
    find: String,
    output: String,
}

impl Container {
    /// One that starts as root, with the default settings.
    fn new() -> Self {
        let folder = std::env::temp_dir().join(format!("ytdl-image-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(folder.join("bin")).unwrap();
        fs::create_dir(folder.join("appdata")).unwrap();
        let container = Self { folder, env: vec![] };
        for (name, content) in PROGRAMS.into_iter().chain([("python3", PYTHON)]) {
            container.program(&format!("bin/{name}"), content, 0o755);
        }
        container.stored(json!({"YtdlMaterial": {"Downloader": {"transcoding": false}}})).user("0", "0", "")
    }

    fn program(&self, name: &str, content: &str, mode: u32) {
        let path = self.folder.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, format!("#!/bin/sh\n{content}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
    }

    fn stored(self, config: Value) -> Self {
        fs::write(self.folder.join("appdata/default.json"), config.to_string()).unwrap();
        self
    }

    fn transcoding(self, mode: &str) -> Self {
        self.stored(json!({"YtdlMaterial": {"Downloader": {"transcoding": mode}}}))
    }

    fn set(mut self, name: &'static str, value: &str) -> Self {
        self.env.push((name, value.into()));
        self
    }

    /// Who it starts as, and the groups it was given besides.
    fn user(self, uid: &str, gid: &str, groups: &str) -> Self {
        self.set("TEST_UID", uid).set("TEST_GID", gid).set("TEST_GROUPS", &format!("{gid} {groups}"))
    }

    /// What is installed already.
    fn with(self, packages: &str, driver: &str) -> Self {
        self.set("TEST_PACKAGES", packages).set("TEST_DRIVER", driver)
    }

    /// A script for it to run first, which writes down its name, its user and the event.
    fn hook(self, name: &str, mode: u32) -> Self {
        let content = format!(r#"printf "hook {name} %s %s\n" "$(id -u)" "$YTDL_EVENT" >> "$TEST_CALLS""#);
        self.program(&format!("hooks/init.d/{name}"), &content, mode);
        self
    }

    fn start(self) -> Started {
        let calls = self.folder.join("calls");
        let path = std::env::var_os("PATH").unwrap();
        let python = std::env::split_paths(&path).map(|folder| folder.join("python3")).find(|path| path.exists());
        let output = Command::new("bash")
            .arg(Path::new(HERE).join("entrypoint.sh"))
            .args(["server", "--run"])
            .current_dir(&self.folder)
            .env_clear()
            .env("PATH", format!("{}:/usr/local/bin:/usr/bin:/bin", self.folder.join("bin").display()))
            .envs([("UID", "1000"), ("GID", "1000")])
            .env("TEST_CALLS", &calls)
            .env("TEST_INSTALLED", self.folder.join("installed"))
            .env("TEST_PYTHON", python.expect("the script needs Python"))
            .envs(self.env.iter().map(|(name, value)| (name, value)))
            .output()
            .unwrap();
        let read = |name: &str| fs::read_to_string(self.folder.join(name)).unwrap_or_default();
        Started {
            ok: output.status.success(),
            calls: read("calls"),
            find: read("calls.find"),
            output: String::from_utf8_lossy(&[output.stdout, output.stderr].concat()).into_owned(),
        }
    }

    /// Starts it, and gives how the programs were called.
    #[track_caller]
    fn calls(self) -> String {
        let started = self.start();
        assert!(started.ok, "{}", started.output);
        started.calls
    }
}

impl Drop for Container {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.folder);
    }
}

const DRM: &str = "apt-get install -y --no-install-recommends libva-drm2";

#[test]
fn started_as_root_it_becomes_the_user_it_is_told_to() {
    assert_eq!(Container::new().calls(), "gosu 1000:1000 server --run\n");
    let both = Container::new().set("ytdl_uid", "1234").set("ytdl_gid", "2345");
    assert_eq!(both.calls(), "gosu 1234:2345 server --run\n");
    assert_eq!(Container::new().set("ytdl_uid", "1234").calls(), "gosu 1234:1000 server --run\n");
    assert_eq!(Container::new().set("ytdl_gid", "2345").calls(), "gosu 1000:2345 server --run\n");

    // The files become that user's, other than the hooks, which can be the host's own.
    let find = Container::new().start().find;
    assert!(find.starts_with(". -path ./hooks -prune -o ! -user 1000 -exec chown 1000:1000"), "{find}");
}

#[test]
fn variables_of_old_versions_have_to_be_changed_first() {
    let renamed = "NODE_EXTRA_CA_CERTS is now called ytdl_ca_cert. Rename it.";
    let gone = "has no effect any more. Remove it.";
    let authority = "name its certificate file in ytdl_ca_cert.";
    for (name, told) in [
        ("NODE_EXTRA_CA_CERTS", renamed),
        ("NODE_TLS_REJECT_UNAUTHORIZED", authority),
        ("NODE_USE_SYSTEM_CA", authority),
        ("NODE_OPTIONS", gone),
        ("NODE_ENV", gone),
    ] {
        // Nothing runs before it, such as a hook that installs something at each start.
        let started = Container::new().set(name, "0").hook("only", 0o755).start();
        assert_eq!((started.ok, started.calls.as_str()), (false, ""), "{name}");
        assert!(started.output.contains(&format!("WARNING: {name} ")), "{}", started.output);
        assert!(started.output.contains(told), "{}", started.output);
        assert!(started.output.contains("This check goes away in 1.6.0."), "{}", started.output);
    }
    // All of them at once, for a user who starts it by hand.
    let both =
        Container::new().user("1234", "2345", "").set("NODE_ENV", "production").set("NODE_EXTRA_CA_CERTS", "/ca");
    let both = both.start();
    assert!(!both.ok && both.output.contains(renamed) && both.output.contains("NODE_ENV has no effect"));

    // One that is empty is as good as removed, and others with such a name are not ours.
    let fine = Container::new().set("NODE_EXTRA_CA_CERTS", "").set("NODE_VERSION", "26").set("NODE_NAME", "worker-1");
    assert_eq!(fine.set("ytdl_ca_cert", "/ca").calls(), "gosu 1000:1000 server --run\n");
}

#[test]
fn started_as_a_user_it_stays_that_user() {
    let user = || Container::new().user("1234", "2345", "");
    assert_eq!(user().calls(), "server --run\n");
    assert_eq!(user().set("ytdl_uid", "1234").set("ytdl_gid", "2345").calls(), "server --run\n");
    // It cannot install anything.
    assert_eq!(user().set("ytdl_transcoding", "vaapi").calls(), "server --run\n");
}

#[test]
fn drivers_are_installed_for_the_gpus_that_need_them() {
    let installs = |container: Container| container.calls().contains("apt-get");
    assert!(!installs(Container::new()));
    assert!(!installs(Container::new().set("ytdl_transcoding", "nvenc")));

    for container in [
        Container::new().set("ytdl_transcoding", "vaapi"),
        Container::new().set("ytdl_transcoding", " VAAPI "),
        Container::new().transcoding("vaapi"),
        // A driver alone cannot open the device.
        Container::new().set("ytdl_transcoding", "vaapi").with("", "other"),
    ] {
        let calls = container.calls();
        assert!(calls.contains("apt-get update") && calls.contains(DRM), "{calls}");
    }

    // The environment goes before what is stored, empty too.
    for mode in ["false", ""] {
        assert!(!installs(Container::new().transcoding("vaapi").set("ytdl_transcoding", mode)));
    }
    // The server says what is wrong with settings that cannot be read.
    assert!(!installs(Container::new().stored(json!([]))));
    // The name of the settings from before does not count beside the one of today.
    let old = json!({"Downloader": {"transcoding": "vaapi"}});
    assert!(!installs(Container::new().stored(json!({"YtdlMaterial": {}, "YoutubeDLMaterial": old}))));
    assert!(installs(Container::new().stored(json!({"YoutubeDLMaterial": old}))));
}

#[test]
fn drivers_that_are_there_are_not_installed_again() {
    let with = |mode: &str, packages: &str, driver: &str| {
        Container::new().set("ytdl_transcoding", mode).with(packages, driver).calls()
    };
    assert!(!with("vaapi", "libva-drm2", "other").contains("apt-get"));
    assert!(!with("qsv", "libva-drm2 libmfx-gen1.2", "intel").contains("apt-get"));
    // Intel's need more than another GPU's.
    let install = |package: &str| format!("apt-get install -y --no-install-recommends {package}");
    assert!(with("qsv", "libva-drm2", "intel").contains(&install("libmfx-gen1.2")));
    assert!(with("qsv", "libva-drm2 libmfx-gen1.2", "other").contains(&install("intel-media-va-driver-non-free")));
}

/// The numbers Docker is given for them need not be known in the container, so gosu drops them.
#[test]
fn groups_that_open_the_gpu_are_kept() {
    let kept = "setpriv --reuid 1000 --regid 1000 --keep-groups -- server --run\n";
    let with_groups = || Container::new().user("0", "0", "44 106");
    for container in [with_groups().set("ytdl_transcoding", "vaapi"), with_groups().transcoding("vaapi")] {
        let calls = container.calls();
        assert!(calls.ends_with(kept) && !calls.contains("gosu"), "{calls}");
    }
    assert_eq!(with_groups().calls(), "gosu 1000:1000 server --run\n");
    let without = Container::new().set("ytdl_transcoding", "vaapi").calls();
    assert!(without.ends_with("gosu 1000:1000 server --run\n"), "{without}");
}

#[test]
fn init_hooks_run_first_in_order_as_whoever_it_starts_as() {
    let container = Container::new().hook("20-second", 0o755).hook("10-first", 0o755);
    assert_eq!(container.calls(), "hook 10-first 0 init\nhook 20-second 0 init\ngosu 1000:1000 server --run\n");
    let as_user = Container::new().user("1234", "2345", "").hook("only", 0o755);
    assert_eq!(as_user.calls(), "hook only 1234 init\nserver --run\n");

    let forgotten = Container::new().hook("forgot-chmod", 0o644).hook("runs", 0o755).start();
    assert_eq!(forgotten.calls, "hook runs 0 init\ngosu 1000:1000 server --run\n");
    assert!(forgotten.output.contains("Skipping init hook hooks/init.d/forgot-chmod"), "{}", forgotten.output);

    // What comes after one that fails can depend on it.
    let failing = Container::new().hook("20-never", 0o755);
    failing.program("hooks/init.d/10-fails", "exit 7", 0o755);
    let failed = failing.start();
    assert_eq!((failed.ok, failed.calls.as_str()), (false, ""));
    assert!(failed.output.contains("init hook hooks/init.d/10-fails failed"), "{}", failed.output);
}

#[test]
fn curl_cffi_is_installed_when_asked_to_and_not_there() {
    const ASKED: &str = "ytdl_enable_ytdlp_impersonation_dependencies";
    let install = "pip -m pip install --upgrade --target appdata/ytdlp-impersonation/python curl_cffi\n";
    // Of whatever channel yt-dlp is, and without yt-dlp, which would hide the one that is used.
    for channel in ["stable", "nightly", "nightlyy"] {
        let calls = Container::new().set(ASKED, "true").set("ytdl_ytdlp_update_channel", channel).calls();
        assert_eq!(calls, format!("{install}gosu 1000:1000 server --run\n"));
    }
    let there = Container::new().set(ASKED, "true");
    fs::write(there.folder.join("installed"), "").unwrap();
    assert!(!there.calls().contains("pip"));
    assert!(!Container::new().set("ytdl_ytdlp_update_channel", "nightly").calls().contains("pip"));
}

/// The commands of the Dockerfile's RUN instructions, by stage.
fn commands() -> Vec<Vec<String>> {
    let text = fs::read_to_string(Path::new(HERE).join("../Dockerfile")).unwrap();
    // Comments can be inside an instruction that goes on over several lines.
    let lines: Vec<_> = text.lines().filter(|line| !line.trim_start().starts_with('#')).collect();
    let mut stages = vec![];
    for instruction in lines.join("\n").replace("\\\n", " ").lines() {
        if instruction.starts_with("FROM ") {
            stages.push(vec![]);
        } else if let Some(run) = instruction.strip_prefix("RUN ") {
            let commands = run.split("&&").flat_map(|part| part.split("||")).map(|command| command.trim().to_owned());
            stages.last_mut().unwrap().extend(commands);
        }
    }
    stages
}

/// yt-dlp runs with the system's Python, and finds these there: curl_cffi to pass for a browser,
/// without which some sites refuse it, and pycryptodomex for encrypted streams.
#[test]
fn the_image_has_what_yt_dlp_needs() {
    let stages = commands();
    let last = stages.last().unwrap();
    let installs = |tool: &str, package: &str| {
        let has =
            |command: &&String| command.split_whitespace().any(|word| word.trim_matches('"').starts_with(package));
        assert!(
            last.iter().filter(|command| command.contains(tool)).any(|command| has(&command)),
            "{tool} {package}: {last:#?}"
        );
    };
    installs("pip install", "curl_cffi");
    installs("pip install", "pycryptodomex");
    installs("apt-get install", "python3-minimal");
    installs("apt-get install", "python3-pip");
}

/// Ubuntu's image has an account with the number 1000. One that takes whichever is free belongs
/// to numbers that rootless Podman cannot always map.
#[test]
fn accounts_in_the_image_have_the_numbers_it_sets() {
    for command in commands().concat() {
        let command = command.trim_start_matches(['(', '{', '!', ' ']);
        for (tool, short, long) in [("groupadd ", "-g", "--gid"), ("useradd ", "-u", "--uid")] {
            let has = |word: &str| word == short || word.starts_with(long);
            assert!(!command.starts_with(tool) || command.split_whitespace().any(has), "{command}");
        }
    }
}
