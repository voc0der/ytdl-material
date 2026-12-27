//! Running the server: tasks, backups, logs, notifications, and the API's description.

use super::routes;
use crate::app::App;
use crate::auth::Guard;
use crate::db::Filter;
use crate::error::Result;
use crate::http::{Request, Response, files as sending};
use crate::js::{self, Fields};
use crate::{log, tasks, update};
use http::{HeaderMap, HeaderValue, header};
use serde_json::{Value, json};
use std::fs;

routes! {
    POST "/api/getTasks" Guard::may("tasks_manager") => all_tasks;
    POST "/api/getTask" Guard::may("tasks_manager") => task;
    POST "/api/resetTasks" Guard::may("tasks_manager") => reset_tasks;
    POST "/api/runTask" Guard::may("tasks_manager") => run_task;
    POST "/api/confirmTask" Guard::may("tasks_manager") => confirm_task;
    POST "/api/updateTaskSchedule" Guard::may("tasks_manager") => set_task_schedule;
    POST "/api/dismissTaskError" Guard::may("tasks_manager") => dismiss_task_error;
    POST "/api/updateTaskData" Guard::may("tasks_manager") => set_task_data;
    POST "/api/updateTaskOptions" Guard::may("tasks_manager") => set_task_options;
    POST "/api/getDBBackups" Guard::ADMIN => backups;
    POST "/api/restoreDBBackup" Guard::ADMIN => restore_backup;

    POST "/api/restartServer" Guard::ADMIN => restart;
    POST "/api/logs" Guard::ADMIN => logs;
    POST "/api/clearAllLogs" Guard::ADMIN => clear_logs;
    GET "/api/updaterStatus" Guard::ADMIN => updater_status;
    POST "/api/updateServer" Guard::ADMIN => update_server;

    POST "/api/getNotifications" Guard::SIGNED_IN => notifications;
    POST "/api/setNotificationsToRead" Guard::SIGNED_IN => read_notifications;
    POST "/api/deleteNotification" Guard::SIGNED_IN => delete_notification;
    POST "/api/deleteAllNotifications" Guard::SIGNED_IN => delete_notifications;

    GET "/openapi.yaml" Guard::OPEN => api_description;
    GET "/docs" Guard::OPEN => docs;
    GET "/docs/*" Guard::OPEN => docs;
}

fn success(success: bool) -> Response {
    Response::json(json!({"success": success}))
}

fn task_key(request: &Request) -> Result<&str> {
    Ok(request.body()?.text("task_key").unwrap_or(""))
}

async fn all_tasks(app: &'static App, _: Request) -> Result<Response> {
    Ok(Response::json(json!({"tasks": tasks::list(app).await?})))
}

async fn task(app: &'static App, request: Request) -> Result<Response> {
    Ok(Response::json(json!({"task": tasks::get(app, task_key(&request)?).await?})))
}

async fn reset_tasks(app: &'static App, _: Request) -> Result<Response> {
    tasks::reset(app).await?;
    Ok(success(true))
}

async fn run_task(app: &'static App, request: Request) -> Result<Response> {
    Ok(success(tasks::run_for_request(app, task_key(&request)?).await?))
}

async fn confirm_task(app: &'static App, request: Request) -> Result<Response> {
    Ok(success(tasks::confirm(app, task_key(&request)?).await?))
}

async fn set_task_schedule(app: &'static App, request: Request) -> Result<Response> {
    Ok(success(tasks::set_schedule(app, task_key(&request)?, request.body()?.value("new_schedule")).await?))
}

async fn dismiss_task_error(app: &'static App, request: Request) -> Result<Response> {
    tasks::set_field(app, task_key(&request)?, "error", Value::Null).await?;
    Ok(success(true))
}

async fn set_task_data(app: &'static App, request: Request) -> Result<Response> {
    tasks::set_field(app, task_key(&request)?, "data", request.body()?.value("new_data")).await?;
    Ok(success(true))
}

async fn set_task_options(app: &'static App, request: Request) -> Result<Response> {
    Ok(success(tasks::set_options(app, task_key(&request)?, request.body()?.value("new_options")).await?))
}

async fn backups(_: &'static App, _: Request) -> Result<Response> {
    Ok(Response::json(json!({"db_backups": tasks::backups()?})))
}

async fn restore_backup(app: &'static App, request: Request) -> Result<Response> {
    let name = request.body()?.text("file_name").unwrap_or("");
    Ok(success(tasks::restore_backup(app, name).await?))
}

async fn restart(app: &'static App, _: Request) -> Result<Response> {
    log::info("Restarting server...");
    // Only the Node server looks for this. It cannot be written by a user the folder is not of, such
    // as the one a container is told to run as, which is no reason not to restart.
    let _ = fs::write("restart_general.json", "internal use only");
    // The answer to this request is still sent: a stop lets those under way finish.
    app.restart.notify_one();
    Ok(success(true))
}

const LOG: &str = "appdata/logs/combined.log";

async fn logs(_: &'static App, request: Request) -> Result<Response> {
    let lines = js::finite(request.body()?.field("lines")).filter(|lines| *lines >= 1.0);
    let text = tokio::fs::read(LOG).await.map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
    let Ok(text) = text else {
        log::error(format!("Failed to find logs file at the expected location: {LOG}"));
        return Ok(Response::json(json!({"logs": null, "success": false})));
    };
    let from = match lines {
        // The end of the last line is not the start of another.
        Some(lines) => {
            text.trim_end_matches('\n').rmatch_indices('\n').nth(lines as usize - 1).map_or(0, |(at, _)| at + 1)
        }
        None => 0,
    };
    Ok(Response::json(json!({"logs": &text[from..], "success": !text[from..].is_empty()})))
}

async fn clear_logs(_: &'static App, _: Request) -> Result<Response> {
    let cleared = [LOG, "appdata/logs/error.log"].iter().all(|path| match fs::write(path, "") {
        Ok(()) => true,
        Err(error) => {
            log::error(format!("Could not clear {path}: {error}"));
            false
        }
    });
    Ok(success(cleared))
}

async fn updater_status(app: &'static App, _: Request) -> Result<Response> {
    Ok(match app.updates.status() {
        Value::Null => Response::status(404),
        status => Response::json(status),
    })
}

async fn update_server(app: &'static App, request: Request) -> Result<Response> {
    let tag = request.body()?.field("tag").filter(|tag| js::truthy(tag)).map(js::to_text);
    update::start(app, tag);
    Ok(success(true))
}

fn own_notifications(app: &App, request: &Request) -> Filter {
    // Without accounts they belong to nobody, and are found as that.
    Filter::by("user_uid", request.user_uid().filter(|_| app.config.multi_user()))
}

async fn notifications(app: &'static App, request: Request) -> Result<Response> {
    let notifications = app.db.find("notifications", &own_notifications(app, &request)).await?;
    Ok(Response::json(json!({"notifications": notifications})))
}

async fn read_notifications(app: &'static App, request: Request) -> Result<Response> {
    app.db.update_all("notifications", &own_notifications(app, &request), json!({"read": true})).await?;
    Ok(success(true))
}

async fn delete_notification(app: &'static App, request: Request) -> Result<Response> {
    let Some(uid) = request.body()?.filled("uid") else { return Ok(success(false)) };
    app.db.remove("notifications", &own_notifications(app, &request).and("uid", uid)).await?;
    Ok(success(true))
}

async fn delete_notifications(app: &'static App, request: Request) -> Result<Response> {
    app.db.remove("notifications", &own_notifications(app, &request)).await?;
    Ok(success(true))
}

async fn api_description(app: &'static App, request: Request) -> Result<Response> {
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/yaml"));
    let sent = match &app.api_description {
        Some(path) => sending::send_file(&request, path, headers).await?,
        None => None,
    };
    Ok(sent.unwrap_or_else(|| Response::status(404)))
}

async fn docs(app: &'static App, _: Request) -> Result<Response> {
    if app.api_description.is_none() {
        return Ok(Response::status(404));
    }
    Ok(Response::html(include_str!("../../data/docs.html")))
}
