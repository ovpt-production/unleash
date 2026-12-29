// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use super::*;

#[test]
fn cldb_505_accepts_ipv6_loopback_webdriver_url_and_rejects_non_loopback() {
    let ipv6_loopback = Url::parse("http://[::1]:9515").unwrap();
    validate_loopback_webdriver_url(&ipv6_loopback).expect(
        "CLDB-505: http://[::1]:9515 doit etre accepte comme endpoint WebDriver loopback IPv6",
    );

    // Temoins loopback legitimes.
    validate_loopback_webdriver_url(&Url::parse("http://127.0.0.1:9515").unwrap())
        .expect("temoin: 127.0.0.1 accepte");
    validate_loopback_webdriver_url(&Url::parse("http://localhost:9515").unwrap())
        .expect("temoin: localhost accepte");
    validate_loopback_webdriver_url(&Url::parse("http://LOCALHOST:9515").unwrap())
        .expect("temoin: LOCALHOST accepte");

    // Non-loopback toujours refuses.
    for bad in [
        "http://[::2]:9515",
        "http://192.168.1.10:9515",
        "http://example.com:9515",
        "https://[::1]:9515",
    ] {
        assert!(
            validate_loopback_webdriver_url(&Url::parse(bad).unwrap()).is_err(),
            "CLDB-505: {bad} doit rester refuse"
        );
    }
}
