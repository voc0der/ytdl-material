//! Rate limits that several servers count together, in Redis. Without an answer from it a limit
//! is counted in memory: Redis being away must neither lift the limits nor stop the server.

use crate::error::{Error, Result};
use crate::log;
use crate::tls::{self, Check};
use percent_encoding::percent_decode_str;
use redis::aio::MultiplexedConnection;
use redis::{AsyncConnectionConfig, RedisConnectionInfo, RedisError, Script};
use rustls::pki_types::ServerName;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::sync::Notify;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;
use url::Url;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Every counted request waits for its answer, so a Redis that does not give one is left soon.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(1);
/// Between two tries to connect. It doubles with each that fails, as Redis is often only restarted.
const FIRST_RETRY_DELAY: Duration = Duration::from_millis(250);
const LONGEST_RETRY_DELAY: Duration = Duration::from_secs(5);

/// Counts one request, and answers how many there were and how long the window still is. In one
/// step, so that a key can not be left without an end.
static COUNT: LazyLock<Script> = LazyLock::new(|| {
    Script::new(
        r#"local left = redis.call("PTTL", KEYS[1])
if left <= 0 then
  redis.call("SET", KEYS[1], 1, "PX", ARGV[1])
  return { 1, tonumber(ARGV[1]) }
end
return { redis.call("INCR", KEYS[1]), left }"#,
    )
});

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<S: AsyncRead + AsyncWrite + Unpin + Send> Stream for S {}

pub fn is_address(text: &str) -> bool {
    let text = text.trim().to_lowercase();
    text.starts_with("redis://") || text.starts_with("rediss://")
}

struct Address {
    host: String,
    port: u16,
    account: RedisConnectionInfo,
    /// None without encryption.
    tls: Option<Arc<rustls::ClientConfig>>,
}

impl Address {
    /// The certificate files are read here, so a renewed one is used by the next connection.
    fn parse(text: &str) -> Result<Self> {
        let url = Url::parse(text.trim()).map_err(|_| Error::new("Redis connection string is invalid."))?;
        if !is_address(text) {
            return Err(Error::new("Redis connection string must start with redis:// or rediss://."));
        }
        let host = url.host_str().filter(|host| !host.is_empty());
        let host = host.ok_or_else(|| Error::new("Redis connection string names no host."))?;
        let decoded = |text: &str| percent_decode_str(text).decode_utf8_lossy().into_owned();
        let mut account = RedisConnectionInfo::default().set_skip_set_lib_name();
        if !url.username().is_empty() {
            account = account.set_username(decoded(url.username()));
        }
        if let Some(password) = url.password().filter(|password| !password.is_empty()) {
            account = account.set_password(decoded(password));
            if url.username().is_empty() {
                // Named, or a Redis without a password refuses one it was given needlessly.
                account = account.set_username("default");
            }
        }
        let database = url.path().trim_start_matches('/');
        if !database.is_empty() {
            let number = database.parse();
            account = account.set_db(number.map_err(|_| Error::new("Redis connection string is invalid."))?);
        }
        let tls = if url.scheme() == "rediss" {
            let file = |name: &str| {
                url.query_pairs().find(|(key, value)| key == name && !value.is_empty()).map(|(_, value)| value)
            };
            let (root, certificate, key) = (file("sslrootcert"), file("sslcert"), file("sslkey"));
            let config =
                tls::client_with_files(Check::Everything, root.as_deref(), certificate.as_deref(), key.as_deref())?;
            Some(Arc::new(config))
        } else {
            None
        };
        // Written in brackets when it is an IPv6 address.
        let host = host.trim_start_matches('[').trim_end_matches(']').to_string();
        Ok(Self { host, port: url.port().unwrap_or(6379), account, tls })
    }

    async fn stream(&self) -> Result<Box<dyn Stream>> {
        let stream = TcpStream::connect((self.host.as_str(), self.port)).await?;
        stream.set_nodelay(true)?;
        let Some(tls) = &self.tls else { return Ok(Box::new(stream)) };
        let name = ServerName::try_from(self.host.clone()).map_err(|error| Error::new(error.to_string()))?;
        Ok(Box::new(TlsConnector::from(tls.clone()).connect(name, stream).await?))
    }

    /// A connection that is signed in, and what has to run for it to work. That ends when the
    /// connection does.
    async fn connect(&self) -> Result<(MultiplexedConnection, impl Future<Output = ()> + Send + 'static)> {
        let opened = timeout(CONNECT_TIMEOUT, async {
            let stream = self.stream().await?;
            let config = AsyncConnectionConfig::new().set_response_timeout(Some(ANSWER_TIMEOUT));
            Ok(MultiplexedConnection::new_with_config(&self.account, stream, config).await?)
        });
        let whom = || format!("Could not connect to {}:{}", self.host, self.port);
        match opened.await {
            Ok(opened) => opened.map_err(|error: Error| error.context(whom())),
            Err(_) => Err(Error::new("It did not answer in time").context(whom())),
        }
    }
}

/// Whether a connection string can be used, by using it once.
pub async fn test(address: &str) -> Result<()> {
    let (mut connection, running) = Address::parse(address)?.connect().await?;
    let running = tokio::spawn(running);
    let answer = redis::cmd("PING").query_async::<()>(&mut connection).await;
    running.abort();
    Ok(answer?)
}

#[derive(Default)]
pub struct Redis {
    /// While it can be used.
    connection: Mutex<Option<MultiplexedConnection>>,
    /// Told of a connection that is open and gives no answers.
    silent: Notify,
    /// The last command failed, which is in the log once and not for every request.
    failing: AtomicBool,
}

impl Redis {
    /// Connects, now and whenever the connection is lost, for as long as the server runs. A server
    /// without Redis has an empty address.
    pub fn connect(self: Arc<Self>, address: String) {
        if address.trim().is_empty() {
            return;
        }
        tokio::spawn(async move {
            let mut said = String::new();
            let mut delay = FIRST_RETRY_DELAY;
            loop {
                let opened = match Address::parse(&address) {
                    Ok(address) => address.connect().await,
                    Err(error) => Err(error),
                };
                match opened {
                    Ok((connection, running)) => {
                        log::info("Redis-backed rate limiting enabled.");
                        said.clear();
                        delay = FIRST_RETRY_DELAY;
                        self.failing.store(false, Ordering::Relaxed);
                        self.set(Some(connection));
                        tokio::select! {
                            () = running => {}
                            () = self.silent.notified() => {}
                        }
                        self.set(None);
                        log::warn("The connection to Redis was lost. Using in-memory rate limiting until it is back.");
                    }
                    Err(error) => {
                        let reason = error.to_string();
                        if reason != said {
                            log::warn(format!("Redis cannot be used. Using in-memory rate limiting instead. {reason}"));
                            said = reason;
                        }
                    }
                }
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(LONGEST_RETRY_DELAY);
            }
        });
    }

    fn set(&self, connection: Option<MultiplexedConnection>) {
        *self.connection.lock().unwrap_or_else(PoisonError::into_inner) = connection;
    }

    fn connection(&self) -> Option<MultiplexedConnection> {
        self.connection.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// Counts a request in the window a key stands for, and starts one of that length if there is
    /// none. Answers how many there are and the milliseconds left, or None when Redis did not.
    pub async fn count(&self, key: &str, window_ms: i64) -> Option<(u64, i64)> {
        let mut connection = self.connection()?;
        let answer = COUNT.key(key).arg(window_ms).invoke_async(&mut connection).await;
        self.check(answer)
    }

    pub async fn forget(&self, key: &str) {
        let Some(mut connection) = self.connection() else { return };
        let answer = redis::cmd("DEL").arg(key).query_async::<()>(&mut connection).await;
        self.check(answer);
    }

    fn check<T>(&self, answer: std::result::Result<T, RedisError>) -> Option<T> {
        match answer {
            Ok(answer) => {
                if self.failing.swap(false, Ordering::Relaxed) {
                    log::info("Redis counts the requests for the rate limits again.");
                }
                Some(answer)
            }
            Err(error) => {
                if error.is_timeout() {
                    // Heard only while a connection is in use, so a late one does not end the next.
                    self.silent.notify_waiters();
                } else if !error.is_io_error() && !self.failing.swap(true, Ordering::Relaxed) {
                    log::warn(format!(
                        "Redis did not count a request for the rate limits, so it is counted in memory: {error}"
                    ));
                }
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn reads_an_address() {
        let address = Address::parse(" redis://us%40er:pa%2Fss@cache.example.com:7000/3 ").unwrap();
        assert_eq!((address.host.as_str(), address.port), ("cache.example.com", 7000));
        let account = &address.account;
        assert_eq!((account.username(), account.password(), account.db()), (Some("us@er"), Some("pa/ss"), 3));
        assert!(address.tls.is_none());

        let address = Address::parse("REDISS://:secret@[::1]").unwrap();
        assert_eq!((address.host.as_str(), address.port), ("::1", 6379));
        assert_eq!((address.account.username(), address.account.password()), (Some("default"), Some("secret")));
        assert!(address.tls.is_some());
    }

    #[test]
    fn refuses_what_is_not_one() {
        let error = |text: &str| Address::parse(text).err().unwrap().to_string();
        assert_eq!(error(""), "Redis connection string is invalid.");
        assert_eq!(error("http://cache"), "Redis connection string must start with redis:// or rediss://.");
        assert_eq!(error("redis://"), "Redis connection string names no host.");
        assert_eq!(error("redis://cache/first"), "Redis connection string is invalid.");
        assert!(error("rediss://cache?sslrootcert=/not/there.pem").contains("/not/there.pem"));
        assert!(!is_address("postgresql://db.example.com:5432/library"));
    }

    #[tokio::test]
    async fn counts_nothing_without_a_connection() {
        let redis = Redis::default();
        assert_eq!(redis.count("key", 1000).await, None);
        redis.forget("key").await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_server_that_says_nothing_is_not_waited_for() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(test(&format!("redis://127.0.0.1:{port}")).await.is_err());
        // It is not connected yet while the encryption is not agreed on.
        let error = test(&format!("rediss://127.0.0.1:{port}")).await.unwrap_err();
        assert_eq!(error.message, format!("Could not connect to 127.0.0.1:{port}: It did not answer in time"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_connection_that_cannot_be_made_is_tried_again() {
        for address in ["redis://127.0.0.1:1", "http://cache"] {
            let redis = Arc::new(Redis::default());
            redis.clone().connect(address.into());
            tokio::time::sleep(FIRST_RETRY_DELAY * 10).await;
            assert!(redis.connection().is_none());
        }
    }
}
