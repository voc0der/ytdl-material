//! Downloads: what is asked for is put in a queue, looked up and then fetched.

pub mod args;
mod batch;
pub mod choices;
pub mod create;
pub mod errors;
mod fetch;
mod flat;
pub mod info;
mod list;
mod playlist;
mod progress;
pub mod queue;
mod size;

pub use flat::{list_flat, search};
pub use info::{look_up, look_up_within};
pub use list::{get, list};

/// Where the queue is kept.
pub const TABLE: &str = "download_queue";
