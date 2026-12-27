//! Everything under /s/burn, which a proxy may leave open to anybody.
//!
//! It is closed: there is nothing here but what a link that still works has, so one is looked for
//! first, and without it the request is refused, always in the same way. It is two small pages
//! with no script, and the media. Nothing here reads a session or a body, and nothing is passed
//! on to the rest of the app.

use crate::app::App;
use crate::error::Result;
use crate::http::{Request, Response, encode_component, escape, files as sending};
use crate::js::{self, Fields};
use crate::library::burn::{self, Item};
use crate::{data, log};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use http::{HeaderMap, HeaderName, Method, header};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::LazyLock;

const VIEWER_COOKIE: &str = "burn_viewer";
const VIEWER_LENGTH: usize = 43;
const VIEWER_COOKIE_SECONDS: i64 = 24 * 60 * 60;
const ROBOTS: HeaderName = HeaderName::from_static("x-robots-tag");

const STYLE: &str = include_str!("../../data/burn-page.css");
const TITLE: &str = "Shared with you";

static CONTENT_SECURITY_POLICY: LazyLock<String> = LazyLock::new(|| {
    let style = STANDARD.encode(Sha256::digest(STYLE));
    // The image is the empty icon of the page, which keeps the browser from asking for another.
    format!(
        "default-src 'none'; media-src 'self'; img-src data:; style-src 'sha256-{style}'; form-action 'self'; \
         base-uri 'none'; frame-ancestors 'none'"
    )
});

/// Answers a request under /s/burn. The limits on it are the caller's to have applied.
pub async fn answer(app: &App, request: &Request) -> Response {
    match find(app, request).await {
        Ok(Some(response)) => response,
        Ok(None) => refusal(),
        Err(error) => {
            log::error(error.message);
            refusal()
        }
    }
}

/// The one way of refusing, whatever the reason, so that it does not say which: no such link, a
/// used one, a wrong method, too many requests. What was still being sent is not read.
pub fn refusal() -> Response {
    let response = Response::empty(404).uncached();
    response.with(header::CONTENT_LENGTH, "0").with(header::CONNECTION, "close")
}

/// The slug of a path, and whether it is the link's media that is asked for.
fn read_path(path: &str) -> Option<(&str, bool)> {
    let rest = path.get("/s/burn/".len()..)?;
    let (slug, is_media) = rest.strip_prefix("media/").map_or((rest, false), |slug| (slug, true));
    let is_slug = slug.len() == burn::SLUG_LENGTH && slug.bytes().all(|byte| byte.is_ascii_alphanumeric());
    is_slug.then_some((slug, is_media))
}

fn read_viewer(request: &Request) -> Option<&str> {
    let cookies = request.header("cookie")?.split(';').map(str::trim_start);
    let mut viewers = cookies.filter_map(|cookie| cookie.strip_prefix(VIEWER_COOKIE)?.strip_prefix('='));
    viewers.find(|viewer| {
        viewer.len() == VIEWER_LENGTH
            && viewer.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
    })
}

/// A random number, which says nothing about who has it and is worth nothing until it presses
/// Play. It has no Path on purpose: the browser then uses the folder of the page as it sees it,
/// and a proxy may serve the app under a path that is not in the request here.
fn give_viewer(request: &Request, response: Response, viewer: &str, seconds: i64) -> Response {
    let secure = if request.secure { "; Secure" } else { "" };
    let cookie = format!("{VIEWER_COOKIE}={viewer}; Max-Age={seconds}; HttpOnly; SameSite=Lax{secure}");
    response.with(header::SET_COOKIE, cookie)
}

fn position(request: &Request) -> usize {
    let asked = request.query.text("item").filter(|text| text.len() <= 6);
    asked.filter(|text| text.bytes().all(|byte| byte.is_ascii_digit())).and_then(|text| text.parse().ok()).unwrap_or(0)
}

async fn find(app: &App, request: &Request) -> Result<Option<Response>> {
    let Some((slug, is_media)) = read_path(&request.path).filter(|_| burn::is_enabled(app)) else { return Ok(None) };
    let viewer = read_viewer(request);
    if request.method == Method::POST {
        return if is_media { Ok(None) } else { play(app, request, slug, viewer).await };
    }
    if !request.is_read() {
        return Ok(None);
    }
    match burn::view(app, slug, viewer).await? {
        Some(view) if is_media => media(app, request, &view).await,
        Some(view) => player(app, request, slug, &view).await,
        None if is_media => Ok(None),
        None => ask(app, request, slug, viewer).await,
    }
}

/// For a link nobody has used: the page that asks them to press Play.
async fn ask(app: &App, request: &Request, slug: &str, viewer: Option<&str>) -> Result<Option<Response>> {
    if burn::unused(app, slug).await?.is_none() {
        return Ok(None);
    }
    let viewer = viewer.map_or_else(|| URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>()), String::from);
    // Nothing about what it opens, which a chat app would show in its preview.
    let body = "<h1>Shared with you</h1>\n\
                <p>This link works once. After you press Play, nobody can open it again.</p>\n\
                <form method=\"post\"><button type=\"submit\">Play</button></form>";
    Ok(Some(give_viewer(request, page(TITLE, body), &viewer, VIEWER_COOKIE_SECONDS)))
}

/// A browser that did not send back its cookie could not be told apart from any other once the
/// link was gone, so it is told, and the link is kept.
async fn play(app: &App, request: &Request, slug: &str, viewer: Option<&str>) -> Result<Option<Response>> {
    let Some(viewer) = viewer else {
        let body = "<h1>This browser is blocking cookies</h1>\n\
                    <p>The video needs one to know it was you who pressed Play. The link has not been used: allow \
                    cookies for this site and open it again.</p>";
        let found = burn::unused(app, slug).await?;
        return Ok(found.map(|_| page("This browser is blocking cookies", body).with_status(400)));
    };
    let Some(expires) = burn::play(app, slug, viewer).await? else { return Ok(None) };
    let seconds = ((expires - js::now_ms() as f64) / 1000.0).ceil() as i64;
    let location = format!("./{slug}");
    let response = Response::redirect(request, 303, &location).uncached();
    Ok(Some(give_viewer(request, response, viewer, seconds)))
}

/// For the browser that pressed Play.
async fn player(app: &App, request: &Request, slug: &str, view: &Value) -> Result<Option<Response>> {
    let items = burn::items(app, view).await?;
    let asked = position(request);
    let index = items.iter().position(|item| item.position == asked).unwrap_or(0);
    let Some(item) = items.get(index) else { return Ok(None) };

    let address = |item: &Item| {
        let query = if item.position > 0 { format!("?item={}", item.position) } else { String::new() };
        format!("{}{query}", encode_component(slug))
    };
    // Browsers read the end of the media's address as where to start and stop: #t=90,120
    let (start, end) = (js::finite(view.field("start")), js::finite(view.field("end")));
    let part = (start.is_some() || end.is_some()).then(|| {
        let end = end.map_or(String::new(), |end| format!(",{}", js::number_to_string(end)));
        format!("#t={}{end}", js::number_to_string(start.unwrap_or(0.0)))
    });
    let source = escape(&format!("media/{}{}", address(item), part.unwrap_or_default()));
    let controls = "controlslist=\"nodownload noplaybackrate noremoteplayback\"";
    let mut body = if item.file.is_truthy("isAudio") {
        format!("<audio controls autoplay {controls} disableremoteplayback src=\"{source}\"></audio>")
    } else {
        format!(
            "<video controls autoplay playsinline {controls} disablepictureinpicture disableremoteplayback \
             src=\"{source}\"></video>"
        )
    };
    let title = item.file.text("title").unwrap_or("");
    body.push_str(&format!("\n<h1>{}</h1>", escape(title)));
    if items.len() > 1 {
        let link = |item: Option<&Item>, label: &str| {
            item.map_or(String::new(), |item| format!("<a href=\"{}\">{label}</a>", escape(&address(item))))
        };
        let previous = link(index.checked_sub(1).and_then(|index| items.get(index)), "Previous");
        let next = link(items.get(index + 1), "Next");
        body.push_str(&format!("\n<nav>{previous}<span>{} of {}</span>{next}</nav>", index + 1, items.len()));
    }
    Ok(Some(page(if title.is_empty() { TITLE } else { title }, &body)))
}

/// For the browser that pressed Play, and nobody else.
async fn media(app: &App, request: &Request, view: &Value) -> Result<Option<Response>> {
    let Some(file) = burn::file(app, view, position(request)).await? else { return Ok(None) };
    let path = file.text("path").unwrap_or("");
    // Only ever media, as a file is named by whoever downloaded it.
    let fallback = if file.is_truthy("isAudio") { "audio/mpeg" } else { "video/mp4" };
    let known = data::mime_lookup(path).filter(|kind| kind.starts_with("video/") || kind.starts_with("audio/"));
    let response = sending::send_media(request, Path::new(path), known.unwrap_or(fallback)).await?;
    Ok(Some(
        closed(response, "default-src 'none'; sandbox")
            .with(header::CACHE_CONTROL, "private, no-store")
            .with(HeaderName::from_static("cross-origin-resource-policy"), "same-origin"),
    ))
}

/// What both the pages and the media are sent with. The address is the credential, so it goes
/// nowhere.
fn closed(mut response: Response, policy: &str) -> Response {
    let headers: HeaderMap = std::mem::take(&mut response.headers);
    response = response
        .with(header::CONTENT_SECURITY_POLICY, policy)
        .uncached()
        .with(header::REFERRER_POLICY, "no-referrer")
        .with(ROBOTS, "noindex, nofollow");
    response.headers.extend(headers);
    response
}

/// The body is markup, with everything in it that is not ours escaped.
fn page(title: &str, body: &str) -> Response {
    let title = escape(title);
    let html = format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <meta name=\"robots\" content=\"noindex, nofollow\">\n<title>{title}</title>\n\
         <link rel=\"icon\" href=\"data:,\">\n<style>{STYLE}</style>\n</head>\n<body>\n{body}\n</body>\n</html>\n"
    );
    closed(Response::html(html), &CONTENT_SECURITY_POLICY).with(header::X_FRAME_OPTIONS, "DENY")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn there_are_two_addresses_to_a_link() {
        let slug = "A".repeat(burn::SLUG_LENGTH);
        assert_eq!(read_path(&format!("/s/burn/{slug}")), Some((slug.as_str(), false)));
        assert_eq!(read_path(&format!("/s/burn/media/{slug}")), Some((slug.as_str(), true)));
        for path in ["/s/burn", "/s/burn/", "/s/burn/media/", "/s/burn/short", "/s/burn/../../api/config"] {
            assert_eq!(read_path(path), None, "{path}");
        }
        for path in [format!("/s/burn/{slug}/"), format!("/s/burn/{slug}x"), format!("/s/burn/x/{slug}")] {
            assert_eq!(read_path(&path), None, "{path}");
        }
    }

    #[test]
    fn a_title_is_only_ever_text() {
        assert_eq!(escape("<b>\"Tom\" & 'Jo'</b>"), "&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jo&#39;&lt;/b&gt;");
    }
}
