//! A web server of a test's own, for what the server asks others for.

use crate::harness::Folder;
use rcgen::{BasicConstraints, Certificate, CertificateParams, IsCa, Issuer, KeyPair};
use rustls::pki_types::PrivatePkcs8KeyDer;
use rustls::{ServerConfig, ServerConnection, StreamOwned};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

/// Signs the certificates of services. The server under test trusts it when it is given `pem`.
pub struct Authority {
    issuer: Issuer<'static, KeyPair>,
    pub pem: String,
}

impl Authority {
    pub fn new() -> Self {
        let key = KeyPair::generate().unwrap();
        let mut about = CertificateParams::new(Vec::new()).unwrap();
        about.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        let pem = about.self_signed(&key).unwrap().pem();
        Self { issuer: Issuer::new(about, key), pem }
    }

    fn signed(&self, hosts: &[&str]) -> (Certificate, KeyPair) {
        let key = KeyPair::generate().unwrap();
        let about = CertificateParams::new(hosts.iter().map(|host| (*host).into()).collect::<Vec<String>>()).unwrap();
        (about.signed_by(&key, &self.issuer).unwrap(), key)
    }

    /// A certificate for these hosts and its key, as files hold them.
    pub fn pair(&self, hosts: &[&str]) -> (String, String) {
        let (certificate, key) = self.signed(hosts);
        (certificate.pem(), key.serialize_pem())
    }

    fn identity(&self, hosts: &[&str]) -> Arc<ServerConfig> {
        let (certificate, key) = self.signed(hosts);
        let chain = vec![certificate.der().clone()];
        let crypto = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let builder = ServerConfig::builder_with_provider(crypto).with_safe_default_protocol_versions().unwrap();
        let key = PrivatePkcs8KeyDer::from(key.serialize_der()).into();
        Arc::new(builder.with_no_client_auth().with_single_cert(chain, key).unwrap())
    }
}

/// A request it was sent.
#[derive(Clone, Debug)]
pub struct Asked {
    pub path: String,
    /// By their names in lower case.
    pub headers: HashMap<String, String>,
    pub body: String,
}

pub struct Service {
    pub url: String,
    asked: Arc<Mutex<Vec<Asked>>>,
    /// Holds the certificate of who vouches for it. The server under test reads that when it first
    /// needs it, so it has to be there for as long as the service is.
    trusted: Option<Folder>,
}

/// The status, a header or none, and the body.
pub type Reply = (u16, Option<(&'static str, String)>, Vec<u8>);

pub fn json(status: u16, body: &serde_json::Value) -> Reply {
    (status, Some(("Content-Type", "application/json".into())), body.to_string().into())
}

impl Service {
    /// Answers every request for as long as the tests run.
    pub fn start(answer: impl Fn(&Asked) -> Reply + Send + Sync + 'static) -> Self {
        Self::listen(None, answer)
    }

    /// The same over TLS, as these hosts. It is reached at its address when `localhost` is one of
    /// them, and as a proxy otherwise.
    pub fn secure(
        authority: &Authority,
        hosts: &[&str],
        answer: impl Fn(&Asked) -> Reply + Send + Sync + 'static,
    ) -> Self {
        let trusted = Folder::new();
        trusted.write("authority.pem", &authority.pem);
        Self { trusted: Some(trusted), ..Self::listen(Some(authority.identity(hosts)), answer) }
    }

    fn listen(tls: Option<Arc<ServerConfig>>, answer: impl Fn(&Asked) -> Reply + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let url = if tls.is_some() { format!("https://localhost:{port}") } else { format!("http://127.0.0.1:{port}") };
        let asked = Arc::new(Mutex::new(Vec::new()));
        let (answer, kept) = (Arc::new(answer), asked.clone());
        thread::spawn(move || {
            for stream in listener.incoming() {
                let (tls, answer, kept) = (tls.clone(), answer.clone(), kept.clone());
                thread::spawn(move || {
                    let mut stream = stream.unwrap();
                    let handle = |asked: &Asked| {
                        kept.lock().unwrap().push(asked.clone());
                        answer(asked)
                    };
                    let Some(tls) = tls else { return serve(stream, handle) };
                    // Asked to be a proxy, it is where the connection leads as well. What follows
                    // the request is not read with it.
                    let mut first = [0];
                    if stream.peek(&mut first).is_ok() && first == *b"C" {
                        let _ = read(&mut BufReader::with_capacity(1, &stream));
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\n\r\n");
                    }
                    serve(StreamOwned::new(ServerConnection::new(tls).unwrap(), stream), handle);
                });
            }
        });
        Self { url, asked, trusted: None }
    }

    /// Where it is reached as a proxy.
    pub fn proxy(&self) -> String {
        self.url.replace("https://localhost", "http://127.0.0.1")
    }

    /// What `NODE_EXTRA_CA_CERTS` is to be for one over TLS.
    pub fn certificate(&self) -> String {
        self.trusted.as_ref().unwrap().at("authority.pem").to_str().unwrap().into()
    }

    /// What it was asked for so far.
    pub fn asked(&self) -> Vec<Asked> {
        self.asked.lock().unwrap().clone()
    }
}

fn serve(stream: impl Read + Write, handle: impl Fn(&Asked) -> Reply) {
    let mut stream = BufReader::new(stream);
    let Some(asked) = read(&mut stream) else { return };
    let (status, header, body) = handle(&asked);
    let header = header.map(|(name, value)| format!("{name}: {value}\r\n")).unwrap_or_default();
    let head = format!("HTTP/1.1 {status} OK\r\n{header}Content-Length: {}\r\n", body.len());
    let stream = stream.get_mut();
    let _ = write!(stream, "{head}Connection: close\r\n\r\n");
    let _ = stream.write_all(&body);
    let _ = stream.flush();
}

fn read(reader: &mut impl BufRead) -> Option<Asked> {
    let mut lines = Vec::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).ok().filter(|length| *length > 0)?;
        match line.trim_end() {
            "" => break,
            line => lines.push(line.to_owned()),
        }
    }
    let path = lines.first()?.split(' ').nth(1)?.to_owned();
    let headers = lines[1..].iter().filter_map(|line| line.split_once(": "));
    let headers: HashMap<_, _> = headers.map(|(name, value)| (name.to_lowercase(), value.to_owned())).collect();
    let length = headers.get("content-length").map_or(0, |length| length.parse().unwrap());
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    Some(Asked { path, headers, body: String::from_utf8_lossy(&body).into_owned() })
}
