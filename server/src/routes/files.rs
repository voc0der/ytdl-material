//! What can be made of a file of the library or read with it: cover art, clips, comments and
//! chat.

use super::routes;
use crate::app::App;
use crate::auth::Guard;
use crate::error::{Error, Result};
use crate::http::{Request, Response};
use crate::js::{self, Fields};
use crate::library::chat::{self, Recording};
use crate::library::{comments, covers, files, snips};
use serde_json::{Value, json};

routes! {
    POST "/api/generateThumbnail" Guard::may("filemanager") => make_cover;
    POST "/api/snipFile" Guard::may("filemanager") => snip;
    POST "/api/getSnipStatus" Guard::may("filemanager") => snip_status;
    POST "/api/getComments" Guard::SHARED.of_library() => all_comments;
    POST "/api/retrieveComments" Guard::SIGNED_IN => retrieve_comments;
    POST "/api/getCommentRetrievalStatus" Guard::SIGNED_IN => comments_status;
    POST "/api/getFullTwitchChat" Guard::SIGNED_IN => stream_chat;
    POST "/api/downloadTwitchChatByVODID" Guard::SIGNED_IN => retrieve_chat;
}

/// `{success: true}` with what else there is to say.
fn success(what: Value) -> Response {
    let mut answer = json!({"success": true});
    if let (Some(answer), Value::Object(what)) = (answer.as_object_mut(), what) {
        answer.extend(what);
    }
    Response::json(answer)
}

/// The file a request names, out of the caller's.
async fn own_file(app: &App, request: &Request) -> Result<Value> {
    let uid = request.body.as_ref().and_then(|body| body.text("uid")).unwrap_or("");
    files::get(app, uid, request.user_uid()).await?.ok_or_else(not_found)
}

fn not_found() -> Error {
    Error::refused(200, "File could not be found")
}

async fn make_cover(app: &'static App, request: Request) -> Result<Response> {
    let file = own_file(app, &request).await?;
    let time = js::numeric(request.body()?.field("timestamp_seconds"));
    let Some(cover) = covers::generate(app, &file, time).await? else {
        return Ok(Response::refusal(200, "Could not generate cover art for this file"));
    };
    // The time only means something for a frame, so whoever asked is told which it is.
    Ok(success(json!({
        "thumbnailPath": cover.path,
        "thumbnail_updated_at": cover.made_at,
        "method": if cover.frame.is_some() { "frame" } else { "source" },
        "seek_seconds": cover.frame.map(js::number),
    })))
}

async fn snip(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let Some(uid) = body.filled("uid") else { return Ok(Response::refusal(200, "uid is required")) };
    let id = snips::start(app, uid, [body.value("start"), body.value("end")], request.user_uid())?;
    Ok(success(json!({"job_uid": id})))
}

async fn snip_status(app: &'static App, request: Request) -> Result<Response> {
    let status = snips::status(app, request.body()?.text("job_uid").unwrap_or(""), request.user_uid());
    Ok(status.map_or_else(|| Response::refusal(200, "Snip job could not be found"), success))
}

/// The page of the comments a request is about, or None when it names one there cannot be.
fn page(body: &Value) -> Option<usize> {
    let Some(page) = body.field("page").filter(|page| !page.is_null()) else { return Some(1) };
    page.as_u64().filter(|page| *page > 0).map(|page| page as usize)
}

/// The comments kept of a file, for whoever may watch it.
async fn all_comments(app: &'static App, request: Request) -> Result<Response> {
    if !comments::are_enabled(app.config) {
        return Ok(Response::refusal(200, "Comments are disabled."));
    }
    let body = request.body()?;
    let multi_user = app.config.multi_user();
    // A share link has no account, and names the owner beside the file.
    let owner = if request.user.is_some() { request.library_uid() } else { body.filled("uuid") };
    let uid = body.text("uid").unwrap_or("");
    // Without one it would be anybody's.
    let file = if multi_user && owner.is_none() { None } else { files::get(app, uid, owner).await? };
    let file = file.ok_or_else(not_found)?;
    // Asking the source for more rewrites the metadata of the file, which is its owner's to do.
    let is_reader = request.actor.as_ref().and_then(|actor| js::get_path(actor, "shadow.access"));
    let is_owner = request.library_owner.is_none()
        && request.user_uid().is_some_and(|uid| file.text("user_uid") == Some(uid))
        && is_reader != Some(&"read_only".into());
    let mut answer = comments::describe(app, &file);
    answer.insert("can_retrieve".into(), (!multi_user || is_owner).into());
    Ok(success(answer.into()))
}

async fn retrieve_comments(app: &'static App, request: Request) -> Result<Response> {
    let file = own_file(app, &request).await?;
    comments::retrieve(app, &file, page(request.body()?)).await?;
    Ok(success(Value::Null))
}

async fn comments_status(app: &'static App, request: Request) -> Result<Response> {
    let file = own_file(app, &request).await?;
    if !comments::are_enabled(app.config) {
        return Err(not_found());
    }
    let status = comments::status(app, file.text("uid").unwrap_or(""), page(request.body()?));
    Ok(success(status.unwrap_or_else(|| json!({"status": null}))))
}

/// The recording a request names, which is the caller's own when somebody is signed in.
fn recording(request: &Request) -> Result<Recording<'_>> {
    let body = request.body()?;
    let subscription = body.field("sub").filter(|subscription| js::truthy(subscription));
    let subscription = subscription.map(|subscription| {
        let name = subscription.filled("name").ok_or_else(|| Error::missing("sub.name"))?;
        Ok::<_, Error>((name, subscription.is_truthy("isPlaylist")))
    });
    Ok(Recording {
        id: body.text("id").unwrap_or(""),
        kind: body.text("type"),
        subscription: subscription.transpose()?,
        owner: request.user_uid(),
    })
}

async fn stream_chat(app: &'static App, request: Request) -> Result<Response> {
    Ok(Response::json(json!({"chat": chat::read(app.config, &recording(&request)?)?})))
}

async fn retrieve_chat(app: &'static App, request: Request) -> Result<Response> {
    let recording = recording(&request)?;
    let kept = chat::read(app.config, &recording)?;
    let chat = match kept {
        Some(chat) => Some(chat),
        None => {
            let video = request.body()?.text("vodId").ok_or_else(|| Error::missing("vodId"))?;
            chat::retrieve(app, video, &recording).await?
        }
    };
    Ok(Response::json(json!({"chat": chat})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_page() {
        for (asked, expected) in [
            (json!({}), Some(1)),
            (json!({"page": null}), Some(1)),
            (json!({"page": 3}), Some(3)),
            (json!({"page": 0}), None),
            (json!({"page": 1.5}), None),
            (json!({"page": "2"}), None),
        ] {
            assert_eq!(page(&asked), expected, "{asked}");
        }
    }
}
