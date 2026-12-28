//! Listening, and what every request goes through on its way to a route and back.

use super::{Body, ByteStream, Request, Response, body, escape, etag_of, files, into_reader, is_fresh, is_under};
use crate::app::App;
use crate::error::{Error, Result};
use crate::http::body::Sent;
use crate::routes::burn;
use crate::{data, hooks, log, routes};
use async_compression::Level;
use async_compression::tokio::bufread::{BrotliEncoder, GzipEncoder};
use bytes::Bytes;
use futures_util::StreamExt;
use http::header::{self, HeaderMap, HeaderValue};
use http::{Method, StatusCode};
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use std::convert::Infallible;
use std::fs::File;
use std::io::{self, BufReader};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncRead, AsyncWrite, BufReader as AsyncBufReader};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio_rustls::TlsAcceptor;
use tokio_util::io::ReaderStream;

/// How long a connection may take over its next request, and so how long an idle one is kept.
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const TLS_TIMEOUT: Duration = Duration::from_secs(20);
/// How long requests that are under way get to finish once the server is told to stop.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);
/// A response smaller than this gains nothing from being compressed.
const COMPRESS_FROM: u64 = 1024;

/// The pages of the interface, which its own router tells apart.
const PAGES: [&str; 10] = [
    "/",
    "/downloads",
    "/watch-later",
    "/subscriptions",
    "/subscription",
    "/live",
    "/settings",
    "/login",
    "/duplicates",
    "/tasks",
];

/// On this address, which for every one of both families is that of IPv6, or on all of IPv4 on a
/// machine without IPv6.
async fn listen(address: Ipv6Addr, port: u16) -> Result<TcpListener> {
    let listener = match TcpListener::bind((address, port)).await {
        Err(error) if error.kind() != io::ErrorKind::AddrInUse => {
            TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).await
        }
        result => result,
    };
    listener.map_err(|error| Error::from(error).context(format!("Could not listen on port {port}")))
}

fn load_tls(app: &App) -> Result<Option<TlsAcceptor>> {
    let certificate = app.config.text("ytdl_ssl_cert_path");
    let key = app.config.text("ytdl_ssl_key_path");
    if certificate.is_empty() && key.is_empty() {
        return Ok(None);
    }
    let (Ok(certificate), Ok(key)) = (File::open(&certificate), File::open(&key)) else {
        log::warn("SSL certificate or key path configured but files not found. Starting HTTP server instead.");
        return Ok(None);
    };
    let certificates = rustls_pemfile::certs(&mut BufReader::new(certificate)).collect::<io::Result<Vec<_>>>()?;
    let key = rustls_pemfile::private_key(&mut BufReader::new(key))?
        .ok_or_else(|| Error::new("The configured SSL key file holds no private key"))?;
    let mut config = rustls::ServerConfig::builder_with_provider(crate::tls::crypto())
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(certificates, key)?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Some(TlsAcceptor::from(Arc::new(config))))
}

/// Why the server is no longer running.
pub enum Ended {
    Stopped,
    ToRestart,
}

/// Serves until the process is told to stop, or to start over.
pub async fn run(app: &'static App) -> Result<Ended> {
    let port = app.config.text("ytdl_port");
    let port = port.trim().parse().map_err(|_| Error::new(format!("The configured port '{port}' is not a port")))?;
    let tls = load_tls(app)?;
    let listener = listen(Ipv6Addr::UNSPECIFIED, port).await?;
    let port = listener.local_addr()?.port();
    let protocol = if tls.is_some() { "HTTPS" } else { "HTTP" };
    log::info(format!("ytdl-material {} started on {protocol} PORT {port}", *data::VERSION));
    // For whoever asked for any free port, and has to learn which one it was.
    let port_file = std::env::var_os("YTDL_PORT_FILE");
    port_file.map(|path| crate::jsonfile::write_file(path.as_ref(), port.to_string())).transpose()?;

    tokio::spawn(hooks::started(app, port));

    let (stop, stopping) = watch::channel(false);
    let mut stopped = pin!(stop_signal());
    let ended = loop {
        let (stream, address) = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(accepted) => accepted,
                Err(error) => {
                    // Out of file descriptors, most likely. Trying again at once would only spin.
                    log::error(format!("Could not accept a connection: {error}"));
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            },
            () = &mut stopped => break Ended::Stopped,
            () = app.restart.notified() => break Ended::ToRestart,
        };
        let _ = stream.set_nodelay(true);
        let (tls, stopping) = (tls.clone(), stopping.clone());
        tokio::spawn(async move {
            match tls {
                None => serve(app, stream, address, false, stopping).await,
                Some(tls) => {
                    if let Ok(Ok(stream)) = tokio::time::timeout(TLS_TIMEOUT, tls.accept(stream)).await {
                        serve(app, stream, address, true, stopping).await;
                    }
                }
            }
        });
    };
    drop((listener, stopping));
    log::info("Stopping.");
    let _ = stop.send(true);
    // Every connection holds a receiver, so this ends when the last of them does.
    let _ = tokio::join!(tokio::time::timeout(SHUTDOWN_GRACE, stop.closed()), app.stop());
    Ok(ended)
}

async fn stop_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    let [mut terminate, mut interrupt] = [SignalKind::terminate(), SignalKind::interrupt()]
        .map(|kind| signal(kind).expect("every system has both of these signals"));
    tokio::select! {
        _ = terminate.recv() => {}
        _ = interrupt.recv() => {}
    }
}

async fn serve(
    app: &'static App,
    stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    address: SocketAddr,
    encrypted: bool,
    mut stopping: watch::Receiver<bool>,
) {
    let service =
        service_fn(
            move |request| async move { Ok::<_, Infallible>(answer(app, address.ip(), encrypted, request).await) },
        );
    let connection = http1::Builder::new()
        .timer(TokioTimer::new())
        // Case means nothing here, but this is what clients have been sent so far.
        .title_case_headers(true)
        .header_read_timeout(IDLE_TIMEOUT)
        .serve_connection(TokioIo::new(stream), service);
    let mut connection = pin!(connection);
    // A client that goes away is not worth a line in the log, so what this ends with is not looked at.
    let is_stopping = tokio::select! {
        _ = connection.as_mut() => false,
        _ = stopping.wait_for(|stopping| *stopping) => true,
    };
    if is_stopping {
        connection.as_mut().graceful_shutdown();
        let _ = connection.await;
    }
}

/// Everything ahead of the routes.
async fn answer(
    app: &'static App,
    peer: IpAddr,
    encrypted: bool,
    request: http::Request<Incoming>,
) -> http::Response<ByteStream> {
    let (parts, incoming) = request.into_parts();
    let raw_query = parts.uri.query().map_or(String::new(), |query| format!("?{query}"));
    let forwarded_for: Vec<_> =
        parts.headers.get_all("x-forwarded-for").iter().filter_map(|value| value.to_str().ok()).collect();
    let trust_proxy = app.trust_proxy();
    let forwarded = parts.headers.get("x-forwarded-proto").filter(|_| trust_proxy.trusts_peer(peer));
    let forwarded = forwarded.and_then(|value| value.to_str().ok()?.split(',').next()).map(str::trim);
    let mut request = Request {
        secure: forwarded.map_or(encrypted, |protocol| protocol.eq_ignore_ascii_case("https")),
        ip: trust_proxy.client(peer, &forwarded_for.join(",")),
        query: body::parse_query(raw_query.trim_start_matches('?')),
        method: parts.method,
        path: parts.uri.path().to_string(),
        raw_query,
        headers: parts.headers,
        body: None,
        upload: None,
        peer,
        params: Vec::new(),
        user: None,
        actor: None,
        permissions: None,
        shared: false,
        with_api_token: false,
        with_admin_key: false,
        signed_in_at: None,
        library_owner: None,
        playback: None,
    };
    let asked = Asked { method: request.method.clone(), headers: request.headers.clone() };

    // Ahead of everything, the whitelist included, so a check from inside the container works.
    if request.is_read() && request.path.trim_end_matches('/').eq_ignore_ascii_case("/healthz") {
        return asked.finish(tag(Response::text("ok").uncached()));
    }

    let mut headers = HeaderMap::new();
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));

    // Ahead of everything that reads a request, as a proxy may let anybody through to here.
    if is_under(&request.path, "/s/burn") {
        if !app.allows_peer(peer) || app.limits.burn(&request, &mut headers).await {
            return asked.finish(burn::refusal());
        }
        // On a task of its own, so that a link is not left half used by a client that goes away.
        let answered = tokio::spawn(async move { burn::answer(app, &request).await }).await;
        let mut response = answered.unwrap_or_else(|_| burn::refusal());
        if response.status != StatusCode::NOT_FOUND {
            headers.extend(std::mem::take(&mut response.headers));
            response.headers = headers;
        }
        return asked.finish(tag(response));
    }

    let mut response = match body::read(&request.headers, incoming).await {
        Err(error) => Response::failure(&error),
        Ok(_) if !app.allows_peer(peer) => Response::html("Access forbidden").with_status(403),
        Ok(sent) => {
            match sent {
                Sent::Nothing => {}
                Sent::Fields(fields) => request.body = Some(fields),
                Sent::Unread(body) => request.upload = Some(body),
            }
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("Origin, X-Requested-With, Content-Type, Accept, Authorization"),
            );
            headers.extend(app.origin().parse().map(|origin| (header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)));
            if request.method == Method::OPTIONS {
                Response::status(200)
            } else {
                compress(tag(dispatch(app, request, &mut headers).await), &asked)
            }
        }
    };
    // What the response says about itself wins over what is set for all of them.
    headers.extend(std::mem::take(&mut response.headers));
    response.headers = headers;
    asked.finish(tag(response))
}

async fn dispatch(app: &'static App, request: Request, headers: &mut HeaderMap) -> Response {
    if let Some(refusal) = app.limits.api(&request, headers).await {
        return refusal;
    }
    let route = match routes::find(&request.method, &request.path) {
        Ok(route) => route,
        Err(error) => return Response::failure(&error),
    };
    let Some(route) = route else {
        return page(app, &request).await.unwrap_or_else(|error| Response::failure(&error));
    };
    if let Some(refusal) = route.count(app, &request, headers).await {
        return refusal;
    }
    // On a task of its own, which a client that goes away does not stop half way through a
    // change, and where a panic ends the request and not the connection.
    let answered = tokio::spawn(route.run(app, request)).await;
    let answered = answered.map_err(|error| Error::from(error).context("A request failed unexpectedly"));
    answered.flatten().unwrap_or_else(|error| Response::failure(&error))
}

/// The interface: its pages, and then its files.
async fn page(app: &App, request: &Request) -> Result<Response> {
    let path = &request.path;
    let public = app.folder.join("public");
    let without_slash = path.strip_suffix('/').unwrap_or(path);
    let page = match without_slash.split(';').next() {
        None | Some("") => "/",
        Some(page) => page,
    };
    if PAGES.contains(&page) {
        // A relative base has to resolve beside the page, not inside a folder of its name.
        if path != "/" && path.ends_with('/') {
            let location = format!("../{}{}", &path[1..path.len() - 1], request.raw_query);
            return Ok(Response::redirect(request, 308, &location));
        }
        let names_file = path.rsplit('/').next().is_some_and(|name| name.trim_start_matches('.').contains('.'));
        if request.prefers_html() && !names_file {
            let index = tokio::fs::read(public.join("index.html")).await?;
            let mut response = Response::html(index).with(header::CONTENT_TYPE, "text/html");
            response.tagged = false;
            return Ok(response);
        }
    }
    if let Some(file) = files::send_public(request, &public).await? {
        return Ok(file);
    }
    Ok(not_found(request))
}

fn not_found(request: &Request) -> Response {
    let path = escape(&request.path);
    let text = format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n\
         <pre>Cannot {} {path}</pre>\n</body>\n</html>\n",
        request.method
    );
    let mut response =
        Response::html(text).with_status(404).with(header::CONTENT_SECURITY_POLICY, "default-src 'none'");
    response.tagged = false;
    response
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Encoding {
    Brotli,
    Gzip,
}

fn accepted_encoding(accept: &str) -> Option<Encoding> {
    let quality = |name: &str| {
        let named = |wanted: &str| {
            accept.split(',').find_map(|part| {
                let mut parts = part.split(';').map(str::trim);
                parts.next().filter(|given| given.eq_ignore_ascii_case(wanted))?;
                Some(parts.find_map(|part| part.strip_prefix("q=")?.parse::<f64>().ok()).unwrap_or(1.0))
            })
        };
        named(name).or_else(|| named("*")).unwrap_or(0.0)
    };
    let (brotli, gzip) = (quality("br"), quality("gzip"));
    if brotli > 0.0 && brotli >= gzip {
        Some(Encoding::Brotli)
    } else if gzip > 0.0 {
        Some(Encoding::Gzip)
    } else {
        None
    }
}

fn encoded(reader: impl AsyncBufRead + Send + 'static, encoding: Encoding) -> ByteStream {
    fn stream(encoder: impl AsyncRead + Send + 'static) -> ByteStream {
        StreamBody::new(ReaderStream::with_capacity(encoder, 32 * 1024).map(|chunk| chunk.map(Frame::data)))
            .boxed_unsync()
    }
    match encoding {
        Encoding::Brotli => stream(BrotliEncoder::with_quality(reader, Level::Precise(4))),
        Encoding::Gzip => stream(GzipEncoder::new(reader)),
    }
}

/// Gives a body its ETag: the one it has uncompressed, however it is sent.
fn tag(mut response: Response) -> Response {
    if let (true, Body::Bytes(bytes)) = (std::mem::take(&mut response.tagged), &response.body)
        && let Ok(tag) = etag_of(bytes).parse()
    {
        response.headers.insert(header::ETAG, tag);
    }
    response
}

fn compress(mut response: Response, asked: &Asked) -> Response {
    let text = |headers: &HeaderMap, name| {
        headers.get(name).and_then(|value: &HeaderValue| value.to_str().ok()).unwrap_or("").to_string()
    };
    if !data::is_compressible(&text(&response.headers, header::CONTENT_TYPE))
        || text(&response.headers, header::CACHE_CONTROL).contains("no-transform")
    {
        return response;
    }
    let vary = text(&response.headers, header::VARY);
    let vary = if vary.is_empty() { "Accept-Encoding".into() } else { format!("{vary}, Accept-Encoding") };
    response = response.with(header::VARY, vary);
    let length = match &response.body {
        Body::Bytes(bytes) => bytes.len() as u64,
        Body::Stream(length, _) => length.unwrap_or(u64::MAX),
    };
    // Part of a file has to be that part of the file itself.
    let unsuited = length < COMPRESS_FROM
        || asked.method == Method::HEAD
        || response.status == StatusCode::PARTIAL_CONTENT
        || response.headers.contains_key(header::CONTENT_ENCODING);
    let encoding = accepted_encoding(&text(&asked.headers, header::ACCEPT_ENCODING)).filter(|_| !unsuited);
    let Some(encoding) = encoding else { return response };

    let name = if encoding == Encoding::Brotli { "br" } else { "gzip" };
    let body = match std::mem::replace(&mut response.body, Body::Bytes(Bytes::new())) {
        Body::Bytes(bytes) => encoded(io::Cursor::new(bytes), encoding),
        Body::Stream(_, stream) => encoded(AsyncBufReader::new(into_reader(stream)), encoding),
    };
    response.body = Body::Stream(None, body);
    response.with(header::CONTENT_ENCODING, name)
}

/// What of the request the response still depends on once a route has taken it.
struct Asked {
    method: Method,
    headers: HeaderMap,
}

impl Asked {
    /// Turns the response into what goes over the connection.
    fn finish(&self, mut response: Response) -> http::Response<ByteStream> {
        let may_have_copy = self.method == Method::GET || self.method == Method::HEAD;
        if may_have_copy
            && response.status.is_success()
            && response.headers.contains_key(header::ETAG)
            && !response.headers.contains_key(header::CONTENT_RANGE)
            && is_fresh(&self.headers, &response.headers)
        {
            response.status = StatusCode::NOT_MODIFIED;
        }
        let bodiless = response.status == StatusCode::NOT_MODIFIED || response.status == StatusCode::NO_CONTENT;
        if bodiless {
            for name in [header::CONTENT_TYPE, header::CONTENT_ENCODING] {
                response.headers.remove(name);
            }
        }
        let length = match &response.body {
            Body::Bytes(bytes) => Some(bytes.len() as u64),
            Body::Stream(length, _) => *length,
        };
        if let Some(length) = length.filter(|_| !bodiless) {
            response.headers.insert(header::CONTENT_LENGTH, length.into());
        }
        let body = match response.body {
            Body::Stream(_, stream) if !bodiless && self.method != Method::HEAD => stream,
            Body::Bytes(bytes) if !bodiless && self.method != Method::HEAD => whole(bytes),
            _ => whole(Bytes::new()),
        };
        let mut finished = http::Response::new(body);
        *finished.status_mut() = response.status;
        *finished.headers_mut() = response.headers;
        finished
    }
}

fn whole(bytes: Bytes) -> ByteStream {
    Full::new(bytes).map_err(|never| match never {}).boxed_unsync()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn listens_on_ipv4_alone_where_there_is_no_ipv6() {
        // An address that is only for documentation, which no computer has.
        let listener = listen("2001:db8::1".parse().unwrap(), 0).await.unwrap();
        assert!(listener.local_addr().unwrap().is_ipv4());
        let taken = listen(Ipv6Addr::UNSPECIFIED, listener.local_addr().unwrap().port()).await.unwrap_err();
        assert!(taken.message.starts_with("Could not listen on port "), "{taken}");
    }
}
