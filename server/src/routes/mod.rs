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
    use crate::auth::{Identity, Need};
    use std::collections::HashSet;

    #[test]
    fn paths_match_in_either_case_and_with_a_slash() {
        assert_eq!(matches("/api/getFile", "/API/getfile/"), Some(vec![]));
        assert_eq!(matches("/s/:share_id", "/s/abc"), Some(vec![("share_id", "abc".into())]));
        assert!(matches("/s/:share_id", "/s/").is_none() && matches("/s/:share_id", "/s/a/b").is_none());
        assert!(matches("/docs/*", "/docs/a/b").is_some() && matches("/docs", "/docs/").is_some());
        assert!(matches("/api/getFile", "/api/getFiles").is_none() && matches("/api/getFile", "/").is_none());
    }

    /// What the API's description says of a method of a path. Clients are written by it.
    struct Described {
        method: String,
        path: String,
        /// The credentials it takes, with an empty name for none. Every operation has to say.
        credentials: Option<Vec<String>>,
    }

    fn described() -> Vec<Described> {
        let description = include_str!("../../../Public API v1.yaml");
        let paths = description.split_once("\npaths:\n").unwrap().1.split_once("\ncomponents:").unwrap().0;
        let mut found: Vec<Described> = vec![];
        let mut path = String::new();
        let mut key = "";
        for line in paths.lines() {
            let text = line.trim();
            match line.len() - line.trim_start().len() {
                2 => path = text.trim_matches(['\'', '"', ':']).replace('{', ":").replace('}', ""),
                4 => {
                    let method = text.trim_end_matches(':').to_uppercase();
                    found.push(Described { method, path: path.clone(), credentials: None });
                }
                6 => {
                    key = text.split(':').next().unwrap();
                    if text == "security: []" {
                        found.last_mut().unwrap().credentials = Some(vec!["".into()]);
                    }
                }
                8 if key == "security" => {
                    let name = text.trim_start_matches("- ").trim_end_matches(": []").trim_matches(['{', '}']);
                    found.last_mut().unwrap().credentials.get_or_insert_default().push(name.into());
                }
                _ => {}
            }
        }
        found
    }

    fn entry(method: &str, path: &str) -> &'static Entry {
        let found = ENTRIES.iter().find(|entry| entry.method.as_str() == method && entry.path == path);
        found.unwrap_or_else(|| panic!("{method} {path} is not a route"))
    }

    fn paths_where(so: impl Fn(&Guard) -> bool) -> Vec<&'static str> {
        let mut paths: Vec<_> = ENTRIES.iter().filter(|entry| so(&entry.guard)).map(|entry| entry.path).collect();
        paths.sort();
        paths
    }

    /// Each has to have a reason, because "it was already like that" is how such a list grows.
    #[test]
    fn only_these_answer_someone_who_is_not_signed_in() {
        let open = paths_where(|guard| guard.need == Need::Nothing);
        let expected = [
            // The sign-in page asks whether there is an administrator, and how to sign in.
            "/api/auth/adminExists",
            "/api/auth/header/login",
            "/api/auth/jwtAuth",
            "/api/auth/login",
            "/api/auth/oidc/callback",
            "/api/auth/oidc/login",
            "/api/auth/oidc/status",
            // It decides by itself whether registration is open to strangers.
            "/api/auth/register",
            // What is playing along with a share link, which has no account.
            "/api/checkConcurrentStream",
            // The sign-in page is drawn from it. It leaves out what is secret.
            "/api/config",
            "/api/incrementViewCount",
            // Telegram proves itself with the secret of the webhook.
            "/api/telegramRequest",
            // The footer of the sign-in page.
            "/api/versionInfo",
            // The documentation, which has a setting of its own.
            "/docs",
            "/docs/*",
            "/openapi.yaml",
            // Share links. What one opens asks for itself.
            "/s/:share_id",
        ];
        assert_eq!(open, expected);
    }

    #[test]
    fn links_and_shared_libraries_reach_these_and_no_other() {
        let by_share_link = paths_where(|guard| guard.need == Need::SignedInOrShared);
        let expected = [
            "/api/downloadFileFromServer",
            "/api/getComments",
            "/api/getFile",
            "/api/getPlaylist",
            "/api/stream",
            "/api/streamSubtitle",
            "/api/trickplay",
        ];
        assert_eq!(by_share_link, expected);
        assert_eq!(paths_where(|guard| guard.identity == Identity::NeededOrPlaybackLink), ["/api/stream"]);

        // Each of these reads. The library of another account is shown, and never changed.
        let expected = [
            "/api/getAllFiles",
            "/api/getComments",
            "/api/getFile",
            "/api/getPlaylist",
            "/api/getPlaylists",
            "/api/resolvePlayerLink/:share_id",
            "/api/stream",
            "/api/streamSubtitle",
            "/api/thumbnail/:uid",
            "/api/trickplay",
        ];
        assert_eq!(paths_where(|guard| guard.library), expected);
    }

    #[test]
    fn the_server_is_run_by_administrators() {
        for route in [
            "setConfig restartServer transferDB restoreDBBackup getUsers getRoles updateUser deleteUser",
            "changeUserPermissions changeRolePermissions updateServer logs clearAllLogs uploadCookies testCookies",
        ]
        .iter()
        .flat_map(|names| names.split(' '))
        {
            assert!(entry("POST", &format!("/api/{route}")).guard.need == Need::Admin, "{route}");
        }
        // A token that could make tokens would outlive its own end.
        for route in ["listAPITokens", "generateAPIToken", "revokeAPIToken", "adminAPIKey"] {
            assert!(entry("POST", &format!("/api/{route}")).guard.no_token, "{route}");
        }
    }

    #[test]
    fn has_every_route_that_is_described_and_none_twice() {
        let here: Vec<_> = ENTRIES.iter().map(|entry| (entry.method.as_str(), entry.path)).collect();
        assert_eq!(here.len(), here.iter().collect::<HashSet<_>>().len(), "a route is listed twice");

        let described = described();
        assert!(described.len() > 100, "read {} operations", described.len());
        for Described { method, path, credentials } in described {
            let guard = &entry(&method, &path).guard;
            let credentials = credentials.unwrap_or_else(|| panic!("{method} {path} does not say who may use it"));
            let is_open = matches!(guard.need, Need::Nothing | Need::SignedInOrShared);
            assert_eq!(credentials.contains(&"".into()), is_open, "{method} {path}: {credentials:?}");
            let by_playback_link = guard.identity == Identity::NeededOrPlaybackLink;
            assert_eq!(credentials.contains(&"Playback file link".into()), by_playback_link, "{method} {path}");
        }
    }

    #[test]
    fn finds_a_route_by_method_and_path() {
        let path = |method, path| find(&method, path).unwrap().map(|route| route.entry.path);
        assert_eq!(path(Method::GET, "/api/config"), Some("/api/config"));
        assert_eq!(path(Method::HEAD, "/api/config"), Some("/api/config"));
        assert_eq!(path(Method::GET, "/api/downloadFile"), None);
        assert_eq!(path(Method::POST, "/api/nothing"), None);
    }

    #[test]
    fn a_part_of_an_address_that_has_a_name_cannot_be_empty() {
        assert_eq!(matches("/api/thumbnail/:uid", "/api/thumbnail/a"), Some(vec![("uid", "a".into())]));
        assert!(matches("/api/thumbnail/:uid", "/api/thumbnail//").is_none());
    }
}
