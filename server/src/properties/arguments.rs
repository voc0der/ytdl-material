//! The arguments yt-dlp is run with, which whoever starts a download has a say in, and what of
//! them the log may have.

use super::{check, examples, made_of};
use crate::config::Config;
use crate::data;
use crate::downloads::args::{self, Asked};
use crate::media::paths;
use crate::subscriptions::arguments::of_check;
use crate::testing::TempDir;
use proptest::collection::vec;
use proptest::prelude::*;
use proptest::sample::select;
use proptest::test_runner::TestCaseResult;
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;

/// The options a download may set that take a value, checked against yt-dlp's own parser. It takes
/// the next argument as the value whatever that looks like.
const WITH_A_VALUE: &str = "-f --format -S --format-sort --merge-output-format --audio-format --audio-quality \
    --remux-video --recode-video --sub-lang --sub-langs --sub-format --convert-subs --convert-subtitles \
    --parse-metadata --replace-in-metadata -I --playlist-items --playlist-start --playlist-end --max-downloads \
    --match-filter --match-filters --break-match-filter --break-match-filters --min-filesize --max-filesize --date \
    --datebefore --dateafter --min-views --max-views --match-title --reject-title --age-limit -r --limit-rate \
    --throttled-rate -R --retries --file-access-retries --fragment-retries --retry-sleep --socket-timeout -N \
    --concurrent-fragments --buffer-size --http-chunk-size --source-address --sleep-requests --sleep-interval \
    --min-sleep-interval --max-sleep-interval --sleep-subtitles --trim-filenames --geo-bypass-country \
    --geo-bypass-ip-block --sponsorblock-mark --sponsorblock-remove --sponsorblock-chapter-title --extractor-args \
    --user-agent --referer --add-header --impersonate";

fn values_of(option: &str) -> usize {
    match option {
        "--replace-in-metadata" => 3,
        // The app's own.
        "-o" => 1,
        option => WITH_A_VALUE.split_whitespace().any(|known| known == option) as usize,
    }
}

type Options = Vec<(String, Vec<String>)>;

/// The options yt-dlp acts on, read the way its parser does. None when it refuses them.
fn read(arguments: &[String]) -> Option<Options> {
    let mut options = Vec::new();
    let mut rest = arguments.iter();
    while let Some(argument) = rest.next() {
        if argument == "--" {
            break;
        }
        let mut add = |name: String, attached: Option<&str>| {
            let count = values_of(&name);
            let mut values: Vec<_> = attached.map(String::from).into_iter().collect();
            while values.len() < count {
                values.push(rest.next()?.clone());
            }
            options.push((name, values));
            Some(())
        };
        if argument.starts_with("--") {
            let (name, value) =
                argument.split_once('=').map_or((argument.as_str(), None), |(name, value)| (name, Some(value)));
            let plain = |char: char| char.is_ascii_lowercase() || char.is_ascii_digit();
            // Any other name is refused, whole or abbreviated.
            if !name[2..].starts_with(plain) || !name[2..].chars().all(|char| plain(char) || char == '-') {
                return None;
            }
            if value.is_some() && values_of(name) == 0 && data::ALLOWED_DOWNLOAD_ARGS.contains(name) {
                return None;
            }
            add(name.into(), value)?;
        } else if argument.len() > 1 && argument.starts_with('-') {
            // Several short options, of which the first that takes a value is the last.
            for (at, letter) in argument.char_indices().skip(1) {
                if !letter.is_ascii_alphanumeric() {
                    return None;
                }
                let name = format!("-{letter}");
                if values_of(&name) == 0 {
                    add(name, None)?;
                    continue;
                }
                add(name, Some(&argument[at + 1..]).filter(|value| !value.is_empty()))?;
                break;
            }
        }
    }
    Some(options)
}

/// The field for arguments of one's own, with options as somebody might write them: alone, with
/// the value in the next one, after an =, after a space or missing, padded, and in capitals.
fn field() -> impl Strategy<Value = String> {
    // Some look like options, and some are what the app's own arguments hold.
    const VALUES: [&str; 11] =
        ["best", "mp4", "en.*", "1", "%(title)s", "a=b", "", " ", "-x", "--no-mtime", "video/%(title)s.mp4"];
    // Among them ones that run commands, read options from a file, and choose where files go.
    const OUTSIDE: [&str; 9] =
        ["-o", "--output", "-P", "--paths", "--exec", "--config-locations", "-a", "--batch-file", "-U"];
    let mut allowed: Vec<_> = data::ALLOWED_DOWNLOAD_ARGS.iter().copied().collect();
    allowed.sort_unstable();
    let (valued, flags): (Vec<_>, Vec<_>) = allowed.into_iter().partition(|option| values_of(option) > 0);

    let with_a_value = (select(valued), vec(select(&VALUES[..]), 3), 0..4).prop_map(|(option, values, form)| {
        let values = &values[..values_of(option)];
        let after =
            |first: String| std::iter::once(first).chain(values[1..].iter().map(|value| value.to_string())).collect();
        match form {
            0 => std::iter::once(option).chain(values.iter().copied()).map(String::from).collect(),
            1 => after(format!("{option}={}", values[0])),
            2 => after(format!("{option} {}", values[0])),
            _ => vec![option.to_string()],
        }
    });
    let spelled =
        (select(flags.clone()), select(&[" ", "\t", "\u{a0}"][..]), any::<bool>()).prop_map(|(option, pad, upper)| {
            let option = if upper { option.to_uppercase() } else { option.into() };
            vec![format!("{pad}{option}{pad}")]
        });
    let alone = |options: Vec<&'static str>| select(options).prop_map(|option| vec![option.to_string()]);
    let argument = prop_oneof![
        4 => alone(flags),
        4 => with_a_value,
        1 => alone(OUTSIDE.to_vec()),
        1 => alone(VALUES.to_vec()),
        1 => spelled,
    ];
    vec(argument, 1..=6).prop_map(|arguments| arguments.concat().join(",,"))
}

/// The default settings, in a file of their own.
fn settings() -> (TempDir, Config) {
    let dir = TempDir::new();
    let config = Config::at(dir.path().join("default.json"));
    config.initialize().unwrap();
    (dir, config)
}

fn for_download(config: &Config, options: &Value) -> Vec<String> {
    let url = "https://example.com/watch?v=abc";
    args::build(config, &Asked { url, kind: "video", options, owner: None }, true)
}

fn is_allowed(option: &str) -> bool {
    data::ALLOWED_DOWNLOAD_ARGS.contains(option)
}

/// Every option is one that is allowed or one the app sets, and those of the app that nobody else
/// may set are still there with their own values.
fn only_allowed_are_added(own: &Options, arguments: &[String]) -> TestCaseResult {
    // What yt-dlp refuses runs nothing.
    let Some(options) = read(arguments) else { return Ok(()) };
    for (name, _) in &options {
        prop_assert!(is_allowed(name) || own.iter().any(|(app, _)| app == name), "{name} in {arguments:?}");
    }
    for option in own.iter().filter(|(name, _)| !is_allowed(name)) {
        prop_assert!(options.contains(option), "{option:?} is gone from {arguments:?}");
    }
    Ok(())
}

#[test]
fn every_option_that_takes_a_value_is_known_to() {
    for option in data::ALLOWED_DOWNLOAD_ARGS.iter() {
        assert_eq!(data::ARGS_WITH_VALUES.contains(option), values_of(option) > 0, "{option}");
    }
}

#[test]
fn arguments_instead_of_the_apps_set_allowed_options_only() {
    let (_dir, config) = settings();
    check(field(), |text| {
        // Without any, the download gets the app's own.
        if text.is_empty() || !args::disallowed(Some(&text)).is_empty() {
            return Ok(());
        }
        let arguments = for_download(&config, &json!({"customArgs": text}));
        for (name, _) in read(&arguments).unwrap_or_default() {
            prop_assert!(is_allowed(&name), "{name} in {arguments:?}");
        }
        Ok(())
    });
}

#[test]
fn additional_arguments_add_allowed_options_only_and_take_none_of_the_apps() {
    let (_dir, config) = settings();
    let own = read(&for_download(&config, &json!({}))).unwrap();
    let property = |text: String| {
        if !args::disallowed(Some(&text)).is_empty() {
            return Ok(());
        }
        only_allowed_are_added(&own, &for_download(&config, &json!({"additionalArgs": text})))
    };
    let found = [
        "--no-mtime,,--max-filesize",
        "--sponsorblock-mark",
        "--no-mtime,,--remux-video,,video/%(title)s.mp4",
        "-f,,-x",
        "--replace-in-metadata=best,,best,,video/%(title)s.mp4",
    ];
    examples(found.map(String::from), property);
    check(field(), property);
}

/// They are not looked at first here: a subscription holds whatever was saved, whenever that was,
/// or what a backup brought back.
#[test]
fn a_subscriptions_arguments_add_allowed_options_only_whatever_it_holds() {
    let (_dir, config) = settings();
    let arguments = |text: Option<&str>, from: Option<&str>| {
        let subscription = json!({"id": "sub", "name": "Sub", "type": "video", "custom_args": text, "timerange": from});
        of_check(&config, &subscription, "folder", None)
    };
    // With a filter by date each video is looked into, which takes other options.
    let own = [None, Some("today")].map(|from| read(&arguments(None, from)).unwrap());
    let property = |text: String| {
        let arguments = arguments(Some(&text), None);
        only_allowed_are_added(&own[0], &arguments).or_else(|_| only_allowed_are_added(&own[1], &arguments))
    };
    let found = ["--no-mtime,,--paths,,elsewhere", "--break-match-filter,,--merge-output-format,,best"];
    examples(found.map(String::from), property);
    check(field(), property);
}

#[test]
fn a_file_name_of_ones_own_stays_in_the_folder_whatever_its_fields_become() {
    const PARTS: [&str; 16] = [
        "..",
        ".",
        "",
        "sub",
        "in",
        "out",
        "dangling",
        "x",
        "%(title)s",
        "%(id)s",
        "...",
        "..x",
        "video",
        "video2",
        "outside",
        "downloads",
    ];
    let dir = TempDir::new();
    let folder = dir.path().join("downloads/video");
    for name in ["downloads/video/sub", "downloads/video2", "outside"] {
        fs::create_dir_all(dir.path().join(name)).unwrap();
    }
    // Out of the folder, within it, and to nothing.
    for (to, name) in [("../../outside", "out"), ("sub", "in"), ("../../outside/missing", "dangling")] {
        symlink(to, folder.join(name)).unwrap();
    }
    let folder = folder.to_str().unwrap();

    // Where yt-dlp would write. It fills in the fields, makes the folders and writes into the last.
    let lands_in = |output: &str| {
        let mut path = format!("{}.mp4", paths::join(folder, &[output]));
        for field in ["%(title)s", "%(id)s"] {
            path = path.replace(field, "field");
        }
        let parent = PathBuf::from(path).parent()?.to_path_buf();
        let first_new = parent.ancestors().take_while(|folder| fs::symlink_metadata(folder).is_err()).last();
        let first_new = first_new.map(PathBuf::from);
        let landed = fs::create_dir_all(&parent).ok().and_then(|()| fs::canonicalize(&parent).ok());
        first_new.map(fs::remove_dir_all);
        landed
    };
    let template = (any::<bool>(), vec(select(&PARTS[..]), 1..=6));
    check(template.prop_map(|(root, parts)| format!("{}{}", if root { "/" } else { "" }, parts.join("/"))), |output| {
        let Some(accepted) = args::output_within(Some(&output), folder) else { return Ok(()) };
        let Some(landed) = lands_in(accepted) else { return Ok(()) };
        prop_assert!(landed.starts_with(folder), "{output:?} is written into {landed:?}");
        Ok(())
    });
}

/// Arguments that cannot hold a secret, as they are used.
fn ordinary() -> impl Strategy<Value = Vec<String>> {
    const GROUPS: [&str; 18] = [
        "-f bestvideo+bestaudio/best",
        "--format=best",
        "-o %(title)s.%(ext)s",
        "--no-mtime",
        "--user-agent Mozilla/5.0",
        "-x",
        "--audio-format mp3",
        "-N 4",
        "-fbest",
        "--client-certificate appdata/client.pem",
        "--netrc",
        "--add-metadata",
        "--progress",
        "--write-info-json",
        "-S res:720",
        "--sponsorblock-remove sponsor",
        "-j",
        "--no-simulate",
    ];
    let words = |groups: Vec<&str>| groups.iter().flat_map(|group| group.split(' ')).map(String::from).collect();
    vec(select(&GROUPS[..]), 0..=6).prop_map(words)
}

/// A secret with its option, written in any way yt-dlp reads it: the whole name or an abbreviation
/// in any case, with the value after an = or next, and the short ones at the end of others.
fn secret() -> impl Strategy<Value = (String, Vec<String>)> {
    const LONG: [&str; 13] = [
        "--username",
        "--password",
        "--twofactor",
        "--video-password",
        "--ap-username",
        "--ap-password",
        "--client-certificate-password",
        "--netrc-cmd",
        "--proxy",
        "--geo-verification-proxy",
        "--cookies",
        "--cookies-from-browser",
        "--add-headers",
    ];
    let long = (select(&LONG[..]), any::<prop::sample::Index>(), any::<bool>()).prop_map(|(option, cut, upper)| {
        let abbreviation = &option[..3 + cut.index(option.len() - 2)];
        // Options of their own.
        let name = if ["--netrc", "--client-certificate"].contains(&abbreviation) { option } else { abbreviation };
        (if upper { name.to_uppercase() } else { name.into() }, "=")
    });
    let short = (made_of("xiwvqsk46", 3), select(&["u", "p", "2"][..]), select(&["", "="][..]));
    let short = short.prop_map(|(flags, option, sign)| (format!("-{flags}{option}"), sign));
    (made_of("0123456789abcdef", 16), prop_oneof![long, short], any::<bool>()).prop_map(
        |(value, (name, sign), attached)| {
            let value = format!("Cred{value:0>16}");
            let arguments = if attached { vec![format!("{name}{sign}{value}")] } else { vec![name, value.clone()] };
            (value, arguments)
        },
    )
}

#[test]
fn no_secret_is_logged_however_its_option_is_written() {
    const SECRET: &str = "Cred0000000000000000";
    let property = |(before, (value, arguments), after): (Vec<String>, (String, Vec<String>), Vec<String>)| {
        let logged = args::redact(&[before, arguments, after].concat()).join(" ");
        prop_assert!(!logged.contains(&value), "{logged}");
        Ok(())
    };
    let found = [
        vec!["-p", SECRET],
        vec!["-pCred0000000000000000"],
        vec!["-xu", SECRET],
        vec!["--passw", SECRET],
        vec!["--add-headers", "Authorization: Bearer Cred0000000000000000"],
        vec!["--twofactor=Cred0000000000000000"],
        vec!["--client-certificate-password", SECRET],
        vec!["--netrc-cmd", "pass show Cred0000000000000000"],
        vec!["--geo-verification-proxy", "http://user:Cred0000000000000000@proxy"],
    ];
    let owned = |arguments: Vec<&str>| arguments.into_iter().map(String::from).collect();
    examples(found.map(|arguments| (vec![], (SECRET.to_string(), owned(arguments)), vec![])), property);
    check((ordinary(), secret(), ordinary()), property);
}

#[test]
fn what_is_no_secret_is_logged_as_it_is() {
    check(ordinary(), |arguments| {
        prop_assert_eq!(&args::redact(&arguments), &arguments);
        Ok(())
    });
}
