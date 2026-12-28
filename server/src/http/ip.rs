//! Lists of addresses and ranges, for the settings that name a reverse proxy, and the address
//! a request came from once the trusted ones among them are looked past.

use crate::error::{Error, Result};
use ipnet::IpNet;
use std::net::IpAddr;

/// The address as it is listed: an IPv4 peer on a dual-stack socket arrives as ::ffff:a.b.c.d.
pub fn normalize(address: IpAddr) -> IpAddr {
    address.to_canonical()
}

#[derive(Clone)]
pub struct Entry {
    pub text: String,
    pub net: IpNet,
}

#[derive(Clone, Default)]
pub struct AddressList {
    pub entries: Vec<Entry>,
    /// What is in the list but is not an address or a range.
    pub invalid: Vec<String>,
}

impl AddressList {
    pub fn parse(text: &str) -> Self {
        let mut list = Self::default();
        for text in text.split(',').map(str::trim).filter(|text| !text.is_empty()) {
            match parse_entry(text) {
                Some(net) => list.entries.push(Entry { text: text.into(), net }),
                None => list.invalid.push(text.into()),
            }
        }
        list
    }

    pub fn contains(&self, address: IpAddr) -> bool {
        let address = normalize(address);
        self.entries.iter().any(|entry| entry.net.contains(&address))
    }
}

fn parse_entry(text: &str) -> Option<IpNet> {
    let (address, prefix) = match text.split_once('/') {
        Some((address, prefix)) => (address, Some(prefix)),
        None => (text, None),
    };
    let address = normalize(address.trim().parse().ok()?);
    let longest = if address.is_ipv6() { 128 } else { 32 };
    let prefix = match prefix {
        Some(digits) if digits.bytes().all(|byte| byte.is_ascii_digit()) => digits.parse().ok()?,
        Some(_) => return None,
        None => longest,
    };
    IpNet::new(address, prefix).ok()
}

/// Whose X-Forwarded-For is believed.
pub enum TrustProxy {
    Nobody,
    Everybody,
    /// This many of the nearest addresses.
    Hops(usize),
    Listed(AddressList),
}

impl TrustProxy {
    /// Reads the ytdl_trust_proxy variable, or None when it says nothing.
    pub fn parse(text: &str) -> Result<Option<Self>> {
        let text = text.trim();
        Ok(Some(match text.to_lowercase().as_str() {
            "" => return Ok(None),
            "true" => Self::Everybody,
            "false" => Self::Nobody,
            digits if digits.bytes().all(|byte| byte.is_ascii_digit()) => {
                Self::Hops(digits.parse().unwrap_or(usize::MAX))
            }
            _ => {
                let expanded = text
                    .split(',')
                    .map(|entry| match entry.trim() {
                        "loopback" => "127.0.0.1/8,::1/128",
                        "linklocal" => "169.254.0.0/16,fe80::/10",
                        "uniquelocal" => "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7",
                        entry => entry,
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                let list = AddressList::parse(&expanded);
                if !list.invalid.is_empty() {
                    return Err(Error::new(format!(
                        "ytdl_trust_proxy has entries that are not IP addresses or CIDR ranges: {}",
                        list.invalid.join(", ")
                    )));
                }
                Self::Listed(list)
            }
        }))
    }

    fn trusts(&self, address: &str, hop: usize) -> bool {
        match self {
            Self::Nobody => false,
            Self::Everybody => true,
            Self::Hops(hops) => hop < *hops,
            Self::Listed(list) => address.parse().is_ok_and(|address| list.contains(address)),
        }
    }

    /// Whether the machine that opened a connection is a trusted proxy.
    pub fn trusts_peer(&self, peer: IpAddr) -> bool {
        self.trusts(&peer.to_string(), 0)
    }

    /// The nearest address that is not a trusted proxy: the client's, as far as can be told.
    pub fn client(&self, peer: IpAddr, forwarded_for: &str) -> String {
        let mut client = peer.to_string();
        let forwarded = forwarded_for.rsplit(',').map(str::trim).filter(|address| !address.is_empty());
        for (hop, address) in forwarded.enumerate() {
            if !self.trusts(&client, hop) {
                break;
            }
            client = address.to_string();
        }
        client
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_each_family_as_it_is_written() {
        let list = AddressList::parse("10.0.0.0/8, fd00::/8,192.168.1.5, proxy.lan, 1.2.3.4/33, 1.2.3.4/-1");
        assert_eq!(list.invalid, ["proxy.lan", "1.2.3.4/33", "1.2.3.4/-1"]);
        for (address, listed) in [
            ("10.2.3.4", true),
            ("::ffff:10.2.3.4", true),
            ("fd12::1", true),
            ("2001:db8::99", false),
            ("192.168.1.5", true),
            ("192.168.1.6", false),
        ] {
            assert_eq!(list.contains(address.parse().unwrap()), listed, "{address}");
        }
    }

    #[test]
    fn looks_past_trusted_proxies_only() {
        let client = |setting: &str, forwarded: &str| {
            let trust = TrustProxy::parse(setting).unwrap().unwrap_or(TrustProxy::Nobody);
            trust.client("127.0.0.1".parse().unwrap(), forwarded)
        };
        assert_eq!(client("", "9.9.9.9"), "127.0.0.1");
        assert_eq!(client("true", "9.9.9.9, 10.0.0.1"), "9.9.9.9");
        assert_eq!(client("1", "9.9.9.9, 10.0.0.1"), "10.0.0.1");
        assert_eq!(client("loopback", "9.9.9.9, 10.0.0.1"), "10.0.0.1");
        assert_eq!(client("loopback, 10.0.0.0/8", "8.8.8.8, 9.9.9.9, 10.0.0.1"), "9.9.9.9");
        assert!(TrustProxy::parse("proxy.lan").is_err());
    }

    #[test]
    fn reads_every_way_to_name_a_proxy() {
        let trusts =
            |setting: &str, peer: &str| TrustProxy::parse(setting).unwrap().unwrap().trusts_peer(peer.parse().unwrap());
        assert!(trusts("linklocal", "fe80::1") && !trusts("linklocal", "10.0.0.1"));
        assert!(trusts("uniquelocal", "172.20.0.1") && trusts("true", "9.9.9.9") && !trusts("False", "127.0.0.1"));
        assert!(trusts("2", "9.9.9.9") && !trusts("0", "9.9.9.9"));
    }
}
