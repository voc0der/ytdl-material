//! When a task runs by itself.

use crate::js::{self, Fields};
use crate::log;
use chrono::{DateTime, Local, TimeZone, Utc};
use croner::Cron;
use croner::parser::{CronParser, Seconds};
use serde_json::Value;

pub enum Schedule {
    /// A single run, at a time in milliseconds.
    Once(i64),
    /// Every time a pattern matches, in a time zone or else in the server's own.
    Repeating(Box<Cron>, Option<chrono_tz::Tz>),
}

impl Schedule {
    /// Reads a schedule as it is stored. One that can never run is refused, with the reason.
    pub fn read(key: &str, stored: &Value) -> Result<Self, String> {
        let nothing = Value::Null;
        let data = stored.field("data").unwrap_or(&nothing);
        let schedule = match stored.text("type") {
            Some("timestamp") => {
                let time = js::finite(data.field("timestamp")).ok_or("its timestamp is not a valid date")?;
                Self::Once(time as i64)
            }
            Some("recurring") => {
                // Further apart than a day has hours, it would run once a day and not say so.
                if data.field("everyHours").is_some_and(|every| js::to_number(every) > 24.0) {
                    return Err("it can be at most 24 hours apart".into());
                }
                let pattern = pattern(data);
                let parser = CronParser::builder().seconds(Seconds::Required).build();
                let cron =
                    parser.parse(&pattern).map_err(|error| format!("its pattern '{pattern}' is not one: {error}"))?;
                Self::Repeating(Box::new(cron), time_zone(key, data.filled("tz")))
            }
            _ => return Err(format!("the type '{}' is invalid", js::to_text(&stored.value("type")))),
        };
        if schedule.next().is_some() { Ok(schedule) } else { Err("its time has gone by".into()) }
    }

    /// The next run from now on, in milliseconds.
    pub fn next(&self) -> Option<i64> {
        self.next_after(Utc::now())
    }

    fn next_after(&self, now: DateTime<Utc>) -> Option<i64> {
        fn find<Zone: TimeZone>(cron: &Cron, now: DateTime<Zone>) -> Option<i64> {
            cron.find_next_occurrence(&now, false).ok().map(|next| next.timestamp_millis())
        }
        match self {
            Self::Once(time) => Some(*time).filter(|time| *time > now.timestamp_millis()),
            Self::Repeating(cron, Some(zone)) => find(cron, now.with_timezone(zone)),
            Self::Repeating(cron, None) => find(cron, now.with_timezone(&Local)),
        }
    }
}

/// A schedule is an hour, a minute and days of the week, where one that is missing means every
/// one there is. That is what cron has, but for the days: here Monday is 0, and there it is 1.
/// `everyHours` repeats it that many hours apart, lined up with the hour.
fn pattern(data: &Value) -> String {
    let field = |value: Option<&Value>| match value {
        None | Some(Value::Null) => "*".to_string(),
        Some(Value::Array(values)) if values.is_empty() => "*".to_string(),
        Some(Value::Array(values)) => values.iter().map(js::to_text).collect::<Vec<_>>().join(","),
        Some(value) => js::to_text(value),
    };
    let given = |name: &str| data.field(name).filter(|value| !value.is_null());
    let hours = match given("everyHours") {
        None => field(given("hour")),
        Some(every) => {
            let first = given("hour").map_or(0.0, js::to_number) % js::to_number(every);
            format!("{}-23/{}", js::number_to_string(first), js::to_text(every))
        }
    };
    let day = |day: &Value| js::number((js::to_number(day) + 1.0) % 7.0);
    let days = given("dayOfWeek").map(|days| match days {
        Value::Array(days) => days.iter().map(day).collect(),
        one => Value::Array(vec![day(one)]),
    });
    format!("0 {} {hours} * * {}", field(given("minute")), field(days.as_ref()))
}

/// The page sends the browser's time zone. One that is not known costs the task its zone, and
/// not its schedule.
fn time_zone(key: &str, name: Option<&str>) -> Option<chrono_tz::Tz> {
    let zone = chrono_tz::Tz::from_str_insensitive(name?).ok();
    if zone.is_none() {
        log::warn(format!(
            "Task '{key}' is scheduled with an unrecognized timezone {}. Falling back to the server's local time; \
             re-save the schedule to fix it.",
            log::quote(name?)
        ));
    }
    zone
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn read(data: Value) -> Result<Schedule, String> {
        Schedule::read("test", &json!({"type": "recurring", "data": data}))
    }

    #[test]
    fn becomes_a_pattern() {
        for (data, expected) in [
            (json!({"hour": 3, "minute": 30}), "0 30 3 * * *"),
            (json!({"minute": 5}), "0 5 * * * *"),
            (json!({"dayOfWeek": [0, 6], "hour": 4, "minute": 0}), "0 0 4 * * 1,0"),
            (json!({"dayOfWeek": 3, "hour": 4, "minute": 0}), "0 0 4 * * 4"),
            (json!({"dayOfWeek": [], "hour": null, "minute": [0, 30]}), "0 0,30 * * * *"),
            (json!({"everyHours": 6, "hour": 13, "minute": 30}), "0 30 1-23/6 * * *"),
            (json!({"everyHours": 6, "minute": 30}), "0 30 0-23/6 * * *"),
        ] {
            assert_eq!(pattern(&data), expected);
            assert!(read(data).is_ok(), "{expected}");
        }
    }

    #[test]
    fn refuses_one_that_can_never_run() {
        for data in [
            json!({"everyHours": 1.5, "hour": 3, "minute": 5}),
            json!({"everyHours": 0, "minute": 5}),
            json!({"everyHours": 25, "minute": 5}),
            json!({"everyHours": -6, "minute": 5}),
            json!({"hour": 24, "minute": 5}),
            json!({"hour": 3, "minute": 60}),
            json!({"hour": -3, "minute": 5}),
            json!({"hour": 3, "minute": "a"}),
            json!({"hour": 3, "minute": 5, "dayOfWeek": ["x"]}),
            json!({"hour": 3, "minute": ""}),
        ] {
            assert!(read(data.clone()).is_err(), "{data}");
        }
        let once = |time: Value| Schedule::read("test", &json!({"type": "timestamp", "data": {"timestamp": time}}));
        assert!(once(json!(js::now_ms() - 1)).is_err() && once(json!("soon")).is_err());
        assert!(once(json!(js::now_ms() + 60_000)).is_ok());
        assert!(
            Schedule::read("test", &json!({"type": "weekly"})).is_err() && Schedule::read("test", &json!(5)).is_err()
        );
    }

    /// Schedules saved by releases before 1.5.0 run when they did there: each expected time is that of
    /// the library those used.
    #[test]
    fn runs_when_it_should_as_the_clocks_change() {
        for (zone, data, from, expected) in [
            (
                "America/New_York",
                json!({"hour": 2, "minute": 30}),
                "2026-03-07T12:00:00Z",
                ["2026-03-08T07:00:00Z", "2026-03-09T06:30:00Z", "2026-03-10T06:30:00Z", "2026-03-11T06:30:00Z"],
            ),
            (
                "america/new_york",
                json!({"hour": 1, "minute": 30}),
                "2026-10-31T12:00:00Z",
                ["2026-11-01T05:30:00Z", "2026-11-02T06:30:00Z", "2026-11-03T06:30:00Z", "2026-11-04T06:30:00Z"],
            ),
            (
                "America/New_York",
                json!({"everyHours": 6, "minute": 0}),
                "2026-03-08T00:00:00Z",
                ["2026-03-08T05:00:00Z", "2026-03-08T10:00:00Z", "2026-03-08T16:00:00Z", "2026-03-08T22:00:00Z"],
            ),
            (
                "America/New_York",
                json!({"everyHours": 1, "minute": 0}),
                "2026-11-01T04:30:00Z",
                ["2026-11-01T05:00:00Z", "2026-11-01T06:00:00Z", "2026-11-01T07:00:00Z", "2026-11-01T08:00:00Z"],
            ),
            (
                "Europe/London",
                json!({"everyHours": 6, "hour": 13, "minute": 30}),
                "2026-10-24T20:00:00Z",
                ["2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z", "2026-10-25T07:30:00Z", "2026-10-25T13:30:00Z"],
            ),
        ] {
            let mut data = data;
            data["tz"] = zone.into();
            let schedule = read(data.clone()).unwrap();
            let mut at: DateTime<Utc> = from.parse().unwrap();
            for expected in expected {
                at = DateTime::from_timestamp_millis(schedule.next_after(at).unwrap()).unwrap();
                assert_eq!(at, expected.parse::<DateTime<Utc>>().unwrap(), "{zone} {data}");
            }
        }
    }

    #[test]
    fn an_unknown_zone_costs_only_the_zone() {
        assert!(matches!(read(json!({"hour": 3, "minute": 0, "tz": "Mars/Base"})), Ok(Schedule::Repeating(_, None))));
    }
}
