//! The tasks page.

use crate::harness::{App, Sample, each, list, text};
use chrono::{DateTime, Datelike, Local, TimeZone, Timelike, Weekday};
use serde_json::{Value, json};
use std::fs;
use std::thread::sleep;
use std::time::Duration;

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

struct Tasks(App);

impl Tasks {
    fn post(&self, route: &str, body: Value) -> Value {
        self.0.post(route).json(body).ok()
    }

    fn run(&self, key: &str) -> Value {
        self.post("/api/runTask", json!({"task_key": key}))
    }

    fn task(&self, key: &str) -> Value {
        self.post("/api/getTask", json!({"task_key": key}))["task"].take()
    }

    fn schedule(&self, key: &str, schedule: Value) -> Value {
        self.post("/api/updateTaskSchedule", json!({"task_key": key, "new_schedule": schedule}))
    }
}

#[test]
fn running_one_does_not_change_the_order_they_are_in() {
    let tasks = Tasks(App::start());
    let keys = || each(&tasks.post("/api/getTasks", json!({}))["tasks"], "key");

    let before = keys();
    assert!(before.len() > 5, "{before:?}");
    assert!(before.is_sorted(), "{before:?}");
    tasks.run("delete_expired_links");
    assert_eq!(keys(), before);
}

#[test]
fn one_that_acts_by_itself_and_finds_nothing_leaves_the_server_up() {
    let tasks = Tasks(App::start());
    // No age to delete older files than, so the run finds nothing.
    let options = json!({"auto_confirm": true, "blacklist_files": false, "blacklist_subscription_files": false, "threshold_days": ""});
    tasks.post("/api/updateTaskOptions", json!({"task_key": "delete_old_files", "new_options": options}));

    assert_eq!(tasks.run("delete_old_files")["success"], true);

    let task = tasks.task("delete_old_files");
    assert_eq!(task["confirming"], false);
    assert!(text(&task["error"]).contains("no limit was set"), "{task}");
}

#[test]
fn what_a_run_found_is_removed_once_it_is_confirmed() {
    let tasks = Tasks(App::prepared(&[], |root| {
        root.add_sample("video", Sample::Video, "clip", json!({}));
    }));
    let videos = || tasks.0.get("/api/getMp4s").ok()["mp4s"].take();
    tasks.run("missing_db_records");
    let uid = videos()[0]["uid"].take();
    fs::remove_file(tasks.0.root.at("video/clip.mp4")).unwrap();

    tasks.run("missing_files_check");
    assert_eq!(tasks.task("missing_files_check")["data"], json!({"uids": [uid]}));

    assert_eq!(tasks.post("/api/confirmTask", json!({"task_key": "missing_files_check"}))["success"], true);
    assert_eq!(videos(), json!([]));
    assert_eq!(tasks.task("missing_files_check")["data"], Value::Null);
}

#[test]
fn one_whose_confirmation_failed_can_run_again() {
    let tasks = Tasks(App::start());
    // Findings that cannot be acted on.
    tasks.post("/api/updateTaskData", json!({"task_key": "duplicate_files_check", "new_data": {"uids": null}}));

    assert_eq!(tasks.post("/api/confirmTask", json!({"task_key": "duplicate_files_check"}))["success"], false);

    let task = tasks.task("duplicate_files_check");
    assert_eq!(task["confirming"], false);
    assert!(!text(&task["error"]).is_empty());
    assert_eq!(tasks.run("duplicate_files_check")["success"], true);
}

#[test]
fn one_that_does_not_exist_is_refused() {
    let tasks = Tasks(App::start());

    for route in ["/api/runTask", "/api/confirmTask"] {
        assert_eq!(tasks.post(route, json!({"task_key": "no_such_task"})), json!({"success": false}), "{route}");
    }
    assert_eq!(tasks.schedule("no_such_task", Value::Null), json!({"success": false}));
}

#[test]
fn a_time_that_has_gone_by_does_not_replace_a_schedule() {
    let tasks = Tasks(App::start());
    let daily = json!({"type": "recurring", "data": {"hour": 3, "minute": 30}});
    tasks.schedule("backup_local_db", daily.clone());

    let past = json!({"type": "timestamp", "data": {"timestamp": now() - 60 * 60 * 1000}});
    assert_eq!(tasks.schedule("backup_local_db", past), json!({"success": false}));

    let task = tasks.task("backup_local_db");
    assert_eq!(task["schedule"], daily);
    assert!(task["next_invocation"].as_i64().unwrap() > now());
}

#[test]
fn a_restore_runs_the_schedules_it_brings_back_and_only_those() {
    let tasks = Tasks(App::start());
    let at = |hour: u32, minute: u32| json!({"type": "recurring", "data": {"hour": hour, "minute": minute}});
    tasks.schedule("missing_files_check", at(4, 30));
    tasks.schedule("duplicate_files_check", at(5, 0));
    tasks.run("backup_local_db");
    let backups = tasks.post("/api/getDBBackups", json!({}));
    let replaced = now() + 60 * 60 * 1000;
    tasks.schedule("missing_files_check", Value::Null);
    tasks.schedule("duplicate_files_check", json!({"type": "timestamp", "data": {"timestamp": replaced}}));

    let restored = tasks.post("/api/restoreDBBackup", json!({"file_name": backups["db_backups"][0]["name"]}));
    assert_eq!(restored["success"], true);

    let missing = tasks.task("missing_files_check");
    assert_eq!(missing["schedule"], at(4, 30));
    assert!(missing["next_invocation"].as_i64().unwrap() > now());
    // What runs next is the restored 05:00, not the single run that it replaced.
    let next = tasks.task("duplicate_files_check")["next_invocation"].as_i64().unwrap();
    assert_ne!(next, replaced);
    let next = Local.timestamp_millis_opt(next).unwrap();
    assert_eq!((next.hour(), next.minute()), (5, 0));
}

#[test]
fn every_backup_is_listed() {
    let tasks = Tasks(App::start());
    // One taken on the second exactly has a dot fewer in its name than the rest.
    for name in ["local_db.json.1700000000.bak", "remote_db.json.1700000100.25.bak", "local_db.json.bak", "notes.bak"] {
        tasks.0.root.write(&format!("appdata/db_backup/{name}"), "{}");
    }

    let backups = tasks.post("/api/getDBBackups", json!({}));

    let backup =
        |backup: &Value| (text(&backup["name"]), backup["timestamp"].as_i64().unwrap(), text(&backup["source"]));
    let expected = [
        ("remote_db.json.1700000100.25.bak".into(), 1700000100, "remote".into()),
        ("local_db.json.1700000000.bak".into(), 1700000000, "local".into()),
    ];
    assert_eq!(list(&backups["db_backups"]).iter().map(backup).collect::<Vec<_>>(), expected);
}

#[test]
fn a_reset_stops_the_schedules_it_removes() {
    let tasks = Tasks(App::start());
    tasks.schedule("subscriptions_check", json!({"type": "timestamp", "data": {"timestamp": now() + 1500}}));
    tasks.post("/api/resetTasks", json!({}));

    sleep(Duration::from_millis(2500));

    let task = tasks.task("subscriptions_check");
    assert_eq!(task["last_ran"], Value::Null, "the check ran at the time that the reset removed");
    assert_eq!(task["schedule"]["type"], "recurring");
}

/// When a schedule runs the next time, as it is shown.
fn next_run(task: &Value) -> DateTime<Local> {
    let next = &task["next_invocation"];
    let time = next.as_i64().and_then(DateTime::from_timestamp_millis);
    time.or_else(|| next.as_str()?.parse().ok()).unwrap_or_else(|| panic!("{task}")).with_timezone(&Local)
}

#[test]
fn the_list_has_every_task_and_when_the_scheduled_ones_run() {
    let tasks = Tasks(App::start());
    let listed = tasks.post("/api/getTasks", json!({}))["tasks"].take();
    let task = |key: &str| list(&listed).iter().find(|task| task["key"] == key).unwrap_or_else(|| panic!("no {key}"));
    for key in ["backup_local_db", "missing_files_check", "youtubedl_update_check"] {
        task(key);
    }

    // By default for the coming midnight.
    let next = next_run(task("subscriptions_check"));
    assert!(next > Local::now());
    assert_eq!((next.hour(), next.minute()), (0, 0));
    assert_eq!(task("missing_db_records").get("next_invocation"), None);
}

#[test]
fn one_can_run_every_week_once_or_not_at_all() {
    let tasks = Tasks(App::start());

    // Days count from Monday, so 3 is Thursday.
    let weekly = json!({"type": "recurring", "data": {"dayOfWeek": [3], "hour": 4, "minute": 30}});
    tasks.schedule("missing_files_check", weekly);
    let next = next_run(&tasks.task("missing_files_check"));
    assert_eq!((next.weekday(), next.hour(), next.minute()), (Weekday::Thu, 4, 30));
    assert!(next > Local::now() && next <= Local::now() + chrono::Duration::days(7) + chrono::Duration::hours(1));

    let time = (now() / 1000 + 24 * 60 * 60) * 1000;
    tasks.schedule("duplicate_files_check", json!({"type": "timestamp", "data": {"timestamp": time}}));
    assert_eq!(tasks.task("duplicate_files_check")["next_invocation"], time);

    tasks.schedule("missing_files_check", Value::Null);
    let task = tasks.task("missing_files_check");
    assert_eq!((&task["schedule"], task.get("next_invocation")), (&Value::Null, None));

    // When it runs next is worked out and not kept. Any write saves the whole database.
    tasks.post("/api/dismissTaskError", json!({"task_key": "duplicate_files_check"}));
    let kept = tasks.0.database();
    assert!(list(&kept["tasks"]).iter().all(|task| task.get("next_invocation").is_none()));
}

#[test]
fn one_runs_by_itself_when_its_time_has_come() {
    let tasks = Tasks(App::prepared(&[], |root| {
        root.add_sample("video", Sample::Video, "clip", json!({}));
    }));
    let soon = json!({"type": "timestamp", "data": {"timestamp": now() + 300}});
    assert_eq!(tasks.schedule("missing_db_records", soon)["success"], true);
    tasks.0.wait("it has run", || tasks.task("missing_db_records")["last_ran"].is_number());
    tasks.0.wait("it has ended", || tasks.task("missing_db_records")["running"] == false);
    // It was to run once.
    assert_eq!(tasks.task("missing_db_records")["schedule"], Value::Null);
    assert_eq!(list(&tasks.0.get("/api/getMp4s").ok()["mp4s"]).len(), 1);
}

#[test]
fn each_keeps_its_options_and_what_it_found_until_all_are_reset() {
    let tasks = Tasks(App::start());
    let options = json!({"threshold_days": 30, "auto_confirm": true});
    let data = json!({"files_to_remove": []});
    tasks.post("/api/updateTaskOptions", json!({"task_key": "delete_old_files", "new_options": options}));
    tasks.post("/api/updateTaskData", json!({"task_key": "delete_old_files", "new_data": data}));
    tasks.post("/api/dismissTaskError", json!({"task_key": "delete_old_files"}));

    let task = tasks.task("delete_old_files");
    assert_eq!((&task["options"], &task["data"], &task["error"]), (&options, &data, &Value::Null));
    assert_eq!(tasks.task("no_such_task"), Value::Null);

    tasks.post("/api/resetTasks", json!({}));
    assert_ne!(tasks.task("delete_old_files")["options"], options);
    assert!(each(&tasks.post("/api/getTasks", json!({}))["tasks"], "key").contains(&"backup_local_db".to_owned()));
}

#[test]
fn a_start_takes_up_the_schedules_there_are() {
    let (_, root) = App::start().stop();
    let mut database = root.read_json("appdata/local_db.json");
    let gone_by = json!({"type": "timestamp", "data": {"timestamp": now() - 1000}});
    for task in database["tasks"].as_array_mut().unwrap() {
        task["schedule"] = match text(&task["key"]).as_str() {
            "backup_local_db" => gone_by.clone(),
            "missing_files_check" => json!({"type": "now and then"}),
            _ => Value::Null,
        };
    }
    root.write_json("appdata/local_db.json", &database);
    let app = App::start_in(root, &[("ytdl_logger_level", "debug")]).unwrap_or_else(|error| panic!("{error}"));
    app.logged("Failed to schedule job 'missing_files_check'");
    app.logged("as it is not scheduled.");
    let tasks = Tasks(app);
    assert_eq!(tasks.task("backup_local_db")["schedule"], Value::Null);
    // It found nothing that could be confirmed.
    assert_eq!(tasks.post("/api/confirmTask", json!({"task_key": "missing_files_check"})), json!({"success": false}));

    let soon = json!({"type": "timestamp", "data": {"timestamp": now() + 1500}});
    assert_eq!(tasks.schedule("backup_local_db", soon)["success"], true);
    tasks.0.break_database();
    tasks.0.logged("Scheduled task 'backup_local_db' failed");
    tasks.0.repair_database();
}
