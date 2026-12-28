//! The library: files, playlists and categories.

use super::routes;
use crate::app::App;
use crate::auth::Guard;
use crate::db::Filter;
use crate::error::{Error, Result};
use crate::http::{Request, Response};
use crate::js::{self, Fields};
use crate::library::{archive, categories, comments, delete, duplicates, files, hash, playlists, scoped, shares};
use crate::media::{paths, sidecar};
use crate::{log, subscriptions};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use http::header;
use serde_json::{Map, Value, json};

routes! {
    POST "/api/deleteOrphanFiles" Guard::ADMIN => delete_orphans;
    GET "/api/getMp3s" Guard::SIGNED_IN => audio_files;
    GET "/api/getMp4s" Guard::SIGNED_IN => video_files;
    POST "/api/getFile" Guard::SHARED.of_library() => file;
    POST "/api/getAllFiles" Guard::SIGNED_IN.of_library() => all_files;
    GET "/api/getLibraryHash" Guard::ADMIN => library_hash;
    POST "/api/updateFile" Guard::may("filemanager") => update_file;
    POST "/api/deleteFile" Guard::may("filemanager") => delete_file;
    POST "/api/deleteAllFiles" Guard::may("filemanager") => delete_all_files;
    POST "/api/incrementViewCount" Guard::IF_PRESENT => count_view;

    POST "/api/getDuplicateSummary" Guard::may("filemanager") => duplicate_summary;
    POST "/api/getDuplicates" Guard::may("filemanager") => all_duplicates;
    POST "/api/removeNewestDuplicates" Guard::may("filemanager") => remove_newest_duplicates;
    POST "/api/removeDuplicates" Guard::may("filemanager") => remove_duplicates;

    POST "/api/getArchives" Guard::may("filemanager") => all_archives;
    POST "/api/downloadArchive" Guard::may("filemanager") => download_archive;
    POST "/api/importArchive" Guard::may("filemanager") => import_archive;
    POST "/api/deleteArchiveItems" Guard::may("filemanager") => delete_from_archive;

    POST "/api/createPlaylist" Guard::SIGNED_IN => create_playlist;
    POST "/api/getPlaylist" Guard::SHARED.of_library() => playlist;
    POST "/api/getPlaylists" Guard::SIGNED_IN.of_library() => all_playlists;
    POST "/api/addFileToPlaylist" Guard::SIGNED_IN => add_to_playlist;
    POST "/api/updatePlaylist" Guard::SIGNED_IN => update_playlist;
    POST "/api/deletePlaylist" Guard::SIGNED_IN => delete_playlist;

    POST "/api/getAllCategories" Guard::SIGNED_IN => all_categories;
    POST "/api/createCategory" Guard::may("settings") => create_category;
    POST "/api/createDefaultCategories" Guard::may("settings") => create_default_categories;
    POST "/api/deleteCategory" Guard::may("settings") => delete_category;
    POST "/api/updateCategory" Guard::may("settings") => update_category;
    POST "/api/updateCategories" Guard::may("settings") => replace_categories;

}

fn success(success: bool) -> Response {
    Response::json(json!({"success": success}))
}

async fn delete_orphans(app: &'static App, request: Request) -> Result<Response> {
    delete::orphans(app, request.user_uid()).await.map(Response::json)
}

async fn duplicate_summary(app: &'static App, request: Request) -> Result<Response> {
    let count = duplicates::groups(app, request.user_uid()).await?.len();
    Ok(Response::json(json!({"has_duplicates": count > 0, "duplicate_group_count": count})))
}

async fn all_duplicates(app: &'static App, request: Request) -> Result<Response> {
    Ok(Response::json(json!({"duplicates": duplicates::groups(app, request.user_uid()).await?})))
}

async fn remove_newest_duplicates(app: &'static App, request: Request) -> Result<Response> {
    let key = request.body()?.text("duplicate_key");
    duplicates::remove(app, key, false, request.user_uid()).await.map(Response::json)
}

async fn remove_duplicates(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let keep_newest = body.text("removal_mode") == Some("oldest");
    duplicates::remove(app, body.text("duplicate_key"), keep_newest, request.user_uid()).await.map(Response::json)
}

/// What a request names of the archive: a subscription or none, and a type or any.
async fn archived(app: &App, request: &Request) -> Result<Vec<Value>> {
    let body = request.body()?;
    archive::of(app, body.filled("sub_id"), body.filled("type"), request.user_uid()).await
}

async fn all_archives(app: &'static App, request: Request) -> Result<Response> {
    Ok(Response::json(json!({"archives": archived(app, &request).await?})))
}

async fn download_archive(app: &'static App, request: Request) -> Result<Response> {
    Ok(Response::text(archive::text(&archived(app, &request).await?))
        .with(header::CONTENT_TYPE, "application/octet-stream; charset=utf-8")
        .with(header::CONTENT_DISPOSITION, "attachment; filename=archive.txt"))
}

async fn import_archive(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    // It comes as a data URL: what the file is, a comma, and its contents.
    let encoded = body.text("archive").and_then(|archive| archive.split(',').nth(1)).unwrap_or("");
    let Ok(text) = STANDARD.decode(encoded) else {
        return Ok(Response::refusal(400, "archive must be a file as a base64 data URL"));
    };
    let (text, kind) = (String::from_utf8_lossy(&text), body.value("type"));
    let (owner, subscription) = (request.user_uid(), body.filled("sub_id"));
    let count = archive::import(app, &text, &kind, owner, subscription).await?;
    if let Some(subscription) = subscription {
        subscriptions::drop_archived(app, subscription, owner).await?;
    }
    Ok(Response::json(json!({"success": count > 0, "imported_count": count})))
}

async fn delete_from_archive(app: &'static App, request: Request) -> Result<Response> {
    for item in request.body()?.list("archives") {
        let item = archive::Item {
            extractor: item.value("extractor"),
            id: item.value("id"),
            kind: item.value("type"),
            owner: request.user_uid(),
            subscription: item.filled("sub_id"),
        };
        archive::remove(app, &item).await?;
    }
    Ok(success(true))
}

async fn audio_files(app: &'static App, request: Request) -> Result<Response> {
    files_of_kind(app, &request, true, "mp3s").await
}

async fn video_files(app: &'static App, request: Request) -> Result<Response> {
    files_of_kind(app, &request, false, "mp4s").await
}

async fn files_of_kind(app: &App, request: &Request, is_audio: bool, name: &str) -> Result<Response> {
    let own = |filter| scoped(app, filter, request.user_uid());
    let files = app.db.find("files", &own(Filter::by("isAudio", is_audio))).await?;
    let playlists = app.db.find("playlists", &own(Filter::all())).await?;
    Ok(Response::json(json!({name: files, "playlists": playlists})))
}

/// Whose file or playlist a read is for: the caller's or the library's they named, or the one a
/// share link names, which the guard has checked.
fn whose(request: &Request) -> Option<String> {
    let named = || request.body.as_ref().and_then(|body| body.filled("uuid"));
    request.library_uid().or_else(named).map(String::from)
}

async fn file(app: &'static App, request: Request) -> Result<Response> {
    let owner = whose(&request);
    let uid = request.body()?.text("uid").unwrap_or("");
    let file = files::get(app, uid, owner.as_deref()).await?;
    // Without an account, whoever names an owner has to be here on a share.
    let is_visitor = request.user.is_none() && owner.is_some();
    let Some(file) = file.filter(|file| !is_visitor || shares::is_shared(file)) else {
        return Ok(success(false));
    };
    let file = sidecar::with_subtitles(app.config, sidecar::with_chapters(app.config, files::with_chat(file))).await;
    Ok(Response::json(json!({"success": true, "file": sidecar::with_transcript(app.config, file)})))
}

/// What a list is asked for, by the names the body and the feed's address use.
pub fn listing(asked: &Value) -> files::Listing {
    let categories = asked.list("category_filter_uids").iter().filter_map(Value::as_str);
    files::Listing {
        sort: asked.field("sort").and_then(files::sort_from),
        range: asked.field("range").and_then(files::range_from),
        search: asked.field("text_search").filter(|text| js::truthy(text)).map(js::to_text),
        kind: asked.text("file_type_filter").map(String::from),
        favorites: asked.is_truthy("favorite_filter"),
        watch_later: asked.is_truthy("watch_later_filter"),
        subscription: asked.text("sub_id").map(String::from),
        categories: categories.filter(|uid| !uid.is_empty()).map(String::from).collect(),
    }
}

async fn all_files(app: &'static App, request: Request) -> Result<Response> {
    let asked = request.body()?;
    let (mut files, count) = files::list(app, &listing(asked), request.library_uid()).await?;
    if asked.is_true("include_chapters") {
        files = files::with_chapters(app, files);
    }
    Ok(Response::json(json!({"files": files, "file_count": count})))
}

async fn library_hash(app: &'static App, _: Request) -> Result<Response> {
    Ok(Response::json(json!({"hash": hash::compute(app).await?})).uncached())
}

/// What the dialog about a video can change. The record also says whose it is and where, which
/// no client has any business rewriting: a path would point it at somebody else's media.
const EDITABLE: [&str; 16] = [
    "title",
    "uploader",
    "url",
    "upload_date",
    "description",
    "view_count",
    "local_view_count",
    "height",
    "abr",
    "size",
    "isAudio",
    "favorite",
    "watch_later",
    "category",
    "thumbnailURL",
    "thumbnailPath",
];

async fn update_file(app: &'static App, request: Request) -> Result<Response> {
    let refuse = |error: &str| Ok(Response::refusal(200, error));
    let body = request.body()?;
    let uid = body.text("uid").unwrap_or("");
    let Some(asked) = body.field("change_obj").and_then(Value::as_object) else {
        return refuse("No changes provided");
    };
    let changes: Map<String, Value> =
        EDITABLE.iter().filter_map(|name| Some((name.to_string(), asked.get(*name)?.clone()))).collect();
    if let Some(path) = changes.get("thumbnailPath")
        && !path.as_str().is_some_and(|path| paths::is_inside(app.config, path, request.user_uid()))
    {
        log::error(format!(
            "Refusing to set thumbnailPath on file {} to a path outside the caller's media folders.",
            log::quote(uid)
        ));
        return refuse("thumbnailPath must be inside a configured media folder");
    }
    if changes.is_empty() {
        return refuse("No editable changes provided");
    }
    if files::update(app, uid, changes.into(), request.user_uid()).await? {
        Ok(success(true))
    } else {
        refuse("File could not be found")
    }
}

async fn delete_file(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let uid = body.text("uid").unwrap_or("");
    let deleted = delete::by_uid(app, uid, body.is_truthy("blacklistMode"), request.user_uid()).await?;
    Ok(Response::json(deleted.into()))
}

async fn delete_all_files(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let owner = request.user_uid();
    let mut filter = scoped(app, Filter::all(), owner);
    if let Some(text) = body.field("text_search").filter(|text| js::truthy(text)) {
        filter = files::titled(filter, &js::to_text(text));
    }
    let found = app.db.find("files", &files::of_kind(filter, body.text("file_type_filter"))).await?;
    let uids: Vec<Value> = found.iter().map(|file| file.value("uid")).collect();
    let (deleted, _) = delete::many(app, &uids, owner).await?;
    playlists::refresh_audio_only(app, &uids).await?;
    Ok(Response::json(json!({"file_count": found.len(), "delete_count": deleted})))
}

/// Counts a view. The player does this for a shared video too, where nobody is signed in. Then
/// what it names has to be shared: both uids are in ordinary addresses, and prove nothing.
async fn count_view(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let uid = body.text("file_uid").unwrap_or("");
    let subscription = body.text("sub_id");
    let is_owner = request.user.is_some() || !app.config.multi_user();
    let file = if is_owner {
        files::requested(app, Some(uid), request.user_uid(), subscription).await?
    } else {
        let Some(owner) = body.filled("uuid") else { return Ok(Response::status(401)) };
        match body.filled("playlist_id") {
            Some(playlist) => {
                let playlist = playlists::get(app, playlist, Some(owner), true).await?;
                let has_it = |playlist: &Value| playlist.list("uids").iter().any(|listed| listed == uid);
                match playlist.is_some_and(|playlist| has_it(&playlist)) {
                    true => files::requested(app, Some(uid), Some(owner), subscription).await?,
                    false => None,
                }
            }
            None => files::get(app, uid, Some(owner)).await?.filter(shares::is_shared),
        }
    };
    let Some(file) = file else { return Ok(Response::status(if is_owner { 404 } else { 401 })) };
    let views = js::finite(file.field("local_view_count")).unwrap_or(0.0) + 1.0;
    let changes = json!({"local_view_count": js::number(views)});
    app.db.update("files", &Filter::by("uid", uid), changes).await?;
    if is_owner {
        let seen = Filter::by("type", "download_complete").and("user_uid", request.user_uid());
        app.db.remove("notifications", &seen.and("data.file_uid", uid)).await?;
    }
    Ok(success(true))
}

async fn create_playlist(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let uids = playlists::members(body, "uids")?;
    let playlist = playlists::create(app, body.value("playlistName"), uids, request.user_uid()).await?;
    Ok(Response::json(json!({"success": playlist.is_some(), "new_playlist": playlist})))
}

async fn playlist(app: &'static App, request: Request) -> Result<Response> {
    let owner = whose(&request);
    let owner = owner.as_deref();
    let body = request.body()?;
    let playlist = playlists::get(app, body.text("playlist_id").unwrap_or(""), owner, false).await?;
    let files = match &playlist {
        Some(playlist) if body.is_truthy("include_file_metadata") => {
            files::with_chapters(app, files::by_uids(app, playlist.list("uids"), owner).await?)
        }
        _ => Vec::new(),
    };
    let without_comments = match &playlist {
        Some(playlist) => comments::are_left_out_of(app, playlist).await?,
        None => false,
    };
    let mut answer = json!({"file_objs": files, "comments_excluded": without_comments, "success": playlist.is_some()});
    if let Some(playlist) = playlist {
        answer["playlist"] = playlist;
    }
    Ok(Response::json(answer))
}

async fn all_playlists(app: &'static App, request: Request) -> Result<Response> {
    let owner = request.library_uid();
    let body = request.body()?;
    let only_audio = body.is_true("audio_only");
    let mut playlists = app.db.find("playlists", &scoped(app, Filter::all(), owner)).await?;
    if only_audio {
        playlists = playlists::only_audio(app, playlists, owner).await?;
    }
    playlists = playlists::with_covers(app, playlists, owner).await?;
    if body.is_truthy("include_categories") && !only_audio {
        playlists.extend(categories::as_playlists(app, owner).await?);
    }
    Ok(Response::json(json!({"playlists": playlists})))
}

async fn add_to_playlist(app: &'static App, request: Request) -> Result<Response> {
    let owner = request.user_uid();
    let body = request.body()?;
    let uid = body.text("file_uid").unwrap_or("");
    let playlist = playlists::get(app, body.text("playlist_id").unwrap_or(""), owner, false).await?;
    let (Some(mut playlist), Some(_)) = (playlist, files::get(app, uid, owner).await?) else {
        return Ok(success(false));
    };
    let mut uids = playlist.list("uids").to_vec();
    uids.push(uid.into());
    playlist["uids"] = uids.into();
    Ok(success(playlists::update(app, &playlist, owner).await?))
}

async fn update_playlist(app: &'static App, request: Request) -> Result<Response> {
    let playlist = request.body()?.value("playlist");
    Ok(success(playlist.is_object() && playlists::update(app, &playlist, request.user_uid()).await?))
}

async fn delete_playlist(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body()?;
    let id = body.text("playlist_id").unwrap_or("");
    Ok(Response::json(playlists::delete(app, id, body.is_true("delete_files"), request.user_uid()).await?))
}

async fn all_categories(app: &'static App, _: Request) -> Result<Response> {
    Ok(Response::json(json!({"categories": categories::all(app).await?})))
}

async fn create_category(app: &'static App, request: Request) -> Result<Response> {
    let category = categories::create(app, request.body()?.value("name")).await?;
    Ok(Response::json(json!({"new_category": category, "success": true})))
}

async fn create_default_categories(app: &'static App, _: Request) -> Result<Response> {
    let existing = categories::all(app).await?;
    if !existing.is_empty() {
        let error = "Default categories can only be added when no categories exist.";
        return Ok(Response::json(json!({"success": false, "categories": existing, "error": error})));
    }
    Ok(Response::json(json!({"success": true, "categories": categories::create_defaults(app).await?})))
}

async fn delete_category(app: &'static App, request: Request) -> Result<Response> {
    // Without a uid it is none of them, and not all.
    if let Some(uid) = request.body()?.filled("category_uid") {
        app.db.remove("categories", &Filter::by("uid", uid)).await?;
    }
    Ok(success(true))
}

async fn update_category(app: &'static App, request: Request) -> Result<Response> {
    let category = request.body()?.field("category").ok_or_else(|| Error::missing("category"))?;
    if !category.is_object() {
        return Err(Error::refused(400, "category must be a category"));
    }
    app.db.update("categories", &Filter::by("uid", category.value("uid")), category.clone()).await?;
    Ok(success(true))
}

async fn replace_categories(app: &'static App, request: Request) -> Result<Response> {
    // Read first: the ones there are go before the new ones are written.
    let categories = playlists::members(request.body()?, "categories")?;
    if !categories.iter().all(Value::is_object) {
        return Err(Error::refused(400, "categories must be a list of categories"));
    }
    app.db.remove("categories", &Filter::all()).await?;
    app.db.insert_all("categories", categories).await?;
    Ok(success(true))
}
