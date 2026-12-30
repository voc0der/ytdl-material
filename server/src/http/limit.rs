//! Rate limits: so many requests from an address in a window that starts with its first one.
//! They are counted in Redis when there is one, for all servers that use it, and otherwise in
//! memory.

use super::{Request, Response};
use crate::js;
use crate::redis::Redis;
use http::HeaderMap;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr};
use std::sync::{Arc, Mutex};

/// Fetched repeatedly to render a single page, so they cannot be limited without breaking
/// ordinary browsing. The Telegram webhook is not here: it is a write.
const PUBLIC_PREFIXES: [&str; 5] =
    ["/api/stream", "/api/thumbnail/", "/api/trickplay", "/api/subscriptionArtwork/", "/api/rss"];

/// Read-only calls the interface makes constantly. '/api/get' covers every listing route.
const API_EXEMPT_PREFIXES: [&str; 6] = [
    "/api/auth/jwtAuth",
    "/api/auth/adminExists",
    "/api/get",
    "/api/versionInfo",
    "/api/updaterStatus",
    "/api/checkConcurrentStream",
];

/// Neither is a place credentials can be guessed. Everything else under /api/auth is.
const AUTH_EXEMPT_PREFIXES: [&str; 2] = ["/api/auth/jwtAuth", "/api/auth/adminExists"];

/// By prefix, on the path alone. A query that names an exempt route exempts nothing.
fn has_prefix(path: &str, prefixes: &[&str]) -> bool {
    prefixes.iter().any(|prefix| path.starts_with(prefix))
}

/// Whether requests for a path are counted for the limit on /api.
pub fn is_counted(path: &str) -> bool {
    let exempt = has_prefix(path, &PUBLIC_PREFIXES) || has_prefix(path, &API_EXEMPT_PREFIXES);
    !exempt && super::is_under(path, "/api")
}

/// Whether they are counted for the limit on signing in.
pub fn is_signing_in(path: &str) -> bool {
    super::is_under(path, "/api/auth") && !has_prefix(path, &AUTH_EXEMPT_PREFIXES)
}

/// How many addresses are remembered before those whose window is over are dropped.
const SWEEP_AT: usize = 10_000;

struct Window {
    hits: u64,
    ends: i64,
}

pub struct Limiter {
    /// What its keys in Redis start with.
    prefix: String,
    most: u64,
    window_ms: i64,
    windows: Mutex<HashMap<String, Window>>,
    redis: Arc<Redis>,
}

pub struct Hit {
    pub hits: u64,
    /// When the count starts over, in milliseconds.
    pub ends: i64,
}

impl Hit {
    pub fn seconds_left(&self) -> i64 {
        ((self.ends - js::now_ms() + 999) / 1000).max(0)
    }
}

impl Limiter {
    fn new(name: &str, most: u64, window_ms: i64, redis: &Arc<Redis>) -> Self {
        let prefix = format!("ytdl:rate-limit:{name}:");
        Self { prefix, most, window_ms, windows: Mutex::default(), redis: redis.clone() }
    }

    pub async fn hit(&self, key: &str) -> Hit {
        match self.redis.count(&format!("{}{key}", self.prefix), self.window_ms).await {
            Some((hits, left)) => Hit { hits, ends: js::now_ms() + left },
            None => self.hit_in_memory(key),
        }
    }

    fn hit_in_memory(&self, key: &str) -> Hit {
        let now = js::now_ms();
        let mut windows = self.windows.lock().expect("counting never panics");
        if windows.len() >= SWEEP_AT {
            windows.retain(|_, window| window.ends > now);
        }
        let window = windows.entry(key.to_string()).or_insert(Window { hits: 0, ends: now + self.window_ms });
        if window.ends <= now {
            *window = Window { hits: 0, ends: now + self.window_ms };
        }
        window.hits += 1;
        Hit { hits: window.hits, ends: window.ends }
    }

    pub fn is_over(&self, hit: &Hit) -> bool {
        hit.hits > self.most
    }

    pub async fn forget(&self, key: &str) {
        self.windows.lock().expect("counting never panics").remove(key);
        self.redis.forget(&format!("{}{key}", self.prefix)).await;
    }

    /// Counts a request, notes the limit in the response's headers, and says whether it is over.
    async fn count(&self, request: &Request, headers: &mut HeaderMap) -> bool {
        let hit = self.hit(&address_key(&request.ip)).await;
        let remaining = self.most.saturating_sub(hit.hits);
        let over = self.is_over(&hit);
        let mut set = |name: &'static str, value: String| {
            headers.insert(name, value.parse().expect("digits are a header value"));
        };
        set("ratelimit-policy", format!("{};w={}", self.most, self.window_ms / 1000));
        set("ratelimit-limit", self.most.to_string());
        set("ratelimit-remaining", remaining.to_string());
        set("ratelimit-reset", hit.seconds_left().to_string());
        if over {
            set("retry-after", hit.seconds_left().to_string());
        }
        over
    }
}

/// One household has a whole IPv6 block, so an address of it is not what is counted.
fn address_key(ip: &str) -> String {
    match ip.parse::<IpAddr>().map(super::ip::normalize) {
        Ok(IpAddr::V6(address)) => {
            let block = address.segments();
            let first = Ipv6Addr::from([block[0], block[1], block[2], block[3] & 0xff00, 0, 0, 0, 0]);
            format!("{first}/56")
        }
        Ok(address) => address.to_string(),
        Err(_) => ip.to_string(),
    }
}

pub struct Limits {
    pub redis: Arc<Redis>,
    api: Limiter,
    auth: Limiter,
    pub docs: Limiter,
    burn: Limiter,
    /// Each starts a yt-dlp process.
    cookie_test: Limiter,
    /// Wrong current passwords, by account.
    pub reauthentication: Limiter,
}

const MINUTE: i64 = 60 * 1000;

impl Default for Limits {
    fn default() -> Self {
        let redis = Arc::new(Redis::default());
        let limiter = |name, most, window_ms| Limiter::new(name, most, window_ms, &redis);
        Self {
            api: limiter("api", 300, MINUTE),
            auth: limiter("auth", 25, 15 * MINUTE),
            docs: limiter("docs", 120, MINUTE),
            burn: limiter("burn-links", 300, MINUTE),
            cookie_test: limiter("test-cookies", 10, MINUTE),
            reauthentication: limiter("reauthentication", 5, 15 * MINUTE),
            redis,
        }
    }
}

impl Limits {
    /// Applies the limits on /api and on signing in. Returns the refusal once one is over.
    pub async fn api(&self, request: &Request, headers: &mut HeaderMap) -> Option<Response> {
        if is_counted(&request.path)
            && let Some(refusal) = self.count_api(request, headers).await
        {
            return Some(refusal);
        }
        if !is_signing_in(&request.path) {
            return None;
        }
        let error = "Too many authentication requests. Please wait and try again.";
        self.auth.count(request, headers).await.then(|| Response::refusal(429, error))
    }

    /// The limit on /api, for a route of its own outside it.
    pub async fn count_api(&self, request: &Request, headers: &mut HeaderMap) -> Option<Response> {
        self.api.count(request, headers).await.then(too_many)
    }

    pub async fn cookie_test(&self, request: &Request, headers: &mut HeaderMap) -> Option<Response> {
        let error = "Too many cookie test requests. Please wait a minute and try again.";
        self.cookie_test.count(request, headers).await.then(|| Response::refusal(429, error))
    }

    /// The limit on links that work once, and whether it is over. Their media is not counted: a
    /// player asks for it in many parts, and one refused part way could not be opened again.
    pub async fn burn(&self, request: &Request, headers: &mut HeaderMap) -> bool {
        !request.path.starts_with("/s/burn/media/") && self.burn.count(request, headers).await
    }

    pub async fn docs(&self, request: &Request, headers: &mut HeaderMap) -> Option<Response> {
        self.docs.count(request, headers).await.then(too_many)
    }
}

fn too_many() -> Response {
    Response::html("Too many requests, please try again later.").with_status(429)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exempts_by_path_alone() {
        assert!(has_prefix("/api/getFile", &API_EXEMPT_PREFIXES));
        assert!(!has_prefix("/api/deleteFile", &API_EXEMPT_PREFIXES));
        assert!(!has_prefix("/api/auth/login", &API_EXEMPT_PREFIXES));
        assert!(!has_prefix("/api/telegramRequest", &PUBLIC_PREFIXES));
    }

    #[test]
    fn counts_a_window_at_a_time() {
        let limiter = Limiter::new("test", 2, 40, &Arc::default());
        let over = |key: &str| limiter.is_over(&limiter.hit_in_memory(key));
        assert_eq!([over("a"), over("a"), over("a"), over("b")], [false, false, true, false]);
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(!over("a"));
    }

    #[test]
    fn counts_an_ipv6_block_as_one_address() {
        assert_eq!(address_key("2001:db8:1:2ff::1"), address_key("2001:db8:1:201::2"));
        assert_ne!(address_key("2001:db8:1:2ff::1"), address_key("2001:db8:1:300::1"));
        assert_eq!(address_key("::ffff:1.2.3.4"), "1.2.3.4");
        // As they are in Redis.
        assert_eq!(address_key("2001:db8:1:2ff::1"), "2001:db8:1:200::/56");
        assert_eq!(address_key("2001:0:0:1200:5::1"), "2001:0:0:1200::/56");
        assert_eq!(address_key("::1"), "::/56");
    }

    #[test]
    fn forgets_the_addresses_whose_window_is_over() {
        let limiter = Limiter::new("test", 1, 1000, &Arc::new(Redis::default()));
        for number in 0..SWEEP_AT {
            limiter.hit_in_memory(&number.to_string());
        }
        limiter.windows.lock().unwrap().values_mut().for_each(|window| window.ends = 0);
        assert!(!limiter.is_over(&limiter.hit_in_memory("1")) && limiter.is_over(&limiter.hit_in_memory("1")));
        assert_eq!(limiter.windows.lock().unwrap().len(), 1);
        assert_eq!((address_key("nobody"), address_key("::ffff:1.2.3.4")), ("nobody".into(), "1.2.3.4".into()));
        assert_eq!(address_key("2001:db8:1:2ff::9"), "2001:db8:1:200::/56");
    }
}
