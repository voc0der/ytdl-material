//! Subscriptions: channels and playlists whose new videos are downloaded by themselves.
//!
//! What a check is doing is only in memory. The record says how the last one went.

pub mod arguments;
mod channel;
mod check;
mod dates;
mod filters;
mod line;
pub mod manage;
mod moving;
mod recent;
mod source;
mod status;
mod view;

pub use line::{Checks, check_all, count_skipped};
pub use manage::{
    cancel, check_now, drop_archived, redownload, stop_all_of, subscribe, unsubscribe, update, write_metadata,
};
pub use source::artwork_path;
pub use view::{artwork, checks, get, summaries};

use crate::app::App;
use crate::db::{Filter, Test};
use crate::error::{Error, Result};
use crate::js::Fields;
use crate::library::owned;
use crate::tasks;
use crate::ytdlp::Stopped;
use serde_json::{Value, json};
use status::Status;

const TABLE: &str = "subscriptions";

/// Why a check did not get to its end.
pub enum Halt {
    Stopped,
    Failed(Error),
}

impl From<Stopped> for Halt {
    fn from(_: Stopped) -> Self {
        Self::Stopped
    }
}

impl<T: Into<Error>> From<T> for Halt {
    fn from(error: T) -> Self {
        Self::Failed(error.into())
    }
}

/// Every subscription. In multi-user mode those without an owner are left over from before it.
async fn all(app: &App) -> Result<Vec<Value>> {
    let filter = if app.config.multi_user() { Filter::all().when("user_uid", Test::Present) } else { Filter::all() };
    app.db.find(TABLE, &filter).await
}

/// A subscription, when it is the caller's.
async fn find(app: &App, id: &str, owner: Option<&str>) -> Result<Option<Value>> {
    if id.is_empty() {
        return Ok(None);
    }
    app.db.get(TABLE, &owned(app, Filter::by("id", id), owner)).await
}

/// Ends the checks that the last shutdown cut off, and has all subscriptions checked, as the
/// scheduled check may have been missed.
pub async fn start(app: &'static App) -> Result<()> {
    line::watch_limit(app);
    if !app.config.is_on("ytdl_allow_subscriptions") {
        return Ok(());
    }
    for subscription in all(app).await? {
        write_metadata(app, &subscription);
        let status = Status::read(subscription.field("refresh_status"));
        if status.active || subscription.is_truthy("downloading") || subscription.is_truthy("child_process") {
            let changes = json!({
                "downloading": false,
                "child_process": null,
                "refresh_status": status.interrupted().json(),
            });
            app.db.update(TABLE, &Filter::by("id", subscription.value("id")), changes).await?;
        }
    }
    tasks::run_at_start(app, "subscriptions_check").await
}
