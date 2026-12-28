//! A Whisper server, spoken to by the Wyoming protocol, as Home Assistant speaks to its own.
//!
//! Each event is a line of JSON that names its type, and then as many bytes of more JSON and of
//! audio as the line says. A server closes the connection once it has answered.

use super::network;
use super::settings::whisper_address;
use super::{QUESTION_LIMIT, WORK_LIMIT};
use crate::error::Result;
use crate::js::{self, Fields};
use crate::log;
use serde_json::{Map, Value, json};
use std::io;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

/// Where the Whisper servers for Home Assistant listen.
const PORT: u16 = 10300;
/// 16 kHz, 16 bit and mono, which is what Whisper listens to.
const RATE: usize = 16_000;
const SECOND: usize = RATE * 2;
const LONGEST_LINE: u64 = 64 * 1024;
const LARGEST_EVENT: u64 = 4 * 1024 * 1024;

enum Problem {
    /// The server's own words.
    Said(String),
    NotWyoming,
    Closed,
    Late,
    Unresolved(network::Unresolved),
    Broken(io::Error),
}

impl From<io::Error> for Problem {
    fn from(error: io::Error) -> Self {
        if error.kind() == io::ErrorKind::UnexpectedEof { Self::Closed } else { Self::Broken(error) }
    }
}

fn event(kind: &str, data: Value, audio: &[u8]) -> Vec<u8> {
    let mut header = json!({"type": kind, "data": data});
    if !audio.is_empty() {
        header["payload_length"] = audio.len().into();
    }
    let mut event = js::stringify(&header).into_bytes();
    event.push(b'\n');
    event.extend_from_slice(audio);
    event
}

/// The next event: its type and its data.
async fn read_event(from: &mut (impl AsyncBufRead + Unpin)) -> std::result::Result<(String, Value), Problem> {
    let mut line = Vec::new();
    (&mut *from).take(LONGEST_LINE).read_until(b'\n', &mut line).await?;
    if line.last() != Some(&b'\n') {
        return Err(if line.len() as u64 == LONGEST_LINE { Problem::NotWyoming } else { Problem::Closed });
    }
    let read = |bytes: &[u8]| js::parse(&String::from_utf8_lossy(bytes)).ok().filter(Value::is_object);
    let header = read(&line).ok_or(Problem::NotWyoming)?;
    let kind = header.text("type").ok_or(Problem::NotWyoming)?.to_string();
    let length = |name| match header.field(name) {
        None | Some(Value::Null) => Some(0),
        Some(length) => length.as_u64(),
    };
    let (data_length, audio_length) = length("data_length").zip(length("payload_length")).ok_or(Problem::NotWyoming)?;
    if data_length.saturating_add(audio_length) > LARGEST_EVENT {
        return Err(Problem::NotWyoming);
    }
    let mut data = header.field("data").and_then(Value::as_object).cloned().unwrap_or_default();
    if data_length > 0 {
        let mut more = vec![0; data_length as usize];
        from.read_exact(&mut more).await?;
        let Some(Value::Object(more)) = read(&more) else { return Err(Problem::NotWyoming) };
        data.extend(more);
    }
    from.read_exact(&mut vec![0; audio_length as usize]).await?;
    Ok((kind, data.into()))
}

/// The first event of the wanted type.
async fn read_answer(from: &mut (impl AsyncBufRead + Unpin), wanted: &str) -> std::result::Result<Value, Problem> {
    loop {
        let (kind, data) = read_event(from).await?;
        if kind == "error" {
            let text = data.text("text").map(js::trim).filter(|text| !text.is_empty());
            return Err(Problem::Said(text.unwrap_or("an unspecified error").into()));
        }
        if kind == wanted {
            return Ok(data);
        }
    }
}

/// A name a server gives, on one short line.
fn short(name: &str) -> String {
    let line = name.split_whitespace().collect::<Vec<_>>().join(" ");
    js::slice_to(&line, 100).to_string()
}

/// What of a list is there to be used.
fn installed(list: &[Value]) -> impl Iterator<Item = &Value> {
    list.iter().filter(|entry| entry.is_object() && entry.field("installed") != Some(&Value::Bool(false)))
}

fn names(list: &[Value]) -> impl Iterator<Item = String> {
    list.iter().filter_map(|entry| entry.text("name")).map(short).filter(|name| !name.is_empty())
}

/// The program and its model, such as `faster-whisper small-int8`, or what else the server runs
/// when that is not speech to text.
fn name_in(description: &Value) -> std::result::Result<String, Vec<String>> {
    let Some(program) = installed(description.list("asr")).next() else {
        let services = description.as_object().into_iter().flat_map(Map::values);
        let mut others: Vec<String> = Vec::new();
        for name in services.filter_map(Value::as_array).flat_map(|list| names(list)) {
            if !others.contains(&name) {
                others.push(name);
            }
        }
        others.truncate(3);
        return Err(others);
    };
    let models: Vec<Value> = installed(program.list("models")).cloned().collect();
    let program = names(std::slice::from_ref(program)).next().unwrap_or_default();
    let model = names(&models).next().unwrap_or_default();
    // Some models are named after their program.
    let name =
        if model.to_lowercase().contains(&program.to_lowercase()) { model } else { format!("{program} {model}") };
    let name = name.trim();
    Ok(if name.is_empty() { "Whisper".into() } else { name.into() })
}

pub struct Whisper {
    host: String,
    port: u16,
    /// Both, for messages.
    at: String,
}

impl Whisper {
    pub fn at(address: &str) -> Result<Self> {
        let url = whisper_address(address)?;
        let port = url.port().filter(|port| *port != 0).unwrap_or(PORT);
        Ok(Self { host: network::host(&url).into(), port, at: format!("{}:{port}", url.host_str().unwrap_or("")) })
    }

    async fn exchange(&self, events: &[u8], wanted: &str) -> std::result::Result<Value, Problem> {
        let addresses = network::look_up(&self.host, self.port).await.map_err(Problem::Unresolved)?;
        let mut stream = TcpStream::connect(&addresses[..]).await?;
        let (from, mut to) = stream.split();
        // It can answer before it has heard everything, to say what is wrong. What that does to
        // the rest is of no interest.
        let send = async {
            let _ = to.write_all(events).await;
            std::future::pending::<()>().await;
        };
        let mut from = BufReader::new(from);
        tokio::select! {
            answer = read_answer(&mut from, wanted) => answer,
            () = send => unreachable!("it never ends"),
        }
    }

    fn explain(&self, problem: Problem) -> String {
        let at = &self.at;
        let error: Box<dyn std::error::Error> = match problem {
            Problem::Said(text) => return format!("The Whisper server at {at} answered with an error: {text}"),
            Problem::NotWyoming => {
                return format!(
                    "{at} did not answer in the Wyoming protocol. Use the address of a Wyoming server, such as Home \
                     Assistant's Whisper on port {PORT}."
                );
            }
            Problem::Closed => return format!("The Whisper server at {at} closed the connection without answering."),
            Problem::Late => return network::no_answer(at, "Whisper server"),
            Problem::Unresolved(error) => Box::new(error),
            Problem::Broken(error) => {
                let is_refused = error.kind() == io::ErrorKind::ConnectionRefused;
                let known = network::explain(&error, at, &self.host, "Whisper server");
                // The add-on only listens to other add-ons until it is given a port.
                if let Some(known) = known.as_ref().filter(|_| is_refused) {
                    return format!(
                        "{known} Home Assistant's Whisper add-on needs a port set under Network in its configuration \
                         first."
                    );
                }
                return known.unwrap_or_else(|| format!("Could not reach the Whisper server at {at}: {error}"));
            }
        };
        network::explain(&*error, at, &self.host, "Whisper server").unwrap_or_else(|| error.to_string())
    }

    async fn ask(&self, events: &[u8], wanted: &str, limit: Duration) -> Result<Value> {
        let started = Instant::now();
        let answer = tokio::time::timeout(limit, self.exchange(events, wanted)).await;
        let answer = answer.unwrap_or(Err(Problem::Late)).map_err(|problem| self.explain(problem));
        log::debug(|| {
            let outcome = answer.as_ref().map_or_else(|problem| format!("failed: {problem}"), |_| "answered.".into());
            format!("Whisper: {} after {} ms {outcome}", self.at, started.elapsed().as_millis())
        });
        Ok(answer?)
    }

    /// What it runs, which every server says of itself.
    pub async fn name(&self) -> Result<String> {
        let description = self.ask(&event("describe", json!({}), &[]), "info", QUESTION_LIMIT).await?;
        name_in(&description).map_err(|others| {
            let others = if others.is_empty() { String::new() } else { format!("; it runs {}", others.join(", ")) };
            format!(
                "The Wyoming server at {} does no speech-to-text{others}. Home Assistant's Whisper is usually on port \
                 {PORT}.",
                self.at
            )
            .into()
        })
    }

    /// What is said in a stretch of audio, sent a second at a time as Home Assistant does. No
    /// language is named: the add-on would download another model for one it is not set up for.
    pub async fn listen(&self, audio: &[u8]) -> Result<String> {
        let time = |bytes: usize| json!(bytes * 1000 / SECOND);
        let format = |bytes| json!({"rate": RATE, "width": 2, "channels": 1, "timestamp": time(bytes)});
        let mut events = event("transcribe", json!({}), &[]);
        events.extend(event("audio-start", format(0), &[]));
        for (number, part) in audio.chunks(SECOND).enumerate() {
            events.extend(event("audio-chunk", format(number * SECOND), part));
        }
        events.extend(event("audio-stop", json!({"timestamp": time(audio.len())}), &[]));
        let answer = self.ask(&events, "transcript", WORK_LIMIT).await?;
        let text = answer.text("text").map(js::trim).map(String::from);
        Ok(text.ok_or_else(|| format!("The Whisper server at {} answered without any text.", self.at))?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn answer(sent: &[u8]) -> std::result::Result<Value, Problem> {
        read_answer(&mut BufReader::with_capacity(7, sent), "transcript").await
    }

    #[tokio::test]
    async fn reads_the_event_that_is_asked_for() {
        let mut sent = event("audio-chunk", json!({}), &[b'\n'; 9]);
        sent.extend(br#"{"type":"transcript","data":{"a":1,"text":"no"},"data_length":13,"payload_length":2}"#);
        sent.push(b'\n');
        sent.extend(br#"{"text":"ok"}"#);
        sent.extend(b"..");
        assert_eq!(answer(&sent).await.ok(), Some(json!({"a": 1, "text": "ok"})));
        assert!(matches!(answer(&sent[..sent.len() - 1]).await, Err(Problem::Closed)));
    }

    #[tokio::test]
    async fn tells_what_is_wrong_with_an_answer() {
        let error = event("error", json!({"text": " no model "}), &[]);
        assert!(matches!(answer(&error).await, Err(Problem::Said(text)) if text == "no model"));
        assert!(matches!(answer(b"").await, Err(Problem::Closed)));
        for other in ["HTTP/1.1 400 Bad Request\r\n", "[1]\n", "{\"type\":\"a\",\"data_length\":99999999}\n"] {
            assert!(matches!(answer(other.as_bytes()).await, Err(Problem::NotWyoming)), "{other}");
        }
        assert!(matches!(answer(&[b'x'; 70_000]).await, Err(Problem::NotWyoming)));
    }

    #[test]
    fn names_the_program_and_its_model() {
        let model = |program: &str, model: &str| {
            let models = json!([{"name": "other", "installed": false}, {"name": model}]);
            name_in(&json!({"asr": [{"name": program, "models": models}]})).unwrap()
        };
        assert_eq!(model("faster-whisper", "base  int8"), "faster-whisper base int8");
        assert_eq!(model("Whisper", "whisper-small"), "whisper-small");
        assert_eq!((model("a", ""), model("", "")), ("a".into(), "Whisper".into()));
        let piper = json!({"asr": [], "tts": [{"name": "piper"}, {"name": "piper"}], "handle": null});
        assert_eq!(name_in(&piper), Err(vec!["piper".to_string()]));
    }

    #[test]
    fn has_a_usual_port() {
        let at = |address| Whisper::at(address).map(|whisper| whisper.at).ok();
        assert_eq!(at("10.0.0.2").as_deref(), Some("10.0.0.2:10300"));
        assert_eq!(at("tcp://[::1]:1234/").as_deref(), Some("[::1]:1234"));
        assert_eq!(at("http://10.0.0.2"), None);
    }

    #[test]
    fn says_what_became_of_a_question() {
        let whisper = Whisper::at("10.0.0.2").unwrap();
        let told = |problem| whisper.explain(problem);
        assert!(told(Problem::Said("no model".into())).ends_with("answered with an error: no model"));
        assert!(told(Problem::NotWyoming).starts_with("10.0.0.2:10300 did not answer in the Wyoming protocol."));
        assert!(told(Problem::Closed).contains("closed the connection") && told(Problem::Late).contains("in time"));
        assert!(told(Problem::Unresolved(network::Unresolved::Unknown)).starts_with("10.0.0.2 could not be found."));
        let refused = io::Error::from(io::ErrorKind::ConnectionRefused);
        assert!(told(Problem::Broken(refused)).contains("needs a port set under Network"));
        let other = told(Problem::Broken(io::ErrorKind::InvalidData.into()));
        assert!(other.starts_with("Could not reach the Whisper server at 10.0.0.2:10300:"));
        assert!(told(Problem::Broken(io::ErrorKind::TimedOut.into())).contains("did not answer in time"));
    }

    /// One that answers the first question with these bytes.
    async fn server(answer: &'static [u8]) -> Whisper {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            stream.write_all(answer).await.unwrap();
        });
        Whisper::at(&format!("127.0.0.1:{port}")).unwrap()
    }

    #[tokio::test]
    async fn names_what_else_a_server_does() {
        let piper = server(b"{\"type\":\"info\",\"data\":{\"tts\":[{\"name\":\"piper\"}]}}\n").await;
        assert!(piper.name().await.unwrap_err().message.contains("does no speech-to-text; it runs piper."));
        let nothing = server(b"{\"type\":\"info\",\"data\":{}}\n").await;
        assert!(nothing.name().await.unwrap_err().message.contains("does no speech-to-text. Home"));
        let broken = server(b"{\"type\":\"info\",\"data_length\":3}\n[1]").await;
        assert!(broken.name().await.unwrap_err().message.contains("Wyoming protocol"));
        let silent = server(b"{\"type\":\"transcript\",\"data\":{}}\n").await;
        assert!(silent.listen(&[0; 4]).await.unwrap_err().message.contains("answered without any text"));
    }
}
