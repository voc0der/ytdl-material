//! Cutting a file down to a range of it.

use super::transcoding::{Encoding, Way, strings};
use super::{Unfinished, paths, probe};
use crate::app::App;
use crate::library::clips::Range;
use crate::log;

/// Writes a range of a file to another. Says whether it could, and leaves nothing when not.
pub async fn copy(app: &App, source: &str, range: Range, target: &str, what: &str, on_time: probe::OnTime<'_>) -> bool {
    let encoding = Encoding { source, target, extension: paths::extension(target), codec: "h264", software: &[], what };
    let arguments = |way: &Way| {
        let mut arguments = strings(&["-y"]);
        arguments.extend(strings(&way.input()));
        // The range comes after the input, which makes the target start at zero.
        arguments.extend(strings(&["-i", source]));
        if range.start > 0.0 {
            arguments.extend(["-ss".into(), range.start.to_string()]);
        }
        if let Some(end) = range.end {
            arguments.extend(["-t".into(), (end - range.start).to_string()]);
        }
        if !way.filters().is_empty() {
            arguments.extend(["-vf".into(), way.filters().join(",")]);
        }
        arguments.extend(way.encoder());
        arguments.push(target.into());
        arguments
    };
    let copied = encoding.run(app, arguments, on_time).await;
    if let Err(error) = &copied {
        log::error(format!("{what} '{source}' failed: {error}"));
    }
    copied.is_ok()
}

/// Replaces a file with a range of it. It is left as it was when that fails.
pub async fn in_place(app: &App, path: &str, range: Range) -> bool {
    let target = format!("{path}.cropped{}", paths::extension(path));
    if !copy(app, path, range, &target, "Cropping", &|_| {}).await {
        return false;
    }
    let mut unfinished = Unfinished(vec![target.clone()]);
    let swapped = tokio::fs::rename(&target, path).await;
    match &swapped {
        Ok(()) => unfinished.keep(),
        Err(error) => log::error(format!("Could not replace '{path}' with its cropped copy: {error}")),
    }
    swapped.is_ok()
}
