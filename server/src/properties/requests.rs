//! What the path and the address of a request decide: rate limits, and whose word is taken for
//! who is asking.

use super::{check, made_of};
use crate::http::ip::AddressList;
use crate::http::limit::{is_counted, is_signing_in};
use proptest::collection::vec;
use proptest::option;
use proptest::prelude::*;
use proptest::sample::select;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// In any case, with a slash at the end or without, as routes are found either way.
#[test]
fn every_request_that_checks_a_password_is_counted() {
    const ROUTES: [&str; 6] = [
        "/api/auth/login",
        "/api/auth/register",
        "/api/auth/changePassword",
        "/api/auth/header/login",
        "/api/auth/oidc/login",
        "/api/auth/oidc/callback",
    ];
    let path = (select(&ROUTES[..]), vec(any::<bool>(), 32), any::<bool>()).prop_map(|(route, upper, slash)| {
        let spell = |(letter, upper): (char, bool)| if upper { letter.to_ascii_uppercase() } else { letter };
        let path: String = route.chars().zip(upper).map(spell).collect();
        if slash { path + "/" } else { path }
    });
    check(path, |path| {
        prop_assert!(is_counted(&path) && is_signing_in(&path));
        Ok(())
    });
}

fn ipv4() -> impl Strategy<Value = IpAddr> {
    any::<u32>().prop_map(|bits| Ipv4Addr::from(bits).into())
}

/// Of the ranges that proxies have.
fn ipv6() -> impl Strategy<Value = IpAddr> {
    let groups = vec(prop_oneof![Just(0), any::<u16>()], 7);
    (select(&[0x2001, 0x2a00, 0x2606, 0xfc00, 0xfd12][..]), groups).prop_map(|(first, rest)| {
        let groups = std::array::from_fn::<u16, 8, _>(|at| if at == 0 { first } else { rest[at - 1] });
        Ipv6Addr::from(groups).into()
    })
}

type Range = (IpAddr, Option<u8>);

fn range() -> impl Strategy<Value = Range> {
    prop_oneof![(ipv4(), option::of(0..=32u8)), (ipv6(), option::of(16..=128u8))]
}

/// As it could be written in the settings.
fn write((address, prefix): &Range, upper: bool) -> String {
    let address = if upper { address.to_string().to_uppercase() } else { address.to_string() };
    prefix.map_or(address.clone(), |prefix| format!("{address}/{prefix}"))
}

/// Worked out bit by bit.
fn is_in(address: IpAddr, (listed, prefix): &Range) -> bool {
    let bits = |address: IpAddr| match address {
        IpAddr::V4(address) => (u128::from(u32::from(address)) << 96, 32),
        IpAddr::V6(address) => (u128::from(address), 128),
    };
    let ((address, length), (listed, listed_length)) = (bits(address), bits(*listed));
    let differs = (address ^ listed).leading_zeros();
    length == listed_length && differs >= prefix.map_or(length, u32::from)
}

#[test]
fn an_address_is_trusted_only_when_it_is_in_a_listed_range() {
    // Some of the addresses are close to a listed one, which one at random hardly ever is.
    let near =
        (vec((range(), any::<bool>()), 0..=5), prop_oneof![ipv4(), ipv6()], any::<prop::sample::Index>(), 0..128u32);
    check(near, |(ranges, other, which, bit)| {
        let text = ranges.iter().map(|(range, upper)| write(range, *upper)).collect::<Vec<_>>().join(", ");
        let list = AddressList::parse(&text);
        prop_assert!(list.invalid.is_empty(), "{text}");
        let close = ranges.get(which.index(ranges.len().max(1))).map(|((address, _), _)| match address {
            IpAddr::V4(address) => IpAddr::from(Ipv4Addr::from(u32::from(*address) ^ 1 << (bit % 32))),
            IpAddr::V6(address) => IpAddr::from(Ipv6Addr::from(u128::from(*address) ^ 1 << bit)),
        });
        for address in close.into_iter().chain([other]) {
            let expected = ranges.iter().any(|(range, _)| is_in(address, range));
            prop_assert_eq!(list.contains(address), expected, "{} in {}", address, text);
            // The same however a socket for both families writes it.
            if let IpAddr::V4(address) = address {
                prop_assert_eq!(list.contains(address.to_ipv6_mapped().into()), expected, "{} in {}", address, text);
            }
        }
        Ok(())
    });
}

#[test]
fn a_list_has_ranges_and_what_is_not_one() {
    let entry = prop_oneof![range().prop_map(|range| write(&range, false)), made_of("0123456789abcdef.:/% ,-", 12)];
    check(vec(entry, 0..=5).prop_map(|entries| entries.join(",")), |text| {
        let list = AddressList::parse(&text);
        let entries = text.split(',').filter(|entry| !entry.trim().is_empty()).count();
        prop_assert_eq!(list.entries.len() + list.invalid.len(), entries);
        Ok(())
    });
}
