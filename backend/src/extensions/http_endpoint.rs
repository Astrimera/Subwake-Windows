use crate::error::{Fault, Result};
use reqwest::{Client, Url};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::OnceLock;
use std::time::Duration;

#[cfg(test)]
mod tests;

fn loopback_http(url: &Url) -> bool {
    url.scheme() == "http"
        && url.host_str().is_some_and(|host| {
            host == "localhost"
                || host
                    .trim_matches(['[', ']'])
                    .parse::<IpAddr>()
                    .is_ok_and(|address| address.is_loopback())
        })
}

pub(super) fn permits_credentials(url: &Url) -> bool {
    url.scheme() == "https" || loopback_http(url)
}

pub(super) fn client<'a>(default: &'a Client, url: &Url) -> Result<&'a Client> {
    if !loopback_http(url) {
        return Ok(default);
    }
    // The plaintext exception is only safe if the connection actually stays on this host.
    static DIRECT: OnceLock<reqwest::Result<Client>> = OnceLock::new();
    DIRECT
        .get_or_init(|| {
            Client::builder()
                .no_proxy()
                .resolve_to_addrs(
                    "localhost",
                    &[
                        SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                        SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
                    ],
                )
                .connect_timeout(Duration::from_secs(12))
                .read_timeout(Duration::from_secs(90))
                .redirect(reqwest::redirect::Policy::none())
                .build()
        })
        .as_ref()
        .map_err(Fault::internal)
}
