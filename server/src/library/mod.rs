//! What the library holds: files and the records that go with them.

pub mod archive;
pub mod burn;
pub mod categories;
pub mod chat;
pub mod clips;
pub mod comments;
pub mod conversion;
pub mod copies;
pub mod covers;
pub mod delete;
pub mod duplicates;
pub mod files;
pub mod folders;
pub mod hash;
pub mod import;
pub mod misnamed;
pub mod playback;
pub mod playlists;
pub mod rebuild;
pub mod shares;
pub mod snips;
pub mod source;
pub mod streams;
pub mod trickplay;

use crate::app::App;
use crate::db::Filter;

/// Keeps a lookup to one account's records. Without an account, or in single-user mode, it finds
/// everybody's.
pub fn owned(app: &App, filter: Filter, owner: Option<&str>) -> Filter {
    match owner.filter(|_| app.config.multi_user()) {
        Some(owner) => filter.and("user_uid", owner),
        None => filter,
    }
}

/// The same for what a request asks for itself: in multi-user mode, records without an owner are
/// all that a caller without an account gets.
pub fn scoped(app: &App, filter: Filter, owner: Option<&str>) -> Filter {
    if app.config.multi_user() { filter.and("user_uid", owner) } else { filter }
}
