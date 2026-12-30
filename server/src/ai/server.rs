//! A server that runs a model, spoken to by the API of OpenAI, as llama.cpp, llama-swap, Ollama
//! and LM Studio all have it.

use super::network::{self, LocalNames};
use super::settings::{Settings, api_root, is_cloud_model};
use super::{QUESTION_LIMIT, WORK_LIMIT};
use crate::error::{Error, Result};
use crate::http::client;
use crate::js::{self, Fields};
use crate::log;
use regex::Regex;
use reqwest::Client;
use reqwest::redirect::Policy;
use serde_json::{Value, json};
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use url::Url;

const LARGEST_ANSWER: usize = 4 * 1024 * 1024;

/// Neither a redirect nor a proxy can take media off the local network, and a name that leads
/// there is refused.
static CLIENT: LazyLock<Client> = LazyLock::new(|| {
    let builder = client::builder().redirect(Policy::none()).no_proxy().dns_resolver(LocalNames);
    builder.build().expect("the client's settings are valid")
});

/// What a reasoning model wrote before its answer.
static THINKING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<think>.*?</think>").unwrap());

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// What the server says went wrong, if it says so in a way that is worth passing on.
fn reason(answer: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(answer);
    let said = match js::parse(&text) {
        Ok(Value::String(said)) => said,
        Ok(body) => {
            let error = body.value("error");
            let texts = [error.filled("message"), error.as_str(), body.filled("message"), body.filled("detail")];
            texts.into_iter().flatten().next()?.to_string()
        }
        Err(_) if text.trim_start().starts_with('<') => return None,
        Err(_) => text.into_owned(),
    };
    let said = one_line(&said);
    let short = js::slice_to(&said, 300);
    (!said.is_empty()).then(|| if short.len() < said.len() { format!("{short}…") } else { said.clone() })
}

/// Why a request failed, for the log and for whoever set the server up. A server can repeat the
/// key it was given, which is taken out.
fn refusal(url: &Url, status: u16, answer: &[u8], key: &str, is_listing: bool) -> String {
    let at = &url[url::Position::BeforeHost..url::Position::AfterPort];
    let place = &url[..url::Position::AfterPath];
    match status {
        401 | 403 => format!("The AI server at {at} refused the API key (HTTP {status})."),
        404 if is_listing => format!(
            "Nothing answered at {place} (HTTP 404). Use the address of an OpenAI-compatible API, such as \
             http://192.168.1.10:8080 or http://192.168.1.10:8080/v1."
        ),
        _ => match reason(answer) {
            Some(reason) => format!("The AI server at {place} answered HTTP {status}: {}", hide(&reason, key)),
            None => format!("The AI server at {place} answered HTTP {status}."),
        },
    }
}

fn hide(text: &str, key: &str) -> String {
    if key.is_empty() { text.into() } else { text.replace(key, "***") }
}

fn explain(error: reqwest::Error, url: &Url, key: &str) -> String {
    let at = &url[url::Position::BeforeHost..url::Position::AfterPort];
    if let Some(known) = network::explain(&error, at, network::host(url), "AI server") {
        return known;
    }
    if error.is_timeout() {
        return network::no_answer(at, "AI server");
    }
    if let Some(problem) = network::certificate_problem(&error) {
        return format!("The certificate of {at} is not trusted ({problem}).");
    }
    format!("Could not reach the AI server at {at}: {}", hide(&Error::from(error).message, key))
}

/// Asks the server something, or has it work on what it is sent.
async fn ask(settings: &Settings, endpoint: &str, sent: Option<&Value>, limit: Duration) -> Result<Value> {
    let key = settings.api_key.as_str();
    let url = Url::parse(&format!("{}{endpoint}", api_root(&settings.base_url)?))?;
    let request = match sent {
        Some(sent) => CLIENT.post(url.clone()).json(sent),
        None => CLIENT.get(url.clone()),
    };
    let request = if key.is_empty() { request } else { request.bearer_auth(key) };
    let exchange = async {
        let answer = request.send().await.map_err(|error| explain(error, &url, key))?;
        let status = answer.status();
        let body = client::read(answer, LARGEST_ANSWER).await.map_err(|error| {
            format!("The AI server at {} stopped answering: {}", &url[..url::Position::AfterPath], error.message)
        })?;
        if status.is_success() {
            return Ok(js::parse(&String::from_utf8_lossy(&body)).unwrap_or(Value::Null));
        }
        Err(refusal(&url, status.as_u16(), &body, key, sent.is_none()))
    };
    let started = Instant::now();
    let answer = tokio::time::timeout(limit, exchange).await;
    let at = &url[url::Position::BeforeHost..url::Position::AfterPort];
    let answer = answer.unwrap_or_else(|_| Err(network::no_answer(at, "AI server")));
    log::debug(|| {
        let outcome = answer.as_ref().map_or_else(|problem| format!("failed: {problem}"), |_| "answered.".into());
        format!("Local AI: {} after {} ms {outcome}", &url[..url::Position::AfterPath], started.elapsed().as_millis())
    });
    Ok(answer?)
}

/// The models the server runs, for choosing one. Those that run in a cloud are left out.
pub async fn models(settings: &Settings) -> Result<Vec<String>> {
    let answer = ask(settings, "/models", None, QUESTION_LIMIT).await?;
    if !answer.value("data").is_array() {
        return Err(Error::new(format!(
            "The server at {} did not answer with a list of models. Use the address of an OpenAI-compatible API.",
            api_root(&settings.base_url)?
        )));
    }
    let names = answer.list("data").iter().filter_map(|model| model.text("id"));
    let mut names: Vec<String> =
        names.filter(|name| !js::trim(name).is_empty() && !is_cloud_model(name)).map(String::from).collect();
    // Alphabetical, and of two that only differ in it, the one in lowercase first.
    names.sort_by(|left, right| left.to_lowercase().cmp(&right.to_lowercase()).then_with(|| right.cmp(left)));
    names.dedup();
    Ok(names)
}

/// What the model answers to text, sound and pictures.
pub async fn chat(settings: &Settings, messages: Value, temperature: f64) -> Result<String> {
    let sent = json!({
        "model": settings.model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": 1024,
        "stream": false,
    });
    let answer = ask(settings, "/chat/completions", Some(&sent), WORK_LIMIT).await?;
    let text = answer.list("choices").first().map(|choice| choice.value("message")).unwrap_or_default();
    let text = text.text("content").ok_or_else(|| format!("{} answered without any text.", settings.model))?;
    Ok(js::trim(&THINKING.replace_all(text, "")).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn says_when_nothing_answers() {
        let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}/v1", silent.local_addr().unwrap())).unwrap();
        let client = client::builder().no_proxy().timeout(Duration::from_millis(1)).build().unwrap();
        let error = client.get(url.clone()).send().await.unwrap_err();
        let at = silent.local_addr().unwrap();
        assert_eq!(explain(error, &url, ""), format!("The AI server at {at} did not answer in time."));
    }

    #[test]
    fn passes_on_what_the_server_says() {
        let said = |body: &str| reason(body.as_bytes());
        assert_eq!(said(r#"{"error":{"message":"no  such\nmodel"}}"#).as_deref(), Some("no such model"));
        assert_eq!(said(r#"{"error":"busy"}"#).as_deref(), Some("busy"));
        assert_eq!(said(r#"{"detail":"later"}"#).as_deref(), Some("later"));
        assert_eq!(said("plain").as_deref(), Some("plain"));
        assert_eq!((said("<html>"), said("{}"), said("")), (None, None, None));
        assert_eq!(said(&"x".repeat(400)).unwrap().chars().count(), 301);
    }

    #[test]
    fn never_repeats_the_key() {
        let url = Url::parse("http://10.0.0.1:8080/v1/models").unwrap();
        let told = refusal(&url, 500, b"bad key secret", "secret", true);
        assert_eq!(told, "The AI server at http://10.0.0.1:8080/v1/models answered HTTP 500: bad key ***");
        assert!(refusal(&url, 401, b"", "secret", true).contains("10.0.0.1:8080 refused the API key"));
        assert!(refusal(&url, 404, b"", "", true).starts_with("Nothing answered at http://10.0.0.1:8080/v1/models"));
    }

    #[test]
    fn leaves_out_what_a_model_thought() {
        assert_eq!(THINKING.replace_all("<think>a\nb</think> c <THINK></THINK>d", ""), " c d");
    }

    fn settings(url: &str) -> Settings {
        Settings {
            enabled: true,
            base_url: url.into(),
            model: "m".into(),
            api_key: "secret".into(),
            vision: false,
            audio: false,
            whisper_url: String::new(),
        }
    }

    /// One that answers every request with these bytes and hangs up.
    async fn server(answer: &'static str) -> Settings {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            while let Ok((mut stream, _)) = listener.accept().await {
                let _ = stream.read(&mut [0; 4096]).await;
                let _ = stream.write_all(answer.as_bytes()).await;
            }
        });
        settings(&format!("http://127.0.0.1:{port}"))
    }

    #[tokio::test]
    async fn says_why_there_is_no_answer() {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        let told = async |answer: &'static str| models(&server(answer).await).await.unwrap_err().message;
        assert!(told("nonsense").await.starts_with("Could not reach the AI server at 127.0.0.1:"));
        assert!(told("HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n{}").await.contains("stopped answering"));
        assert!(told("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}").await.contains("a list of models"));
        let refused = told("HTTP/1.1 500 No\r\nContent-Length: 6\r\n\r\n\"busy\"").await;
        assert!(refused.ends_with("answered HTTP 500: busy"), "{refused}");
        assert!(told("HTTP/1.1 500 No\r\nContent-Length: 2\r\n\r\n{}").await.ends_with("answered HTTP 500."));
        let nobody = models(&settings("http://127.0.0.1:9")).await.unwrap_err().message;
        assert!(nobody.starts_with("Nothing is listening at 127.0.0.1:9."));
        assert_eq!(hide("a key", ""), "a key");
    }
}
