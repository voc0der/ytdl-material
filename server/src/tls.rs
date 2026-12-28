//! Encrypted connections to other servers, and whose certificates are believed.

use crate::error::{Error, Result};
use crate::log;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::{WebPkiServerVerifier, verify_server_cert_signed_by_trust_anchor};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::server::ParsedCertificate;
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
use std::path::Path;
use std::sync::Arc;

/// Certificates to trust besides the usual ones, for an install behind a proxy that signs its
/// own. Installs from before 1.5.0 name them in this variable.
const EXTRA_CERTIFICATES: &str = "NODE_EXTRA_CA_CERTS";

/// The cryptography of every TLS connection.
pub fn crypto() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::aws_lc_rs::default_provider())
}

#[derive(Clone, PartialEq, Debug)]
pub enum Check {
    Nothing,
    /// Who signed the certificate, but not which host it is for.
    Authority,
    /// That it is for another host than the one connected to.
    Name(ServerName<'static>),
    Everything,
}

/// The certificate and key a client shows of itself.
pub type Identity = (Vec<CertificateDer<'static>>, PrivateKeyDer<'static>);

pub fn certificates(pem: &[u8]) -> Result<Vec<CertificateDer<'static>>> {
    Ok(rustls_pemfile::certs(&mut &pem[..]).collect::<std::io::Result<_>>()?)
}

pub fn private_key(pem: &[u8]) -> Result<PrivateKeyDer<'static>> {
    rustls_pemfile::private_key(&mut &pem[..])?.ok_or_else(|| Error::new("There is no private key in it"))
}

pub fn read(path: impl AsRef<Path>) -> Result<Vec<u8>> {
    let path = path.as_ref();
    std::fs::read(path).map_err(|error| Error::from(error).context(path.display()))
}

/// A store of just these.
pub fn roots(certificates: Vec<CertificateDer<'static>>) -> Result<RootCertStore> {
    let mut roots = RootCertStore::empty();
    for certificate in certificates {
        roots.add(certificate)?;
    }
    Ok(roots)
}

pub fn usual_roots() -> RootCertStore {
    let mut usual = RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    let Some(path) = std::env::var_os(EXTRA_CERTIFICATES).filter(|path| !path.is_empty()) else { return usual };
    match read(path).and_then(|pem| roots(certificates(&pem)?)) {
        Ok(extra) => usual.roots.extend(extra.roots),
        Err(error) => log::warn(format!("The certificates of {EXTRA_CERTIFICATES} cannot be read: {error}")),
    }
    usual
}

pub fn client(check: Check, roots: RootCertStore, identity: Option<Identity>) -> Result<ClientConfig> {
    let roots = Arc::new(roots);
    let builder = ClientConfig::builder_with_provider(crypto()).with_safe_default_protocol_versions()?;
    let builder = match check {
        Check::Everything => builder.with_root_certificates(roots),
        check => {
            // Its signatures are checked whatever else is not. That needs an authority to be named.
            let known = if roots.is_empty() { Arc::new(usual_roots()) } else { roots.clone() };
            let strict = WebPkiServerVerifier::builder_with_provider(known, crypto()).build()?;
            builder.dangerous().with_custom_certificate_verifier(Arc::new(Relaxed { check, roots, strict }))
        }
    };
    Ok(match identity {
        Some((certificates, key)) => builder.with_client_auth_cert(certificates, key)?,
        None => builder.with_no_client_auth(),
    })
}

/// A client as a connection string describes it: the authority to trust, or "system" for the usual
/// ones, and the certificate and key to show.
pub fn client_with_files(
    check: Check,
    root: Option<&str>,
    certificate: Option<&str>,
    key: Option<&str>,
) -> Result<ClientConfig> {
    let roots = match root.filter(|root| *root != "system") {
        Some(path) => roots(certificates(&read(path)?)?)?,
        None => usual_roots(),
    };
    let identity = match (certificate, key) {
        (Some(certificate), Some(key)) => {
            Some((certificates(&read(certificate)?)?, private_key(&read(key)?).map_err(|error| error.context(key))?))
        }
        _ => None,
    };
    client(check, roots, identity)
}

/// Checks something other than a browser would, for the settings that ask for it.
#[derive(Debug)]
struct Relaxed {
    check: Check,
    roots: Arc<RootCertStore>,
    strict: Arc<WebPkiServerVerifier>,
}

impl ServerCertVerifier for Relaxed {
    fn verify_server_cert(
        &self,
        certificate: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        let name = if let Check::Name(name) = &self.check { name } else { server_name };
        match self.check {
            Check::Nothing => Ok(ServerCertVerified::assertion()),
            Check::Authority => verify_server_cert_signed_by_trust_anchor(
                &ParsedCertificate::try_from(certificate)?,
                &self.roots,
                intermediates,
                now,
                crypto().signature_verification_algorithms.all,
            )
            .map(|()| ServerCertVerified::assertion()),
            _ => self.strict.verify_server_cert(certificate, intermediates, name, ocsp_response, now),
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        self.strict.verify_tls12_signature(message, certificate, signature)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        self.strict.verify_tls13_signature(message, certificate, signature)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.strict.supported_verify_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use rcgen::{BasicConstraints, CertificateParams, IsCa, Issuer, KeyPair};
    use rustls::server::WebPkiClientVerifier;
    use rustls::version::TLS12;
    use rustls::{ClientConnection, ServerConfig, ServerConnection};

    struct Authority {
        issuer: Issuer<'static, KeyPair>,
        pem: String,
    }

    impl Authority {
        fn new() -> Self {
            let key = KeyPair::generate().unwrap();
            let mut about = CertificateParams::new(Vec::new()).unwrap();
            about.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
            let pem = about.self_signed(&key).unwrap().pem();
            Self { issuer: Issuer::new(about, key), pem }
        }

        /// A certificate for a host and its key, as files have them.
        fn sign(&self, host: &str) -> (String, String) {
            let key = KeyPair::generate().unwrap();
            let certificate = CertificateParams::new(vec![host.into()]).unwrap().signed_by(&key, &self.issuer);
            (certificate.unwrap().pem(), key.serialize_pem())
        }

        fn roots(&self) -> RootCertStore {
            roots(certificates(self.pem.as_bytes()).unwrap()).unwrap()
        }

        /// A server for a host. It wants its clients to have a certificate too when it is told so.
        fn server(&self, host: &str, asks: bool) -> ServerConfig {
            let (certificate, key) = self.sign(host);
            let chain = certificates(certificate.as_bytes()).unwrap();
            let builder = ServerConfig::builder_with_provider(crypto()).with_safe_default_protocol_versions().unwrap();
            let builder = if asks {
                let verifier = WebPkiClientVerifier::builder_with_provider(Arc::new(self.roots()), crypto());
                builder.with_client_cert_verifier(verifier.build().unwrap())
            } else {
                builder.with_no_client_auth()
            };
            builder.with_single_cert(chain, private_key(key.as_bytes()).unwrap()).unwrap()
        }
    }

    fn name(host: &str) -> ServerName<'static> {
        ServerName::try_from(host.to_string()).unwrap()
    }

    /// Whether a client and a server come to terms, as they do over a connection to a host.
    fn connects(client: ClientConfig, server: ServerConfig, host: &str) -> bool {
        let mut client = ClientConnection::new(Arc::new(client), name(host)).unwrap();
        let mut server = ServerConnection::new(Arc::new(server)).unwrap();
        for _ in 0..10 {
            let (mut asked, mut answered) = (Vec::new(), Vec::new());
            while client.wants_write() {
                client.write_tls(&mut asked).unwrap();
            }
            while !asked.is_empty() && server.read_tls(&mut &asked.split_off(0)[..]).unwrap() > 0 {}
            if server.process_new_packets().is_err() {
                return false;
            }
            while server.wants_write() {
                server.write_tls(&mut answered).unwrap();
            }
            while !answered.is_empty() && client.read_tls(&mut &answered.split_off(0)[..]).unwrap() > 0 {}
            if client.process_new_packets().is_err() {
                return false;
            }
        }
        !client.is_handshaking() && !server.is_handshaking()
    }

    #[test]
    fn a_certificate_is_checked_as_much_as_is_asked() {
        let (ours, theirs) = (Authority::new(), Authority::new());
        let check = |check: Check, by: &Authority, host: &str| {
            let client = client(check, ours.roots(), None).unwrap();
            connects(client, by.server("db.example", false), host)
        };
        assert!(check(Check::Everything, &ours, "db.example"));
        assert!(!check(Check::Everything, &ours, "other.example"));
        assert!(!check(Check::Everything, &theirs, "db.example"));
        // Who signed it, and not for whom.
        assert!(check(Check::Authority, &ours, "other.example"));
        assert!(!check(Check::Authority, &theirs, "db.example"));
        // For the host that is named, and not the one that is connected to.
        assert!(check(Check::Name(name("db.example")), &ours, "10.0.0.1"));
        assert!(!check(Check::Name(name("other.example")), &ours, "db.example"));
        assert!(!check(Check::Name(name("db.example")), &theirs, "db.example"));
        assert!(check(Check::Nothing, &theirs, "other.example"));
    }

    #[test]
    fn a_client_shows_the_certificate_its_files_hold() {
        let (authority, dir) = (Authority::new(), TempDir::new());
        let (certificate, key) = authority.sign("client.example");
        let write = |name: &str, text: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, text).unwrap();
            path.to_str().unwrap().to_string()
        };
        let root = write("root.pem", &authority.pem);
        let (certificate, key) = (write("client.pem", &certificate), write("client.key", &key));
        let with = |certificate: Option<&str>, key: Option<&str>| {
            client_with_files(Check::Everything, Some(&root), certificate, key)
        };
        let shows = |client: ClientConfig| connects(client, authority.server("db.example", true), "db.example");
        assert!(shows(with(Some(&certificate), Some(&key)).unwrap()));
        assert!(!shows(with(None, None).unwrap()));
        assert!(!shows(client_with_files(Check::Everything, Some("system"), Some(&certificate), Some(&key)).unwrap()));

        // What is wrong with a file is said with its name.
        let fails = |certificate: &str, key: &str| with(Some(certificate), Some(key)).err().unwrap().to_string();
        assert!(fails("/not/there.pem", &key).contains("/not/there.pem"));
        let error = fails(&certificate, &certificate);
        assert!(error.contains("client.pem") && error.contains("There is no private key in it"), "{error}");
    }

    #[test]
    fn a_server_that_only_speaks_tls_1_2_is_checked_as_well() {
        let (ours, theirs) = (Authority::new(), Authority::new());
        let check = |check: Check, by: &Authority| {
            let (certificate, key) = by.sign("db.example");
            let chain = certificates(certificate.as_bytes()).unwrap();
            let server = ServerConfig::builder_with_provider(crypto()).with_protocol_versions(&[&TLS12]).unwrap();
            let server = server.with_no_client_auth().with_single_cert(chain, private_key(key.as_bytes()).unwrap());
            connects(client(check, ours.roots(), None).unwrap(), server.unwrap(), "other.example")
        };
        assert!(check(Check::Nothing, &theirs) && check(Check::Authority, &ours));
        assert!(!check(Check::Authority, &theirs) && !check(Check::Everything, &ours));
    }
}
