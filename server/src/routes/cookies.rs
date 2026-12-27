//! Trying out the cookies that were uploaded, for the settings page.

use super::routes;
use crate::app::App;
use crate::auth::Guard;
use crate::downloads::create;
use crate::error::Result;
use crate::http::{Request, Response};
use crate::js::{self, Fields};
use crate::ytdlp::{self, COOKIES};
use serde_json::{Value, json};

routes! {
    POST "/api/testCookies" Guard::ADMIN => test;
}

const LONGEST_ERROR: usize = 1200;

/// How many lines a cookies file has, and how many of them are cookies in the format that
/// browsers export and yt-dlp reads.
fn summary(text: &str) -> Value {
    let lines: Vec<&str> = text.lines().map(js::trim).filter(|line| !line.is_empty()).collect();
    let is_cookie = |line: &&&str| !line.starts_with('#') || line.starts_with("#HttpOnly_");
    let cookies: Vec<&&str> = lines.iter().filter(is_cookie).collect();
    let invalid = cookies.iter().filter(|line| line.split('\t').count() < 7).count();
    json!({"total_lines": lines.len(), "cookie_entries": cookies.len(), "invalid_entries": invalid})
}

/// The answer as it is so far, with a log of what was done.
struct Report {
    log: Vec<String>,
    /// What there is to say about the cookies file.
    file: Value,
    enabled: Value,
}

impl Report {
    fn answer(self, status: u16, error: Option<&str>, result: Option<Value>) -> Response {
        let mut answer = json!({"success": error.is_none()});
        if let Some(error) = error {
            answer["error"] = error.into();
        }
        answer["logs"] = self.log.into();
        answer["use_cookies_enabled"] = self.enabled;
        for (name, value) in self.file.as_object().into_iter().flatten() {
            answer[name] = value.clone();
        }
        if let Some(result) = result {
            answer["result"] = result;
        }
        Response::json(answer).with_status(status)
    }
}

async fn test(app: &'static App, request: Request) -> Result<Response> {
    let fork = ytdlp::default_fork(app.config);
    let is_on = app.config.is_on("ytdl_use_cookies");
    let mut report = Report {
        log: vec![
            "Starting cookie test.".into(),
            format!("Downloader: {fork}"),
            format!("Use Cookies setting is {}.", if is_on { "enabled" } else { "disabled" }),
        ],
        file: json!({"cookie_file_found": false}),
        enabled: app.config.get("ytdl_use_cookies"),
    };
    let url = js::trim(request.body.as_ref().and_then(|body| body.text("url")).unwrap_or("")).to_string();
    if url.is_empty() {
        report.log.push("No URL was provided for cookie testing.".into());
        return Ok(report.answer(400, Some("Missing URL to test."), None));
    }
    if !create::is_allowed(&url) {
        report.log.push(format!("Invalid test URL provided: {url}"));
        return Ok(report.answer(400, Some("Invalid URL. Only http/https URLs are allowed."), None));
    }
    let Ok(cookies) = tokio::fs::read(COOKIES).await else {
        let path = std::path::absolute(COOKIES)?;
        report.log.push(format!("Cookie file was not found at {}.", path.display()));
        return Ok(report.answer(200, Some("Cookies file not found."), None));
    };
    report.file = json!({"cookie_file_found": true, "cookie_file_size": cookies.len()});
    report.log.push(format!("Cookie file found ({} bytes).", cookies.len()));
    if cookies.is_empty() {
        report.log.push("Cookie file is empty.".into());
        return Ok(report.answer(200, Some("Cookies file is empty."), None));
    }
    let summary = summary(&String::from_utf8_lossy(&cookies));
    report.log.push(format!(
        "Detected {} cookie entries from {} non-empty lines.",
        summary["cookie_entries"], summary["total_lines"]
    ));
    if summary["invalid_entries"] != 0 {
        report.log.push(format!(
            "Detected {} entries that may not be valid Netscape cookie rows.",
            summary["invalid_entries"]
        ));
    }
    report.file["cookie_summary"] = summary;
    report.log.push(format!("Testing URL: {url}"));
    report.log.push(format!("Executing test command with cookies at {COOKIES}."));

    let arguments = ["--skip-download", "--no-warnings", "--no-playlist", "--dump-single-json", "--cookies", COOKIES];
    let run = ytdlp::run(app, &fork, arguments.map(String::from).into(), &url).await;
    let Some([video, ..]) = run.found() else {
        let problem = run.problem("Unknown error.");
        let short = js::slice_to(&problem, LONGEST_ERROR);
        let problem = if short.len() < problem.len() { format!("{short}...") } else { problem };
        report.log.push("Metadata fetch failed while using cookies.".into());
        report.log.push(problem.clone());
        return Ok(report.answer(200, Some(&problem), None));
    };
    let (title, extractor) = (video.filled("title"), video.filled("extractor"));
    report.log.push(match title {
        Some(title) => format!("Metadata fetch succeeded: \"{title}\"."),
        None => "Metadata fetch succeeded.".into(),
    });
    report.log.extend(extractor.map(|extractor| format!("Extractor used: {extractor}.")));
    Ok(report.answer(200, None, Some(json!({"title": title, "extractor": extractor}))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_cookies_and_not_comments() {
        let cookie = ".example.com\tTRUE\t/\tTRUE\t0\tname\tvalue";
        let text = format!("# Netscape HTTP Cookie File\r\n\r\n{cookie}\r\n#HttpOnly_{cookie}\nbroken\n");
        assert_eq!(summary(&text), json!({"total_lines": 4, "cookie_entries": 3, "invalid_entries": 1}));
    }
}
