//! How a check of a subscription goes, or how the last one went.

use crate::js::{self, Fields};
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Phase {
    Idle,
    /// In line for its turn, which is shown but never saved.
    Waiting,
    Collecting,
    Queueing,
    /// Over, with downloads of what it found.
    Queued,
    Complete,
    Cancelled,
    Error,
}

const PHASES: [(Phase, &str); 8] = [
    (Phase::Idle, "idle"),
    (Phase::Waiting, "waiting"),
    (Phase::Collecting, "collecting"),
    (Phase::Queueing, "queueing"),
    (Phase::Queued, "queued"),
    (Phase::Complete, "complete"),
    (Phase::Cancelled, "cancelled"),
    (Phase::Error, "error"),
];

impl Phase {
    fn named(name: &str) -> Option<Self> {
        PHASES.iter().find(|(_, known)| *known == name).map(|(phase, _)| *phase)
    }

    fn name(self) -> &'static str {
        PHASES.iter().find(|(phase, _)| *phase == self).map_or("", |(_, name)| name)
    }
}

/// Times are in milliseconds. What is None was never known, and a time of zero never was.
#[derive(Clone, PartialEq, Debug)]
pub struct Status {
    pub active: bool,
    pub phase: Phase,
    pub discovered: i64,
    pub total: Option<i64>,
    pub new_items: Option<i64>,
    pub queued: i64,
    pub skipped: i64,
    pub latest: Option<String>,
    pub started_at: Option<i64>,
    pub updated_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub error: Option<String>,
}

/// A count as it is stored. `Number(null)` is 0, which is what a stored null has always become.
fn count(value: Option<&Value>) -> Option<i64> {
    let number = js::to_number(value?);
    number.is_finite().then(|| number.floor().max(0.0) as i64)
}

fn filled(text: Option<&str>) -> Option<String> {
    text.map(js::trim).filter(|text| !text.is_empty()).map(String::from)
}

impl Status {
    /// Reads what is stored, with everything in it that should be.
    pub fn read(stored: Option<&Value>) -> Self {
        let empty = json!({});
        let stored = stored.filter(|status| status.is_object()).unwrap_or(&empty);
        let active = stored.is_true("active");
        let phase = stored.text("phase").and_then(Phase::named);
        Self {
            active,
            phase: phase.unwrap_or(if active { Phase::Collecting } else { Phase::Idle }),
            discovered: count(stored.field("discovered_count")).unwrap_or(0),
            total: count(stored.field("total_count")),
            new_items: count(stored.field("new_items_count")),
            queued: count(stored.field("queued_count")).unwrap_or(0),
            skipped: count(stored.field("skipped_count")).unwrap_or(0),
            latest: filled(stored.text("latest_item_title")),
            started_at: count(stored.field("started_at")),
            updated_at: count(stored.field("updated_at")),
            completed_at: count(stored.field("completed_at")),
            error: filled(stored.text("error")),
        }
    }

    pub fn json(&self) -> Value {
        json!({
            "active": self.active,
            "phase": self.phase.name(),
            "discovered_count": self.discovered,
            "total_count": self.total,
            "new_items_count": self.new_items,
            "queued_count": self.queued,
            "skipped_count": self.skipped,
            "latest_item_title": self.latest,
            "started_at": self.started_at,
            "updated_at": self.updated_at,
            "completed_at": self.completed_at,
            "error": self.error,
        })
    }

    /// That of a check that begins now.
    pub fn beginning() -> Self {
        let now = js::now_ms();
        Self {
            active: true,
            phase: Phase::Collecting,
            total: Some(0),
            new_items: Some(0),
            started_at: Some(now),
            updated_at: Some(now),
            completed_at: Some(0),
            ..Self::read(None)
        }
    }

    /// That of a check still in line. When the last one was stays, and what it found does not.
    pub fn waiting(self) -> Self {
        let (updated_at, completed_at) = (Some(self.updated_at.unwrap_or(0)), Some(self.completed_at.unwrap_or(0)));
        Self { active: true, phase: Phase::Waiting, updated_at, completed_at, ..Self::read(None) }
    }

    pub fn end(&mut self, phase: Phase) {
        self.active = false;
        self.phase = phase;
        self.completed_at = Some(js::now_ms());
    }

    /// That of a check that was under way when the server stopped, which is over.
    pub fn interrupted(mut self) -> Self {
        if self.active {
            self.end(Phase::Cancelled);
        }
        self
    }

    /// Nothing is left to come of a check once every video it found was passed over.
    pub fn settle(&mut self, unfinished: usize) {
        if self.phase == Phase::Queued && unfinished == 0 && self.skipped >= self.queued {
            self.phase = Phase::Complete;
            if self.completed_at.unwrap_or(0) == 0 {
                self.completed_at = Some(js::now_ms());
            }
        }
    }

    /// Takes out downloads that turned out not to be wanted, of which so many are left.
    pub fn leave_out(&mut self, count: i64, unfinished: usize) {
        self.queued = (self.queued - count).max(0);
        self.new_items = self.new_items.map(|items| (items - count).max(0));
        self.skipped += count;
        self.settle(unfinished);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_check_whose_videos_were_all_passed_over_is_complete() {
        for (stored, ended) in [(json!(1234), Some(1234)), (Value::Null, None)] {
            let queued = json!({"phase": "queued", "queued_count": 2, "skipped_count": 2, "completed_at": stored});
            let mut status = Status::read(Some(&queued));
            status.settle(1);
            assert_eq!(status.phase, Phase::Queued);
            status.settle(0);
            assert_eq!(status.phase, Phase::Complete);
            assert!(status.completed_at.is_some_and(|at| ended.is_none_or(|ended| at == ended)));
        }
    }

    #[test]
    fn what_is_stored_reads_as_it_always_has() {
        let stored =
            json!({"active": true, "phase": "x", "discovered_count": 3.7, "total_count": "9", "started_at": null});
        let status = Status::read(Some(&stored));
        assert_eq!((status.phase, status.discovered, status.total), (Phase::Collecting, 3, Some(9)));
        assert_eq!((status.started_at, status.completed_at), (Some(0), None));
        assert_eq!(status.clone().interrupted().json()["phase"], "cancelled");
        let idle = Status::read(None);
        assert_eq!(idle.clone().interrupted(), idle);
        assert_eq!((idle.json()["phase"].clone(), idle.json()["total_count"].clone()), ("idle".into(), Value::Null));
        assert_eq!(Status::read(Some(&status.json())).json(), {
            let mut again = status.json();
            // A null that is stored is read as a zero.
            for name in ["new_items_count", "updated_at", "completed_at"] {
                again[name] = 0.into();
            }
            again
        });
    }

    #[test]
    fn a_check_in_line_forgets_what_the_last_one_found() {
        let last = json!({"phase": "queued", "queued_count": 3, "completed_at": 5, "updated_at": 6, "started_at": 4});
        let waiting = Status::read(Some(&last)).waiting().json();
        assert_eq!(
            (&waiting["phase"], &waiting["active"], &waiting["queued_count"]),
            (&json!("waiting"), &json!(true), &json!(0))
        );
        assert_eq!((&waiting["completed_at"], &waiting["started_at"]), (&json!(5), &json!(null)));
    }

    #[test]
    fn a_check_is_complete_once_all_it_found_was_passed_over() {
        let mut status = Status { phase: Phase::Queued, queued: 2, new_items: Some(2), ..Status::read(None) };
        status.skipped = 1;
        status.settle(0);
        assert_eq!(status.phase, Phase::Queued);
        status.leave_out(1, 1);
        assert_eq!((status.phase, status.queued, status.new_items, status.skipped), (Phase::Queued, 1, Some(1), 2));
        status.settle(0);
        assert_eq!(status.phase, Phase::Complete);
    }
}
