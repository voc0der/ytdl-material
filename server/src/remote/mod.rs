//! Playing a link without downloading it.
//!
//! yt-dlp works out what there is to fetch, and the bytes go through this server. A site ties the
//! addresses of its media to whoever asked for them, which is the server and not the viewer.
//! Nothing is written to disk, and a stream belongs to the account that asked for it.

mod serve;
mod source;

pub use serve::serve;

use crate::app::App;
use crate::downloads::args::with_impersonation;
use crate::downloads::look_up;
use crate::error::{Error, Result};
use crate::js::{self, Fields};
use crate::log;
use crate::ytdlp::YT_DLP;
use rand::RngExt;
use serde_json::{Value, json};
use source::{Source, available_at, web_address};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// The media links of YouTube stop working about six hours after they are given.
const LIFETIME_MS: i64 = 4 * 60 * 60 * 1000;
const MOST_OF_ONE_OWNER: usize = 16;
const LONGEST_LINK: usize = 2048;
const DEFAULT_HEIGHT: f64 = 1080.0;
/// How long somebody is kept waiting for a source to release its media. A proxy in front of the
/// server would end the request around then.
const LONGEST_WAIT_MS: f64 = 60_000.0;

struct Session {
    id: String,
    owner: Option<String>,
    created: i64,
    title: String,
    uploader: Option<String>,
    thumbnail: Option<String>,
    /// In seconds. None for one that is live.
    duration: Option<f64>,
    webpage_url: String,
    source: Source,
}

impl Session {
    fn is_over(&self) -> bool {
        js::now_ms() - self.created >= LIFETIME_MS
    }

    /// What the player is told.
    fn describe(&self) -> Value {
        json!({
            "id": self.id,
            "title": self.title,
            "uploader": self.uploader,
            "thumbnail": self.thumbnail,
            "duration": self.duration.map(js::number),
            "webpage_url": self.webpage_url,
            "is_live": self.source.is_live,
            "mode": if self.source.is_direct { "direct" } else { "remux" },
            "type": if self.source.has_video { "video" } else { "audio" },
        })
    }
}

#[derive(Default)]
pub struct Remote {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    remuxes: serve::Remuxes,
}

impl Remote {
    fn sessions(&self) -> MutexGuard<'_, HashMap<String, Arc<Session>>> {
        self.sessions.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Keeps a stream, in the place of its owner's oldest when they have many.
    fn keep(&self, session: Arc<Session>) {
        let mut sessions = self.sessions();
        sessions.retain(|_, session| !session.is_over());
        let mut owned: Vec<Arc<Session>> =
            sessions.values().filter(|other| other.owner == session.owner).cloned().collect();
        owned.sort_by_key(|session| session.created);
        for oldest in owned.iter().rev().skip(MOST_OF_ONE_OWNER - 1) {
            sessions.remove(&oldest.id);
        }
        sessions.insert(session.id.clone(), session);
    }

    /// The stream somebody opened. Somebody else's is answered as one that does not exist.
    fn open(&self, id: &str, owner: Option<&str>) -> Result<Arc<Session>> {
        let mut sessions = self.sessions();
        let session = sessions.get(id).filter(|session| session.owner.as_deref() == owner).cloned();
        let session = session.ok_or_else(|| Error::refused(404, "Stream not found. Open it again."))?;
        if session.is_over() {
            sessions.remove(id);
            return Err(Error::refused(410, "The stream has expired. Open it again."));
        }
        Ok(session)
    }

    /// Stops them all, as the server is stopping.
    pub fn close(&self) {
        self.sessions().clear();
        self.remuxes.stop_all();
    }
}

/// The link, when it is one. yt-dlp takes searches and other things as well, none of which is
/// what somebody pasted.
fn link(given: Option<&str>) -> Option<String> {
    let given = js::trim(given?);
    if given.encode_utf16().count() > LONGEST_LINK {
        return None;
    }
    web_address(given).map(String::from)
}

fn height(given: Option<&Value>) -> f64 {
    let height = given.map_or(f64::NAN, |given| js::parse_int(&js::to_text(given)));
    if height.is_nan() { DEFAULT_HEIGHT } else { height.clamp(144.0, 4320.0) }
}

/// What has yt-dlp pick what to play. H.264 and AAC come first, as every browser plays them and
/// ffmpeg can put them in an MP4 as they are. The height is the most there may be.
fn choice(is_audio: bool, height: f64) -> Vec<String> {
    let choice = match is_audio {
        true => ["-f", "ba/b", "-S", "acodec:aac"].map(String::from),
        false => ["-f", "bv*+ba/b", "-S", &format!("res:{height},vcodec:h264,acodec:aac")].map(String::from),
    };
    choice.into_iter().chain(["--no-playlist".into()]).collect()
}

/// YouTube refuses a video's media until the ads before it would have played. yt-dlp says when
/// that is, and waits for it before a download. ffmpeg would only fail to open the media, and the
/// player would get a video that ends at 0:00.
async fn wait_until_available(info: &Value) -> Result<()> {
    let wait = available_at(info).unwrap_or(0.0) - js::now_ms() as f64;
    if wait > LONGEST_WAIT_MS {
        let seconds = (wait / 1000.0).ceil();
        let message = format!("The site holds this video back for another {seconds} seconds. Download it instead.");
        return Err(Error::refused(503, message));
    }
    if wait > 0.0 {
        tokio::time::sleep(Duration::from_millis(wait as u64 + 1)).await;
    }
    Ok(())
}

/// Looks a link up, and keeps what is needed to serve it.
pub async fn create(app: &'static App, request: &Value, owner: Option<&str>) -> Result<Value> {
    let link =
        link(request.text("url")).ok_or_else(|| Error::refused(400, "Give one http or https link to stream."))?;
    let arguments = choice(request.text("type") == Some("audio"), height(request.field("maxHeight")));
    let arguments = with_impersonation(app.config, YT_DLP, arguments);
    let videos = look_up(app, &link, &arguments, &json!({"forceYtDlp": true})).await;
    let videos = videos.inspect_err(|failure| log::error(&failure.message)).unwrap_or_default();
    let info = match &videos[..] {
        [info] => info,
        [] => return Err(Error::refused(422, "yt-dlp found nothing to play at that link.")),
        _ => return Err(Error::refused(422, "That link is a playlist. Stream one of its videos instead.")),
    };
    let source = Source::of(info)?;
    wait_until_available(info).await?;

    let first = |names: &[&str]| names.iter().find_map(|name| info.filled(name)).map(String::from);
    let address = |name| info.text(name).filter(|address| web_address(address).is_some()).map(String::from);
    let duration = js::numeric(info.field("duration")).filter(|duration| *duration > 0.0 && !source.is_live);
    let session = Arc::new(Session {
        id: rand::rng().random::<[u8; 16]>().iter().map(|byte| format!("{byte:02x}")).collect(),
        owner: owner.map(String::from),
        created: js::now_ms(),
        title: first(&["title", "fulltitle"]).unwrap_or_else(|| link.clone()),
        uploader: first(&["uploader", "channel"]),
        thumbnail: address("thumbnail"),
        duration,
        webpage_url: address("webpage_url").unwrap_or(link),
        source,
    });
    app.remote.keep(session.clone());
    Ok(session.describe())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str, owner: Option<&str>, created: i64) -> Arc<Session> {
        Arc::new(Session {
            id: id.into(),
            owner: owner.map(String::from),
            created,
            title: "A video".into(),
            uploader: None,
            thumbnail: None,
            duration: Some(60.0),
            webpage_url: "https://example.com/".into(),
            source: Source::of(&json!({"url": "https://example.com/v.mp4", "protocol": "https", "ext": "mp4"}))
                .unwrap(),
        })
    }

    #[test]
    fn takes_links_only() {
        assert_eq!(link(Some(" https://example.com/a b ")).as_deref(), Some("https://example.com/a%20b"));
        let long = format!("https://example.com/{}", "a".repeat(LONGEST_LINK));
        for given in ["", "ytsearch:moon", ":ytrec", "file:///etc/passwd", "example.com", &long] {
            assert_eq!(link(Some(given)), None, "{given}");
        }
        assert_eq!(link(None), None);
    }

    #[test]
    fn a_height_is_kept_within_reason() {
        let heights = [json!(720), json!("480p"), json!(1), json!(1e9), json!(null), json!("tall")];
        assert_eq!(heights.map(|given| height(Some(&given))), [720.0, 480.0, 144.0, 4320.0, 1080.0, 1080.0]);
        assert_eq!(height(None), 1080.0);
        assert!(choice(false, 720.0).contains(&"res:720,vcodec:h264,acodec:aac".into()));
        assert!(choice(true, 720.0).contains(&"ba/b".into()));
    }

    #[test]
    fn keeps_so_many_for_each_account() {
        let (remote, now) = (Remote::default(), js::now_ms());
        remote.keep(session("over", Some("a"), now - LIFETIME_MS));
        remote.keep(session("other", Some("b"), now - 1000));
        for at in 0..MOST_OF_ONE_OWNER as i64 + 3 {
            remote.keep(session(&format!("a{at}"), Some("a"), now + at));
        }
        let sessions = remote.sessions();
        assert_eq!(sessions.len(), MOST_OF_ONE_OWNER + 1);
        assert!(sessions.contains_key("other") && !sessions.contains_key("over"));
        assert!(!sessions.contains_key("a2") && sessions.contains_key("a3"));
    }

    #[test]
    fn one_is_open_to_its_owner_until_it_is_over() {
        let (remote, now) = (Remote::default(), js::now_ms());
        remote.keep(session("new", Some("a"), now));
        remote.keep(session("old", None, now - LIFETIME_MS));
        let status = |id: &str, owner: Option<&str>| remote.open(id, owner).map_err(|refusal| refusal.status).err();
        assert_eq!([status("new", Some("a")), status("new", None), status("none", None)], [None, Some(404), Some(404)]);
        assert_eq!([status("old", None), status("old", None)], [Some(410), Some(404)]);
    }
}
