//! Which request goes where, and who may make it.

mod accounts;
mod ai;
pub mod burn;
mod cookies;
mod discover;
mod downloads;
mod files;
mod library;
mod media;
mod server;
mod settings;
mod sharing;
mod subscriptions;
mod syncs;
mod telegram;

use crate::app::App;
use crate::auth::{Access, Guard};
use crate::error::Result;
use crate::http::{Request, Response, decode_component};
use http::{HeaderMap, Method};
use std::pin::Pin;
use std::sync::LazyLock;

type Answer = Pin<Box<dyn Future<Output = Result<Response>> + Send>>;
type Handler = fn(&'static App, Request) -> Answer;

/// Which limiter counts a route besides the ones on /api.
#[derive(Clone, Copy, PartialEq)]
enum Counted {
    No,
    AsApi,
    AsDocs,
    AsCookieTest,
}

struct Entry {
    method: Method,
    /// Parts that start with a colon are parameters. One of * ends it, and is anything below.
    path: &'static str,
    guard: Guard,
    counted: Counted,
    handler: Handler,
}

/// `METHOD "/path" guard => handler;` for each route.
macro_rules! routes {
    ($($method:ident $path:literal $guard:expr => $handler:path;)*) => {
        pub(super) fn routes() -> Vec<$crate::routes::Entry> {
            vec![$($crate::routes::Entry {
                method: http::Method::$method,
                path: $path,
                guard: $guard,
                counted: $crate::routes::Counted::No,
                handler: |app, request| Box::pin($handler(app, request)),
            }),*]
        }
    };
}
use routes;

static ENTRIES: LazyLock<Vec<Entry>> = LazyLock::new(|| {
    let mut entries = Vec::new();
    for routes in [
        settings::routes(),
        accounts::routes(),
        library::routes(),
        files::routes(),
        subscriptions::routes(),
        syncs::routes(),
        discover::routes(),
        ai::routes(),
        sharing::routes(),
        media::routes(),
        downloads::routes(),
        cookies::routes(),
        server::routes(),
        telegram::routes(),
    ] {
        entries.extend(routes);
    }
    for entry in &mut entries {
        entry.counted = match entry.path {
            "/s/:share_id" => Counted::AsApi,
            "/openapi.yaml" | "/docs" | "/docs/*" => Counted::AsDocs,
            "/api/testCookies" => Counted::AsCookieTest,
            _ => Counted::No,
        };
    }
    entries
});

pub struct Route {
    entry: &'static Entry,
    params: Vec<(&'static str, String)>,
}

/// The parameters of a path, when it is one a pattern describes. Letters match in either case,
/// and a slash at the end changes nothing.
fn matches(pattern: &'static str, path: &str) -> Option<Vec<(&'static str, String)>> {
    let mut params = Vec::new();
    let path = path.strip_suffix('/').filter(|path| !path.is_empty()).unwrap_or(path);
    let mut given = path.split('/');
    for part in pattern.split('/') {
        if part == "*" {
            return Some(params);
        }
        let given = given.next()?;
        match part.strip_prefix(':') {
            Some(name) if !given.is_empty() => params.push((name, given.to_string())),
            Some(_) => return None,
            None if part.eq_ignore_ascii_case(given) => {}
            None => return None,
        }
    }
    given.next().is_none().then_some(params)
}

pub fn find(method: &Method, path: &str) -> Result<Option<Route>> {
    let is_method = |wanted: &str| wanted == method.as_str() || (wanted == "GET" && method == Method::HEAD);
    for entry in ENTRIES.iter().filter(|entry| is_method(entry.method.as_str())) {
        if let Some(mut params) = matches(entry.path, path) {
            for (_, value) in &mut params {
                *value = decode_component(value)?;
            }
            return Ok(Some(Route { entry, params }));
        }
    }
    Ok(None)
}

impl Route {
    pub async fn count(&self, app: &App, request: &Request, headers: &mut HeaderMap) -> Option<Response> {
        match self.entry.counted {
            Counted::No => None,
            Counted::AsApi => app.limits.count_api(request, headers).await,
            Counted::AsDocs => app.limits.docs(request, headers).await,
            Counted::AsCookieTest => app.limits.cookie_test(request, headers).await,
        }
    }

    pub async fn run(self, app: &'static App, mut request: Request) -> Result<Response> {
        request.params = self.params;
        match self.entry.guard.check(app, &mut request).await? {
            Access::Refused(response) => Ok(response),
            Access::Granted => (self.entry.handler)(app, request).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data;
    use std::collections::HashSet;

    #[test]
    fn paths_match_as_in_express() {
        assert_eq!(matches("/api/getFile", "/API/getfile/"), Some(vec![]));
        assert_eq!(matches("/s/:share_id", "/s/abc"), Some(vec![("share_id", "abc".into())]));
        assert!(matches("/s/:share_id", "/s/").is_none() && matches("/s/:share_id", "/s/a/b").is_none());
        assert!(matches("/docs/*", "/docs/a/b").is_some() && matches("/docs", "/docs/").is_some());
        assert!(matches("/api/getFile", "/api/getFiles").is_none() && matches("/api/getFile", "/").is_none());
    }

    #[test]
    fn has_the_routes_of_the_node_server() {
        let known: HashSet<(String, String)> = data::ROUTES
            .as_array()
            .unwrap()
            .iter()
            .map(|route| (route[0].as_str().unwrap().into(), route[1].as_str().unwrap().into()))
            .collect();
        let of_api = |path: &str| path.starts_with("/api/") || path.starts_with("/s/");
        let here: Vec<(String, String)> = ENTRIES
            .iter()
            .map(|entry| (entry.method.to_string(), entry.path.to_string()))
            .filter(|(_, path)| of_api(path))
            .collect();
        let distinct: HashSet<(String, String)> = here.iter().cloned().collect();
        assert_eq!(here.len(), distinct.len(), "a route is listed twice");
        let missing: Vec<_> =
            known.iter().filter(|(_, path)| of_api(path)).filter(|route| !distinct.contains(*route)).collect();
        let unknown: Vec<_> = distinct.difference(&known).collect();
        assert!(missing.is_empty() && unknown.is_empty(), "missing: {missing:?}, unknown: {unknown:?}");
    }

    #[test]
    fn finds_a_route_by_method_and_path() {
        let path = |method, path| find(&method, path).unwrap().map(|route| route.entry.path);
        assert_eq!(path(Method::GET, "/api/config"), Some("/api/config"));
        assert_eq!(path(Method::HEAD, "/api/config"), Some("/api/config"));
        assert_eq!(path(Method::GET, "/api/downloadFile"), None);
        assert_eq!(path(Method::POST, "/api/nothing"), None);
    }
}
