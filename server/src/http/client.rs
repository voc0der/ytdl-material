//! Requests this server makes itself.

use crate::error::{Error, Result};
use crate::tls::{self, Check};
use reqwest::redirect::Policy;
use reqwest::{Client, ClientBuilder, Response};
use std::sync::LazyLock;
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a server may say nothing part way through its answer.
const SILENCE_TIMEOUT: Duration = Duration::from_secs(300);
/// How long an identity provider has for a whole answer.
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(30);
/// GitHub refuses a request that names no client. This names the library, not the install.
const USER_AGENT: &str = "reqwest";

/// What every client here starts from.
pub fn builder() -> ClientBuilder {
    let tls = tls::client(Check::Everything, tls::usual_roots(), None).expect("the usual checks can be made");
    let builder = Client::builder().tls_backend_preconfigured(tls).user_agent(USER_AGENT);
    // Where a redirect leads is not told where it came from. An address can hold a key.
    builder.referer(false).connect_timeout(CONNECT_TIMEOUT)
}

static CLIENT: LazyLock<Client> =
    LazyLock::new(|| builder().read_timeout(SILENCE_TIMEOUT).build().expect("the client's settings are valid"));

/// Asks the server it is told to and no other: it follows no redirect, which could take a secret
/// elsewhere, and uses no proxy.
static PROVIDER: LazyLock<Client> = LazyLock::new(|| {
    let builder = builder().timeout(PROVIDER_TIMEOUT).redirect(Policy::none()).no_proxy();
    builder.build().expect("the client's settings are valid")
});

/// Uses no proxy, as what it asks may be on the same network.
static DIRECT: LazyLock<Client> = LazyLock::new(|| {
    builder().read_timeout(SILENCE_TIMEOUT).no_proxy().build().expect("the client's settings are valid")
});

pub fn client() -> &'static Client {
    &CLIENT
}

/// For the services that are told of notices.
pub fn direct() -> &'static Client {
    &DIRECT
}

/// For an identity provider.
pub fn provider() -> &'static Client {
    &PROVIDER
}

/// Fetches something small, such as a picture, which has to be there in time and no larger than
/// this many bytes.
pub async fn get_small(url: &str, limit: usize, within: Duration) -> Result<Vec<u8>> {
    in_time(within, async { read(get(url).await?, limit).await }).await
}

/// Fetches a page, and gives it with the status it came with, whichever that is.
pub async fn get_page(url: &str, limit: usize, within: Duration) -> Result<(u16, String)> {
    let fetch = async {
        let response = send(url).await?;
        let status = response.status().as_u16();
        let page = read(response, limit).await?;
        Ok((status, String::from_utf8_lossy(&page).into_owned()))
    };
    in_time(within, fetch).await
}

async fn in_time<T>(limit: Duration, fetch: impl Future<Output = Result<T>>) -> Result<T> {
    tokio::time::timeout(limit, fetch).await.unwrap_or_else(|_| Err(Error::new("It took too long to answer")))
}

/// What an answer holds, when it is no larger than this many bytes.
pub async fn read(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    let mut contents = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if contents.len() + chunk.len() > limit {
            return Err(Error::new(format!("The answer is larger than {limit} bytes")));
        }
        contents.extend_from_slice(&chunk);
    }
    Ok(contents)
}

async fn send(url: &str) -> Result<Response> {
    Ok(match client().get(url).send().await {
        // One connection that is lost is no reason to be without yt-dlp.
        Err(error) if error.is_connect() => client().get(url).send().await?,
        answer => answer?,
    })
}

/// Fetches an address, which has to answer that it has it.
pub async fn get(url: &str) -> Result<Response> {
    let response = send(url).await?;
    if response.status().is_success() {
        return Ok(response);
    }
    Err(Error::new(format!("HTTP {}", response.status().as_u16())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_answer_is_read_up_to_a_size() {
        let answer = |text: &'static str| Response::from(http::Response::new(text));
        assert_eq!(read(answer("12345"), 5).await.unwrap(), b"12345");
        assert_eq!(read(answer("123456"), 5).await.unwrap_err().message, "The answer is larger than 5 bytes");
    }
}
