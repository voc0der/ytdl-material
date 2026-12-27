//! The servers that write transcripts, and transcripts of one file.

use super::downloads::success;
use super::routes;
use crate::app::App;
use crate::auth::Guard;
use crate::error::Result;
use crate::http::{Request, Response};
use crate::js::{self, Fields};
use crate::library::files;
use crate::{ai, log};
use serde_json::{Value, json};

routes! {
    POST "/api/setAIServer" Guard::ADMIN => set_server;
    POST "/api/getAIModels" Guard::ADMIN => models;
    POST "/api/getWhisperInfo" Guard::ADMIN => whisper;

    POST "/api/transcribeFile" Guard::may("tasks_manager") => transcribe;
    POST "/api/getTranscriptionStatus" Guard::may("tasks_manager") => status;
}

/// Saves where the server is ahead of the other settings, for its models to be listed. A server is
/// only ever asked for what is saved.
async fn set_server(app: &'static App, request: Request) -> Result<Response> {
    let body = request.body.as_ref().unwrap_or(&Value::Null);
    let (address, key) = (js::trim(body.text("base_url").unwrap_or("")), body.text("api_key").unwrap_or(""));
    if let Err(reason) = ai::check_server(address, key) {
        return Ok(Response::refusal(400, &reason));
    }
    let settings = vec![("ytdl_ai_base_url".into(), address.into()), ("ytdl_ai_api_key".into(), key.into())];
    Ok(success(app.config.set_all(settings)))
}

async fn models(app: &'static App, _: Request) -> Result<Response> {
    Ok(match ai::models(&ai::Settings::of(app.config)).await {
        Ok(models) => {
            log::verbose(format!("Found {} model(s) on the AI server.", models.len()));
            Response::json(json!({"models": models}))
        }
        Err(error) => {
            log::warn(format!("Could not list the models on the AI server: {error}"));
            Response::refusal(400, &error.message)
        }
    })
}

async fn whisper(app: &'static App, _: Request) -> Result<Response> {
    Ok(match ai::whisper_name(app).await {
        Ok(name) => {
            log::verbose(format!("The Whisper server runs {name}."));
            Response::json(json!({"name": name}))
        }
        Err(error) => {
            log::warn(format!("Could not ask the Whisper server what it runs: {error}"));
            Response::refusal(400, &error.message)
        }
    })
}

/// The file a request names, of those that are the caller's.
async fn file(app: &App, request: &Request) -> Result<Option<Value>> {
    files::requested(app, request.body()?.text("uid"), request.user_uid(), None).await
}

fn not_found() -> Response {
    Response::refusal(200, "File could not be found")
}

async fn transcribe(app: &'static App, request: Request) -> Result<Response> {
    let Some(file) = file(app, &request).await? else { return Ok(not_found()) };
    let uid = file.text("uid").unwrap_or("").to_string();
    Ok(match ai::start(app, file).await {
        Ok(()) => success(true),
        Err(error) => {
            log::warn(format!("Could not start transcribing file {uid}: {error}"));
            Response::refusal(200, &error.message)
        }
    })
}

async fn status(app: &'static App, request: Request) -> Result<Response> {
    let Some(file) = file(app, &request).await? else { return Ok(not_found()) };
    let mut answer = json!({"success": true});
    let status = ai::status(app, file.text("uid").unwrap_or(""));
    answer.as_object_mut().expect("it was just made").extend(status.as_object().cloned().unwrap_or_default());
    Ok(Response::json(answer))
}
