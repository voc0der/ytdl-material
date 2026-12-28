//! Media only ever goes to a machine of the local network.

use crate::http::ip::AddressList;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use std::error::Error;
use std::net::{IpAddr, SocketAddr};
use std::sync::LazyLock;
use std::{fmt, io, iter};
use url::Url;

static LOCAL: LazyLock<AddressList> = LazyLock::new(|| {
    AddressList::parse("127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,::1,fc00::/7")
});

/// The host of an address, without the brackets that one of IPv6 has.
pub fn host(url: &Url) -> &str {
    url.host_str().unwrap_or("").trim_matches(['[', ']'])
}

/// Whether an address names a machine elsewhere by its number. Whether a name does is only known
/// once it is looked up, which is done as it is connected to.
pub fn is_elsewhere(url: &Url) -> bool {
    host(url).parse::<IpAddr>().is_ok_and(|address| !LOCAL.contains(address))
}

/// Why a name leads nowhere.
#[derive(Debug)]
pub enum Unresolved {
    Elsewhere(String),
    Unknown,
}

impl fmt::Display for Unresolved {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Elsewhere(name) => write!(
                f,
                "{name} resolves to an address outside the local network. AI servers must be on a loopback or \
                 private network address."
            ),
            Self::Unknown => f.write_str("the name could not be found"),
        }
    }
}

impl Error for Unresolved {}

/// Where a name leads, which has to be on the local network with every address it has. It is
/// connected to at these, and not looked up again.
pub async fn look_up(name: &str, port: u16) -> Result<Vec<SocketAddr>, Unresolved> {
    let found: Vec<_> = tokio::net::lookup_host((name, port)).await.map_err(|_| Unresolved::Unknown)?.collect();
    if found.is_empty() || found.iter().any(|address| !LOCAL.contains(address.ip())) {
        return Err(Unresolved::Elsewhere(name.into()));
    }
    Ok(found)
}

/// Looks names up for a client that is to stay on the local network.
pub struct LocalNames;

impl Resolve for LocalNames {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move { Ok(Box::new(look_up(name.as_str(), 0).await?.into_iter()) as Addrs) })
    }
}

/// What is behind an error. One that holds another gives the source of that as its own, and so
/// passes over it.
fn below<'a>(error: &'a (dyn Error + 'static)) -> Option<&'a (dyn Error + 'static)> {
    match error.downcast_ref::<io::Error>().and_then(io::Error::get_ref) {
        Some(held) => Some(held),
        None => error.source(),
    }
}

fn causes<'a>(error: &'a (dyn Error + 'static)) -> impl Iterator<Item = &'a (dyn Error + 'static)> {
    iter::successors(Some(error), |error| below(*error))
}

/// Why a server could not be reached, in words that help. None when its own are the best there are.
pub fn explain(error: &(dyn Error + 'static), at: &str, name: &str, server: &str) -> Option<String> {
    causes(error).find_map(|cause| {
        if let Some(unresolved) = cause.downcast_ref::<Unresolved>() {
            return Some(match unresolved {
                Unresolved::Elsewhere(_) => unresolved.to_string(),
                Unresolved::Unknown => format!(
                    "{name} could not be found. Check the address; in Docker, localhost is the app's own container."
                ),
            });
        }
        match cause.downcast_ref::<io::Error>()?.kind() {
            io::ErrorKind::ConnectionRefused => Some(format!(
                "Nothing is listening at {at}. Check the address and port, and that the server is running."
            )),
            io::ErrorKind::TimedOut => Some(no_answer(at, server)),
            io::ErrorKind::HostUnreachable | io::ErrorKind::NetworkUnreachable => {
                Some(format!("{at} cannot be reached from the app server."))
            }
            _ => None,
        }
    })
}

pub fn no_answer(at: &str, server: &str) -> String {
    format!("The {server} at {at} did not answer in time.")
}

/// What is wrong with a server's certificate, if that is what kept it from being asked.
pub fn certificate_problem(error: &(dyn Error + 'static)) -> Option<String> {
    let mut problems = causes(error).filter_map(|cause| cause.downcast_ref::<rustls::Error>());
    problems.find(|problem| matches!(problem, rustls::Error::InvalidCertificate(_))).map(ToString::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_the_local_network_is_looked_up() {
        assert!(look_up("localhost", 80).await.is_ok_and(|found| found[0].port() == 80));
        // A number leads elsewhere as well as a name does.
        assert!(matches!(look_up("8.8.8.8", 80).await, Err(Unresolved::Elsewhere(_))));
        assert!(matches!(look_up("134744072", 80).await, Err(Unresolved::Elsewhere(_))));
        assert!(matches!(look_up("no such name", 80).await, Err(Unresolved::Unknown)));
    }

    #[test]
    fn says_what_to_do_about_it() {
        let explain = |error: io::Error| explain(&error, "a:80", "a", "AI server");
        assert!(explain(io::ErrorKind::ConnectionRefused.into()).unwrap().starts_with("Nothing is listening at a:80."));
        assert!(explain(io::Error::other(io::Error::from(io::ErrorKind::TimedOut))).unwrap().contains("in time"));
        assert_eq!(explain(io::ErrorKind::InvalidData.into()), None);
        let tls = rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer);
        assert!(certificate_problem(&io::Error::other(tls)).unwrap().contains("UnknownIssuer"));
    }

    #[test]
    fn says_why_a_name_leads_nowhere() {
        let told = |error: Unresolved| explain(&io::Error::other(error), "ai.lan:80", "ai.lan", "AI server").unwrap();
        assert!(told(Unresolved::Unknown).starts_with("ai.lan could not be found. Check the address"));
        assert!(told(Unresolved::Elsewhere("ai.lan".into())).contains("outside the local network"));
        assert_eq!(Unresolved::Unknown.to_string(), "the name could not be found");
        let far = explain(&io::Error::from(io::ErrorKind::HostUnreachable), "10.0.0.9:80", "10.0.0.9", "AI server");
        assert_eq!(far.unwrap(), "10.0.0.9:80 cannot be reached from the app server.");
    }
}
