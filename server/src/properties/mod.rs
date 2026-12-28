//! What has to hold for whatever a request or a stored record says, tried on generated inputs.
//!
//! With the other tests each property is tried on the same inputs every time, so a change cannot
//! fail on one that an earlier run happened not to draw. FUZZ_SECONDS tries each for that long on
//! new ones instead, which dev/fuzz/run.sh does. A failure shows the smallest input it was found
//! to fail with: add that to the examples of the property together with the fix.

mod arguments;
mod files;
mod requests;

use proptest::strategy::Strategy;
use proptest::test_runner::{Config, RngAlgorithm, TestCaseResult, TestRng, TestRunner};
use std::fmt::Debug;
use std::time::{Duration, Instant};

const CASES: u32 = 512;

fn check<S: Strategy>(inputs: S, property: impl Fn(S::Value) -> TestCaseResult)
where
    S::Value: Debug,
{
    let config = Config { cases: CASES, failure_persistence: None, ..Config::default() };
    let run = |mut runner: TestRunner| runner.run(&inputs, &property).unwrap_or_else(|failed| panic!("{failed}"));
    match std::env::var("FUZZ_SECONDS") {
        Ok(seconds) => {
            let limit = Duration::from_secs(seconds.parse().expect("FUZZ_SECONDS is a number"));
            let started = Instant::now();
            while started.elapsed() < limit {
                run(TestRunner::new(config.clone()));
            }
        }
        Err(_) => run(TestRunner::new_with_rng(config, TestRng::deterministic_rng(RngAlgorithm::ChaCha))),
    }
}

/// Tries the inputs that a property was once found to fail with.
fn examples<T: Clone + Debug>(inputs: impl IntoIterator<Item = T>, property: impl Fn(T) -> TestCaseResult) {
    for input in inputs {
        property(input.clone()).unwrap_or_else(|failed| panic!("{failed}: {input:?}"));
    }
}

/// A string of some of these characters.
fn made_of(characters: &'static str, most: usize) -> impl Strategy<Value = String> {
    let character = proptest::sample::select(characters.chars().collect::<Vec<_>>());
    proptest::collection::vec(character, 0..=most).prop_map(String::from_iter)
}
