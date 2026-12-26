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
/// own. The variable is the one the Node server takes them from.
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
            let strict = WebPkiServerVerifier::builder_with_provider(known, crypto())
                .build()
                .map_err(|error| Error::new(format!("The certificate authority cannot be used: {error}")))?;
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
        let name = match &self.check {
            Check::Nothing => return Ok(ServerCertVerified::assertion()),
            Check::Authority => {
                verify_server_cert_signed_by_trust_anchor(
                    &ParsedCertificate::try_from(certificate)?,
                    &self.roots,
                    intermediates,
                    now,
                    crypto().signature_verification_algorithms.all,
                )?;
                return Ok(ServerCertVerified::assertion());
            }
            Check::Name(name) => name,
            Check::Everything => server_name,
        };
        self.strict.verify_server_cert(certificate, intermediates, name, ocsp_response, now)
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
