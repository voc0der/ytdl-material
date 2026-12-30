//! The arguments yt-dlp is run with.

use super::choices;
use crate::config::Config;
use crate::data;
use crate::js::{self, Fields};
use crate::log;
use crate::media::{Kind, codecs, paths};
use crate::ytdlp::{self, COOKIES, YT_DLP};
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

/// Characters a file name cannot have somewhere, when the settings name none.
const INVALID_CHARACTERS: &str = "\\/:*?\"<>|";
/// What a file name can be made of.
const NAMING_FIELDS: &str = "title,fulltitle,playlist_title,uploader,channel,series,chapter,album,artist";

/// The arguments of a list as it is written in the settings and in a request.
pub fn split(text: &str) -> Vec<String> {
    text.split(",,").map(String::from).collect()
}

/// The same, without empty ones and the space around them.
pub fn parse(text: &str) -> Vec<String> {
    text.split(",,").map(js::trim).filter(|argument| !argument.is_empty()).map(String::from).collect()
}

fn owned(arguments: &[&str]) -> Vec<String> {
    arguments.iter().map(|argument| argument.to_string()).collect()
}

/// Whether an argument is this option, with its value attached or not.
fn is_option(argument: &str, option: &str) -> bool {
    argument.strip_prefix(option).is_some_and(|rest| rest.is_empty() || rest.starts_with('='))
}

pub fn has(arguments: &[String], option: &str) -> bool {
    arguments.iter().any(|argument| is_option(argument, option))
}

/// How many of the arguments after this one are its values.
pub fn values_after(argument: &str) -> usize {
    let attached = argument.starts_with("--") && argument.contains('=');
    let option = if attached { argument.split('=').next().unwrap_or(argument) } else { argument };
    let values = match option {
        "--replace-in-metadata" => 3,
        option => data::ARGS_WITH_VALUES.contains(option) as usize,
    };
    values.saturating_sub(attached as usize)
}

/// Adds the arguments a download asks for to the ones it would have. An option that is there
/// already is replaced with its value, and a repeated one adds up, as yt-dlp lets some do.
pub fn inject(original: &[String], new: &[String]) -> Vec<String> {
    let mut arguments = original.to_vec();
    let mut replaced = Vec::new();
    let mut at = 0;
    while let Some(argument) = new.get(at) {
        at += 1;
        // The value of an option that is there already, which takes no value here.
        if !argument.starts_with('-') && at > 1 && original.contains(&new[at - 2]) {
            continue;
        }
        let count = values_after(argument);
        if count == 0 {
            if !original.contains(argument) {
                arguments.push(argument.clone());
            }
            continue;
        }
        let values = &new[at.min(new.len())..(at + count).min(new.len())];
        at += count;
        // Without its value it would take the argument after it as one.
        if values.len() < count {
            let option = argument.split('=').next().unwrap_or(argument);
            log::warn(format!("Ignoring {option} in the custom arguments: it is missing a value."));
            continue;
        }
        if !argument.contains('=') && original.contains(argument) && !replaced.contains(&argument) {
            if let Some(existing) = arguments.iter().position(|existing| existing == argument) {
                arguments.drain(existing..(existing + 1 + count).min(arguments.len()));
            }
            replaced.push(argument);
        }
        arguments.push(argument.clone());
        arguments.extend_from_slice(values);
    }
    arguments
}

/// Leaves out options by name. A value that reads like one of them stays.
pub fn without(arguments: &[String], options: &[&str]) -> Vec<String> {
    let mut kept = Vec::new();
    let mut arguments = arguments.iter();
    while let Some(argument) = arguments.next() {
        if options.contains(&argument.as_str()) {
            continue;
        }
        kept.push(argument.clone());
        kept.extend(arguments.by_ref().take(values_after(argument)).cloned());
    }
    kept
}

/// Leaves out options that take one value, with it. A value that reads like one of them stays.
pub fn without_values(arguments: &[String], options: &[&str]) -> Vec<String> {
    let mut kept = Vec::new();
    let mut arguments = arguments.iter();
    while let Some(argument) = arguments.next() {
        if options.contains(&argument.as_str()) {
            arguments.next();
        } else if !options.iter().any(|option| is_option(argument, option)) {
            kept.push(argument.clone());
            kept.extend(arguments.by_ref().take(values_after(argument)).cloned());
        }
    }
    kept
}

/// The options with values that are not set yet, under either of their names.
fn missing_from(arguments: &[String], defaults: &[String]) -> Vec<String> {
    let set = |pair: &&[String]| {
        let option = pair[0].as_str();
        let other = match option {
            "-f" => "--format",
            "-S" => "--format-sort",
            _ => option,
        };
        has(arguments, option) || has(arguments, other)
    };
    defaults.chunks(2).filter(|pair| !set(pair)).flatten().cloned().collect()
}

/// yt-dlp's options that hold a secret, by every name it knows them by.
const SECRET_OPTIONS: [&str; 13] = [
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
/// Options of its own that one of those starts with.
const NOT_SECRET: [&str; 2] = ["--client-certificate", "--netrc"];

/// Any abbreviation counts, as yt-dlp takes them.
fn is_secret(option: &str) -> bool {
    let option = option.to_lowercase();
    option.len() > 2
        && !NOT_SECRET.contains(&option.as_str())
        && SECRET_OPTIONS.iter().any(|secret| secret.starts_with(&option))
}

/// Where the secret starts in a group of short options, such as -xpSECRET, if one is there.
fn short_secret(argument: &str) -> Option<usize> {
    for (at, letter) in argument.char_indices().skip(1) {
        match letter {
            'u' | 'p' | '2' => return Some(at + 1),
            // The rest is its value.
            'I' | 'N' | 'O' | 'P' | 'R' | 'S' | 'a' | 'f' | 'o' | 'r' | 't' => return None,
            _ => {}
        }
    }
    None
}

/// The arguments as the log may have them, since logs are attached to bug reports.
pub fn redact(arguments: &[String]) -> Vec<String> {
    let mut redacted = Vec::new();
    let mut arguments = arguments.iter();
    while let Some(argument) = arguments.next() {
        if argument == "--" {
            redacted.push(argument.clone());
            redacted.extend(arguments.cloned());
            break;
        }
        // Where the secret starts: in this argument, or past its end when it is the next one.
        let secret = if argument.starts_with("--") {
            let name = argument.find('=').unwrap_or(argument.len());
            is_secret(&argument[..name]).then_some(name + 1)
        } else if argument.starts_with('-') {
            short_secret(argument)
        } else {
            None
        };
        match secret {
            Some(at) if at < argument.len() || argument[..].ends_with('=') => {
                redacted.push(format!("{}[REDACTED]", &argument[..at]));
            }
            Some(_) => {
                redacted.push(argument.clone());
                redacted.extend(arguments.next().map(|_| "[REDACTED]".to_string()));
            }
            None => redacted.push(argument.clone()),
        }
    }
    redacted
}

/// Which of the arguments in a request a download may not set.
pub fn disallowed(text: Option<&str>) -> Vec<String> {
    // Long options are the same in any case. Of the short ones -P and -p are two.
    let allowed = |option: &str| {
        let known = &data::ALLOWED_DOWNLOAD_ARGS;
        known.contains(option) || option.starts_with("--") && known.contains(option.to_lowercase().as_str())
    };
    let option = |argument| js::trim(argument).split(|char: char| char == '=' || char.is_whitespace()).next();
    let options = text.unwrap_or("").split(",,").filter_map(option);
    // What does not start with a dash is the value of what is before it.
    options.filter(|option| option.starts_with('-') && !allowed(option)).map(String::from).collect()
}

/// The arguments a download is stored with, unless one of them is not allowed. Checked here as
/// well as when a request comes in, as a subscription's never came with one.
pub fn permitted<'a>(text: Option<&'a str>, what: &str) -> Option<&'a str> {
    let refused = disallowed(text);
    if refused.is_empty() {
        return text.filter(|text| !text.is_empty());
    }
    // All of them, as one alone would leave its value behind, to be taken for a URL.
    log::error(format!(
        "Discarding the custom arguments for this {what}: {} {} a download may set. It will continue with its ordinary \
         arguments.",
        refused.join(", "),
        if refused.len() == 1 { "is not an option" } else { "are not options" }
    ));
    None
}

/// A file name of one's own, unless it leads out of the folder it belongs in.
pub fn output_within<'a>(output: Option<&'a str>, folder: &str) -> Option<&'a str> {
    let output = output.filter(|output| !js::trim(output).is_empty())?;
    if output.starts_with('/') {
        log::error(format!("Ignoring a custom output that is an absolute path: {output}"));
        return None;
    }
    let folder = paths::resolve(folder);
    let target = paths::resolve(folder.join(output));
    // As it is written, and then with links followed, which the first check does not see.
    let inside =
        target != folder && target.starts_with(&folder) && paths::real(&target).starts_with(paths::real(&folder));
    if !inside {
        log::error(format!("Ignoring a custom output that escapes its download folder: {output}"));
    }
    inside.then_some(output)
}

pub fn with_impersonation(config: &Config, fork: &str, mut arguments: Vec<String>) -> Vec<String> {
    if fork == YT_DLP && ytdlp::impersonates(config) && !has(&arguments, "--impersonate") {
        arguments.push("--impersonate=".into());
    }
    arguments
}

/// The cookies, when there are any and none are given yet.
pub fn with_cookies(mut arguments: Vec<String>) -> Vec<String> {
    if !has(&arguments, "--cookies") && Path::new(COOKIES).exists() {
        arguments.extend(owned(&["--cookies", COOKIES]));
    }
    arguments
}

/// The cookies, when the settings have them used.
pub fn configured_cookies(config: &Config) -> Vec<String> {
    if !config.is_on("ytdl_use_cookies") {
        return Vec::new();
    }
    if Path::new(COOKIES).exists() {
        return owned(&["--cookies", COOKIES]);
    }
    log::warn(
        "Cookies file could not be found. You can either upload one, or disable 'use cookies' in the Advanced tab in \
         the settings.",
    );
    Vec::new()
}

/// The limit the settings put on the speed of a download, unless its arguments have one.
pub fn rate_limit(config: &Config, arguments: &[String]) -> Vec<String> {
    let is_limited = arguments.iter().any(|argument| argument == "-r" || argument == "--limit-rate");
    if is_limited || !config.is_on("ytdl_download_rate_limit") {
        return Vec::new();
    }
    vec!["-r".into(), config.text("ytdl_download_rate_limit")]
}

/// Has each line of progress end with a line feed, so it can be read as it comes.
pub fn with_progress(fork: &str, mut arguments: Vec<String>) -> Vec<String> {
    let quiet = ["--newline", "--no-progress", "-q", "--quiet"];
    if fork == YT_DLP && !quiet.iter().any(|option| has(&arguments, option)) {
        arguments.push("--newline".into());
    }
    arguments
}

/// Has characters that some file systems refuse taken out of file names.
pub fn with_safe_names(config: &Config, fork: &str, arguments: &mut Vec<String>) {
    let own = ["--replace-in-metadata", "--windows-filenames", "--restrict-filenames"];
    if !config.is_on("ytdl_replace_invalid_filename_chars") || own.iter().any(|option| has(arguments, option)) {
        return;
    }
    if fork != YT_DLP {
        log::warn("Custom filename character replacement requires yt-dlp. Falling back to --windows-filenames.");
        arguments.push("--windows-filenames".into());
        return;
    }
    let configured = config.get("ytdl_invalid_filename_chars");
    let characters = configured.as_str().filter(|characters| !characters.is_empty()).unwrap_or(INVALID_CHARACTERS);
    let mut seen = HashSet::new();
    let characters = characters.chars().filter(|character| seen.insert(*character));
    let escaped = characters.map(|character| match character {
        '\\' | ']' | '^' | '-' => format!("\\{character}"),
        _ => character.to_string(),
    });
    let pattern = format!("[{}]", escaped.collect::<String>());
    let replacement = config.text("ytdl_invalid_filename_replacement");
    arguments.extend(["--replace-in-metadata".into(), NAMING_FIELDS.into(), pattern, replacement]);
}

/// What a download asks for, as its options say it.
struct Wanted<'a> {
    audio: bool,
    fork: &'a str,
    language: Option<&'a str>,
    codec: Option<&'static str>,
    /// An exact format.
    format: Option<&'a str>,
    height: Option<String>,
    /// Whether a lower one will do.
    at_most: bool,
    bitrate: Option<String>,
}

impl Wanted<'_> {
    fn is_chosen(&self) -> bool {
        self.format.is_some() || self.language.is_some() || self.height.is_some()
    }

    fn sort(&self, height: Option<&str>) -> Vec<String> {
        let fields = [self.language.map(|name| format!("lang:{name}")), height.map(|height| format!("res:{height}"))];
        let fields: Vec<String> = fields.into_iter().flatten().collect();
        if self.fork != YT_DLP || fields.is_empty() { Vec::new() } else { vec!["-S".into(), fields.join(",")] }
    }

    fn video_selector(&self, filter: &str) -> String {
        match self.language {
            Some(name) => format!(
                "best{filter}[language={name}]/bestvideo{filter}+bestaudio[language={name}]/bestvideo{filter}+\
                 bestaudio/best{filter}"
            ),
            None if filter.is_empty() => "bestvideo+bestaudio".into(),
            None => format!("best{filter}+bestaudio"),
        }
    }

    /// The arguments that choose the format, or None to leave it to yt-dlp.
    fn quality(&self, url: &str) -> Option<Vec<String>> {
        let merged = || owned(&["--merge-output-format", "mp4"]);
        if let Some(format) = self.format {
            return Some([owned(&["-f", format]), merged()].concat());
        }
        if self.audio {
            let bitrate = vec!["--audio-quality".into(), self.bitrate.clone().unwrap_or_else(|| "0".into())];
            let Some(name) = self.language else { return Some(bitrate) };
            let selector = format!("best[language={name}]/bestaudio[language={name}]/bestaudio/best");
            return Some([vec!["-f".into(), selector], self.sort(None), bitrate].concat());
        }
        let mut arguments = match &self.height {
            Some(height) if self.at_most && self.fork == YT_DLP && self.language.is_none() => {
                vec!["-S".into(), format!("res:{height}")]
            }
            Some(height) => {
                let filter = format!("[height{}={height}]", if self.at_most { "<" } else { "" });
                let sort = if self.language.is_some() { self.sort(Some(height)) } else { Vec::new() };
                [vec!["-f".into(), self.video_selector(&filter)], sort].concat()
            }
            // Some sites have nothing that the usual choice matches.
            None if !url.contains("youtu") => return None,
            None => [vec!["-f".into(), self.video_selector("")], self.sort(None)].concat(),
        };
        arguments.extend(merged());
        if let Some(codec) = self.codec.filter(|_| self.fork == YT_DLP) {
            prefer_codec(&mut arguments, codec);
        }
        Some(arguments)
    }
}

/// Resolution stays ahead of the codec, so this never picks a smaller video for being in it. A
/// source without it gives the next best one down, as yt-dlp reads it.
fn prefer_codec(arguments: &mut Vec<String>, codec: &str) {
    let codec = format!("vcodec:{codec}");
    let Some(at) = arguments.iter().position(|argument| argument == "-S") else {
        arguments.extend(["-S".into(), format!("res,{codec}")]);
        return;
    };
    let mut fields: Vec<&str> = arguments[at + 1].split(',').filter(|field| !field.is_empty()).collect();
    if !fields.iter().any(|field| *field == "res" || field.starts_with("res:")) {
        fields.push("res");
    }
    fields.push(&codec);
    arguments[at + 1] = fields.join(",");
}

fn subtitles(language: &str, automatic: bool) -> Vec<String> {
    let write = if automatic { "--write-auto-subs" } else { "--write-subs" };
    owned(&[write, "--sub-langs", language, "--sub-format", "srt/vtt/best", "--embed-subs"])
}

pub struct Asked<'a> {
    pub url: &'a str,
    pub kind: &'a str,
    pub options: &'a Value,
    pub owner: Option<&'a str>,
}

/// Where a download goes, with the slash at its end that some of these are stored with.
fn folder(config: &Config, asked: &Asked) -> String {
    let own = asked.options.filled("customFileFolderPath");
    let key = if asked.kind == "audio" { "ytdl_audio_folder_path" } else { "ytdl_video_folder_path" };
    match (own, asked.owner.filter(|owner| !owner.is_empty())) {
        (Some(own), _) => own.into(),
        (None, Some(owner)) => {
            let folder = paths::join(&config.text("ytdl_users_base_path"), &[owner, Kind::named(asked.kind).name()]);
            format!("{folder}/")
        }
        (None, None) => config.text(key),
    }
}

/// A number or a text, when it says something.
fn stated(options: &Value, name: &str) -> Option<String> {
    options.field(name).filter(|value| js::truthy(value)).map(js::to_text)
}

/// The arguments of a download. `global` are those the settings add to every one, which can hold
/// secrets, so a preview for somebody who cannot see the settings leaves them out.
pub fn build(config: &Config, asked: &Asked, global: bool) -> Vec<String> {
    let options = asked.options;
    let fork = choices::fork(config, options);
    let audio = asked.kind == "audio";
    // Audio is turned into an MP3 unless whoever asks wants it as it is.
    let convert = !options.is_truthy("skip_audio_args");
    let subtitle_language = choices::language(options, "selectedSubtitleLanguage").filter(|_| !audio);
    let own = permitted(options.text("customArgs"), "download");
    let additional = permitted(options.text("additionalArgs"), "download");

    let arguments = match own {
        Some(own) => split(own),
        None => {
            let wanted = Wanted {
                audio,
                fork: &fork,
                language: choices::language(options, "selectedAudioLanguage"),
                codec: codecs::sort_name(&config.text("ytdl_preferred_codec")),
                format: options.filled("customQualityConfiguration"),
                height: stated(options, "selectedHeight").or_else(|| stated(options, "maxHeight")),
                at_most: options.is_truthy("maxHeight"),
                bitrate: stated(options, "maxBitrate"),
            };
            let mut arguments = output(config, asked, audio);
            if audio && convert {
                arguments.extend(owned(&["-x", "--audio-format", "mp3"]));
            }
            if let (Some(name), Some(password)) = (options.filled("youtubeUsername"), options.filled("youtubePassword"))
            {
                arguments.extend(owned(&["--username", name, "--password", password]));
            }
            arguments.extend(configured_cookies(config));
            let agent = config.text("ytdl_custom_downloading_agent");
            if !config.is_on("ytdl_use_default_downloading_agent") && !agent.is_empty() {
                arguments.splice(0..0, owned(&["--external-downloader", &agent]));
            }
            if config.is_on("ytdl_include_thumbnail") {
                arguments.push("--write-thumbnail".into());
            }
            let shared = if global { config.text("ytdl_custom_args") } else { String::new() };
            if !shared.is_empty() {
                let shared = split(&shared);
                // Theirs replaces the usual one, which is not to come first.
                if let Some(at) = arguments.iter().position(|argument| argument == "-o")
                    && shared.iter().any(|argument| argument == "-o")
                {
                    arguments.drain(at..at + 2);
                }
                arguments.extend(shared);
            }
            if let Some(additional) = additional {
                arguments = inject(&arguments, &split(additional));
            }
            if let Some(quality) = wanted.quality(asked.url) {
                if wanted.is_chosen() {
                    let formats = ["-f", "--format", "-S", "--format-sort", "--merge-output-format"];
                    arguments = without_values(&arguments, &formats);
                    arguments.extend(quality);
                } else {
                    // Only a default, and the last of two is the one yt-dlp takes.
                    arguments.extend(missing_from(&arguments, &quality));
                }
            }
            if let Some(language) = subtitle_language {
                let values = ["--sub-lang", "--sub-langs", "--sub-format", "--convert-subs"];
                let flags = [
                    "--write-subs",
                    "--no-write-subs",
                    "--write-auto-subs",
                    "--no-write-auto-subs",
                    "--all-subs",
                    "--embed-subs",
                    "--no-embed-subs",
                ];
                arguments = without_values(&arguments, &values);
                arguments.retain(|argument| !flags.contains(&argument.as_str()));
                arguments.extend(subtitles(language, choices::wants_automatic_subtitles(options)));
            }
            with_safe_names(config, &fork, &mut arguments);
            if fork == YT_DLP && config.is_on("ytdl_use_sponsorblock_api") {
                let own = ["--sponsorblock-remove", "--sponsorblock-mark", "--sponsorblock-api"];
                if options.is_truthy("disableSponsorBlock") {
                    arguments = without_values(&arguments, &own);
                } else if !arguments.iter().any(|argument| argument.starts_with("--sponsorblock-")) {
                    arguments.extend(owned(&["--sponsorblock-remove", "sponsor"]));
                }
            }
            arguments.extend(rate_limit(config, &arguments));
            if fork == YT_DLP {
                arguments = without(&arguments, &["--print-json"]);
                arguments.extend(owned(&["--no-clean-info-json", "-j", "--no-simulate"]));
            }
            arguments
        }
    };
    let arguments = with_impersonation(config, &fork, arguments);
    // Options that do nothing for the other kind, or fail it.
    let unfit: [&str; 3] = if audio {
        ["--add-metadata", "--embed-subs", "--xattrs"]
    } else {
        ["-x", "--extract-audio", "--embed-thumbnail"]
    };
    without(&arguments, &unfit)
}

fn output(config: &Config, asked: &Asked, audio: bool) -> Vec<String> {
    let folder = folder(config, asked);
    let template = match output_within(asked.options.text("customOutput"), &folder) {
        Some(own) if asked.options.is_truthy("noRelativePath") => format!("{own}.%(ext)s"),
        Some(own) => format!("{}.%(ext)s", paths::join(&folder, &[own])),
        None => {
            let name = Some(config.text("ytdl_default_file_output")).filter(|name| !name.is_empty());
            let name = name.unwrap_or_else(|| "%(title)s".into());
            paths::join(&folder, &[&format!("{name}{}", if audio { ".%(ext)s" } else { ".mp4" })])
        }
    };
    owned(&["-o", &template, "--write-info-json", "--print-json"])
}

/// The same arguments for only asking about a video: what chooses the file and its name stays,
/// and what writes one goes.
pub fn for_lookup(arguments: &[String]) -> Vec<String> {
    let writes = [
        "--write-info-json",
        "--write-thumbnail",
        "--write-all-thumbnails",
        "--write-description",
        "--write-comments",
        "--write-annotations",
        "--write-subs",
        "--write-auto-subs",
        "--all-subs",
        "--print-json",
        "-j",
        "--dump-json",
        "-J",
        "--dump-single-json",
        "--no-clean-info-json",
        "--no-simulate",
        "--force-write-archive",
    ];
    let mut kept = Vec::new();
    let mut arguments = arguments.iter();
    while let Some(argument) = arguments.next() {
        let values = match argument.as_str() {
            "--print-to-file" => 2,
            "--download-archive" | "--exec" | "--exec-before-download" | "--print" => 1,
            argument if writes.contains(&argument) || argument.starts_with("--print=") => 0,
            _ => {
                kept.push(argument.clone());
                continue;
            }
        };
        arguments.by_ref().take(values).for_each(drop);
    }
    kept
}

/// Adds to the name of the file that is written, before its extension.
pub fn name_with_suffix(name: &str, suffix: &str) -> String {
    let extension = paths::extension(name);
    paths::join(&format!("{}{suffix}{extension}", paths::without_extension(name)), &[])
}

pub fn with_output_suffix(mut arguments: Vec<String>, suffix: &str) -> Vec<String> {
    let option = arguments.iter().position(|argument| argument == "-o" || argument == "--output");
    if let Some(template) = option.and_then(|at| arguments.get_mut(at + 1)) {
        *template = name_with_suffix(template, suffix);
    }
    arguments
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(text: &str) -> Vec<String> {
        text.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn a_download_s_own_arguments_replace_and_add_up() {
        let usual = list("-o a --write-info-json -r 1M");
        let added = |text| inject(&usual, &list(text)).join(" ");
        assert_eq!(added("-r 2M"), "-o a --write-info-json -r 2M");
        assert_eq!(added("--write-info-json -x"), "-o a --write-info-json -r 1M -x");
        let repeated = "--extractor-args a --extractor-args b";
        assert_eq!(added(repeated), format!("-o a --write-info-json -r 1M {repeated}"));
        // One that lacks its value would take the next argument for it.
        assert_eq!(added("-x --retries"), "-o a --write-info-json -r 1M -x");
        assert_eq!(added("--replace-in-metadata a b c"), "-o a --write-info-json -r 1M --replace-in-metadata a b c");
    }

    #[test]
    fn options_are_left_out_by_name_and_values_are_not() {
        assert_eq!(without(&list("-f -x -x --embed-subs"), &["-x"]).join(" "), "-f -x --embed-subs");
        assert_eq!(without_values(&list("-f a -S=b -S c d"), &["-f", "-S"]).join(" "), "d");
        assert_eq!(without_values(&list("--match-title -f b -f a"), &["-f"]).join(" "), "--match-title -f b");
        let looked_up = for_lookup(&list("-o a -j --print-to-file x y --exec z --print=q -f b --no-simulate"));
        assert_eq!(looked_up.join(" "), "-o a -f b");
    }

    #[test]
    fn a_default_gives_way_to_either_name_of_an_option() {
        let defaults = list("-f a -S b --merge-output-format mp4");
        assert_eq!(missing_from(&list("--format=x"), &defaults).join(" "), "-S b --merge-output-format mp4");
        assert_eq!(missing_from(&list("--format-sort x"), &defaults).join(" "), "-f a --merge-output-format mp4");
    }

    #[test]
    fn secrets_do_not_reach_the_log() {
        let hidden = |text| redact(&list(text)).join(" ");
        assert_eq!(hidden("--username me --password=x -f a"), "--username [REDACTED] --password=[REDACTED] -f a");
        assert_eq!(hidden("-pSECRET -xp me -fup -u me"), "-p[REDACTED] -xp [REDACTED] -fup -u [REDACTED]");
        assert_eq!(hidden("--passw x --netrc --proxy= y"), "--passw [REDACTED] --netrc --proxy=[REDACTED] y");
        assert_eq!(hidden("--cookies a -- --password b"), "--cookies [REDACTED] -- --password b");
    }

    #[test]
    fn only_listed_options_are_allowed() {
        assert!(disallowed(Some("-f,,best,,--FORMAT=x,,--limit-rate 1M")).is_empty());
        assert_eq!(
            disallowed(Some("--exec,,rm,,-P,,/etc,, --config-location=x")),
            ["--exec", "-P", "--config-location"]
        );
        assert!(disallowed(None).is_empty());
    }

    #[test]
    fn an_output_stays_in_its_folder() {
        assert_eq!(output_within(Some("a/%(title)s"), "video/"), Some("a/%(title)s"));
        for bad in ["../x", "/etc/x", "a/../..", ".", " "] {
            assert_eq!(output_within(Some(bad), "video/"), None, "{bad}");
        }
    }

    #[test]
    fn the_wanted_codec_never_costs_resolution() {
        let sorted = |text: &str| {
            let mut arguments = list(text);
            prefer_codec(&mut arguments, "h265");
            arguments.join(" ")
        };
        assert_eq!(sorted("-f a"), "-f a -S res,vcodec:h265");
        assert_eq!(sorted("-S res:720"), "-S res:720,vcodec:h265");
        assert_eq!(sorted("-S lang:de"), "-S lang:de,res,vcodec:h265");
    }

    #[test]
    fn a_suffix_goes_before_the_extension() {
        assert_eq!(name_with_suffix("video/a.%(ext)s", " [x]"), "video/a [x].%(ext)s");
        assert_eq!(with_output_suffix(list("-f b -o v/a.mp4"), "-1").join(" "), "-f b -o v/a-1.mp4");
    }

    #[test]
    fn an_option_that_is_there_twice_is_replaced_once() {
        let usual = list("-r 1M");
        assert_eq!(inject(&usual, &list("-r 2M -r 3M")).join(" "), "-r 2M -r 3M");
        // One can have gone already, as what read like the value of another.
        let usual = list("-r --retries 5");
        assert_eq!(inject(&usual, &list("-r 2M --retries 9")).join(" "), "5 -r 2M --retries 9");
        assert_eq!(with_progress(YT_DLP, list("--quiet")).join(" "), "--quiet");
        assert_eq!(with_progress(YT_DLP, list("-x")).join(" "), "-x --newline");
        assert_eq!(with_output_suffix(list("-f b"), "-1").join(" "), "-f b");
    }
}
