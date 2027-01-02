//! Fast loopback probing and `localhost` connection helpers.
//!
//! On Windows, `getaddrinfo("localhost")` returns `::1` before `127.0.0.1`, and every refused
//! loopback TCP connect retries SYN for ~2 seconds before failing with `ConnectionRefused`.
//! Reading the local TCP listening tables (`GetTcpTable`/`GetTcp6Table` in `iphlpapi.dll`) lets
//! Iris skip refused loopback connects and prefer whichever address family actually listens on
//! that port, while preserving IPv6-only `[::1]`, IPv4-only `127.0.0.1`, dual-stack, and
//! non-localhost targets with clean fallback to ordinary `TcpStream::connect` / OS DNS.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::time::timeout;

#[cfg(any(windows, test))]
const NO_ERROR: u32 = 0;
#[cfg(any(windows, test))]
const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
#[cfg(any(windows, test))]
const ERROR_NO_DATA: u32 = 232;
#[cfg(any(windows, test))]
const MIB_TCP_STATE_LISTEN: u32 = 2;
#[cfg(any(windows, test))]
const V4_ROW_WORDS: usize = 5;
#[cfg(any(windows, test))]
const V6_ROW_WORDS: usize = 13;
#[cfg(windows)]
const INITIAL_TABLE_BYTES: usize = 16 * 1024;
#[cfg(any(windows, test))]
const RETRY_HEADROOM_BYTES: usize = 4 * 1024;
#[cfg(any(windows, test))]
const MAX_TABLE_BYTES: usize = 16 * 1024 * 1024;
#[cfg(any(windows, test))]
const MAX_TABLE_ATTEMPTS: usize = 4;

#[cfg(test)]
tokio::task_local! {
    static TEST_CONNECT_COUNT: std::sync::Arc<std::sync::atomic::AtomicUsize>;
}

fn record_connect_attempt() {
    #[cfg(test)]
    let _ = TEST_CONNECT_COUNT.try_with(|count| {
        count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    });
}

#[cfg(windows)]
const WSAECONNREFUSED: i32 = 10061;

#[cfg(windows)]
fn connection_refused_error() -> io::Error {
    io::Error::from_raw_os_error(WSAECONNREFUSED)
}

#[cfg(windows)]
fn has_proxy_env() -> bool {
    const VARS: [&str; 6] = [
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ];
    VARS.iter()
        .any(|name| std::env::var_os(name).is_some_and(|v| !v.is_empty()))
}

#[cfg(windows)]
tokio::task_local! {
    static LOCALHOST_PORT: u16;
}

#[cfg(any(windows, test))]
fn fetch_table_with_retry<F>(initial_bytes: usize, mut call: F) -> Option<Vec<u32>>
where
    F: FnMut(&mut [u32], &mut u32) -> u32,
{
    let mut words = vec![0u32; initial_bytes.max(4).div_ceil(4)];
    for _ in 0..MAX_TABLE_ATTEMPTS {
        let capacity_bytes = u32::try_from(words.len().saturating_mul(4)).ok()?;
        let mut size_bytes = capacity_bytes;
        match call(&mut words, &mut size_bytes) {
            NO_ERROR => return Some(words),
            ERROR_NO_DATA => return Some(Vec::new()),
            ERROR_INSUFFICIENT_BUFFER => {
                let next_bytes = (size_bytes as usize)
                    .max(words.len().saturating_mul(4))
                    .saturating_add(RETRY_HEADROOM_BYTES);
                if next_bytes > MAX_TABLE_BYTES {
                    return None;
                }
                words.resize(next_bytes.div_ceil(4), 0);
            }
            _ => return None,
        }
    }
    None
}

#[cfg(any(windows, test))]
fn parse_v4_listen(words: &[u32], target: Ipv4Addr, port: u16) -> Option<bool> {
    if words.is_empty() {
        return Some(false);
    }
    let count = words[0] as usize;
    let needed = 1usize.checked_add(count.checked_mul(V4_ROW_WORDS)?)?;
    if needed > words.len() {
        return None;
    }
    for row in words[1..needed].chunks_exact(V4_ROW_WORDS) {
        if row[0] != MIB_TCP_STATE_LISTEN {
            continue;
        }
        let port_bytes = row[2].to_ne_bytes();
        let local_port = u16::from_be_bytes([port_bytes[0], port_bytes[1]]);
        if local_port != port {
            continue;
        }
        let local_ip = Ipv4Addr::from(row[1].to_ne_bytes());
        if local_ip.is_unspecified() || local_ip == target {
            return Some(true);
        }
    }
    Some(false)
}

#[cfg(any(windows, test))]
fn parse_v6_listen(words: &[u32], target: Ipv6Addr, port: u16) -> Option<bool> {
    if words.is_empty() {
        return Some(false);
    }
    let count = words[0] as usize;
    let needed = 1usize.checked_add(count.checked_mul(V6_ROW_WORDS)?)?;
    if needed > words.len() {
        return None;
    }
    for row in words[1..needed].chunks_exact(V6_ROW_WORDS) {
        if row[0] != MIB_TCP_STATE_LISTEN {
            continue;
        }
        let port_bytes = row[6].to_ne_bytes();
        let local_port = u16::from_be_bytes([port_bytes[0], port_bytes[1]]);
        if local_port != port {
            continue;
        }
        let mut ip_bytes = [0u8; 16];
        for (idx, word) in row[1..5].iter().enumerate() {
            ip_bytes[idx * 4..(idx + 1) * 4].copy_from_slice(&word.to_ne_bytes());
        }
        let local_ip = Ipv6Addr::from(ip_bytes);
        if local_ip.is_unspecified() || local_ip == target {
            return Some(true);
        }
    }
    Some(false)
}

#[cfg(windows)]
mod win_tcp_table {
    use super::*;

    #[link(name = "iphlpapi")]
    extern "system" {
        fn GetTcpTable(tcp_table: *mut u8, size_pointer: *mut u32, order: i32) -> u32;
        fn GetTcp6Table(tcp_table: *mut u8, size_pointer: *mut u32, order: i32) -> u32;
    }

    pub(super) fn read_v4() -> Option<Vec<u32>> {
        fetch_table_with_retry(INITIAL_TABLE_BYTES, |words, size| unsafe {
            GetTcpTable(words.as_mut_ptr().cast::<u8>(), size, 0)
        })
    }

    pub(super) fn read_v6() -> Option<Vec<u32>> {
        fetch_table_with_retry(INITIAL_TABLE_BYTES, |words, size| unsafe {
            GetTcp6Table(words.as_mut_ptr().cast::<u8>(), size, 0)
        })
    }
}

#[cfg(windows)]
fn tcp_table_may_listen(addr: SocketAddr) -> Option<bool> {
    match addr.ip() {
        IpAddr::V4(ip) => {
            let words = win_tcp_table::read_v4()?;
            parse_v4_listen(&words, ip, addr.port())
        }
        IpAddr::V6(ip) => {
            let words = win_tcp_table::read_v6()?;
            parse_v6_listen(&words, ip, addr.port())
        }
    }
}

#[cfg(windows)]
fn listening_families(port: u16) -> Option<(bool, bool)> {
    let v4_words = win_tcp_table::read_v4()?;
    let v6_words = win_tcp_table::read_v6()?;
    let v4 = parse_v4_listen(&v4_words, Ipv4Addr::LOCALHOST, port)?;
    let v6 = parse_v6_listen(&v6_words, Ipv6Addr::LOCALHOST, port)?;
    Some((v4, v6))
}

async fn tcp_connect(addr: SocketAddr) -> io::Result<TcpStream> {
    record_connect_attempt();
    TcpStream::connect(addr).await
}

#[cfg(any(feature = "desktop", test))]
async fn tcp_connect_probe(addr: SocketAddr, budget: Duration) -> Option<bool> {
    match timeout(budget, tcp_connect(addr)).await {
        Ok(Ok(_)) => Some(true),
        Ok(Err(err)) if err.kind() == io::ErrorKind::ConnectionRefused => Some(false),
        _ => None,
    }
}

/// Probes whether `addr` accepts TCP connections within `budget`.
/// Returns `Some(true)` if open, `Some(false)` if refused/not listening, `None` if unverifiable.
#[cfg(any(feature = "desktop", test))]
pub(crate) async fn probe_port(addr: SocketAddr, budget: Duration) -> Option<bool> {
    #[cfg(windows)]
    if addr.ip().is_loopback() && tcp_table_may_listen(addr) == Some(false) {
        return Some(false);
    }
    tcp_connect_probe(addr, budget).await
}

#[cfg(any(feature = "desktop", test))]
async fn race_probe_both(port: u16, budget: Duration) -> Option<bool> {
    let v4 = tcp_connect_probe(SocketAddr::from((Ipv4Addr::LOCALHOST, port)), budget);
    let v6 = tcp_connect_probe(SocketAddr::from((Ipv6Addr::LOCALHOST, port)), budget);
    tokio::pin!(v4);
    tokio::pin!(v6);
    tokio::select! {
        r4 = &mut v4 => match r4 {
            Some(true) => Some(true),
            other => match (other, v6.await) {
                (_, Some(true)) => Some(true),
                (Some(false), Some(false)) => Some(false),
                _ => None,
            },
        },
        r6 = &mut v6 => match r6 {
            Some(true) => Some(true),
            other => match (v4.await, other) {
                (Some(true), _) => Some(true),
                (Some(false), Some(false)) => Some(false),
                _ => None,
            },
        },
    }
}

/// Probes whether any listener is accepting connections on `127.0.0.1:port` or `[::1]:port`.
/// Short-circuits as soon as either family proves a listener exists.
#[cfg(any(feature = "desktop", test))]
pub(crate) async fn probe_any_loopback(port: u16, budget: Duration) -> Option<bool> {
    #[cfg(windows)]
    match listening_families(port) {
        Some((false, false)) => return Some(false),
        Some((true, false)) => {
            return tcp_connect_probe(SocketAddr::from((Ipv4Addr::LOCALHOST, port)), budget).await;
        }
        Some((false, true)) => {
            return tcp_connect_probe(SocketAddr::from((Ipv6Addr::LOCALHOST, port)), budget).await;
        }
        Some((true, true)) | None => {}
    }
    race_probe_both(port, budget).await
}

fn parse_localhost_port(address: &str) -> Option<u16> {
    let (host, port) = address.rsplit_once(':')?;
    if host.eq_ignore_ascii_case("localhost") {
        port.parse::<u16>().ok()
    } else {
        None
    }
}

async fn connect_both_loopback(port: u16) -> io::Result<TcpStream> {
    let v4 = tcp_connect(SocketAddr::from((Ipv4Addr::LOCALHOST, port)));
    let v6 = tcp_connect(SocketAddr::from((Ipv6Addr::LOCALHOST, port)));
    tokio::pin!(v4);
    tokio::pin!(v6);
    tokio::select! {
        r4 = &mut v4 => match r4 {
            Ok(stream) => Ok(stream),
            Err(err4) => v6.await.map_err(|_| err4),
        },
        r6 = &mut v6 => match r6 {
            Ok(stream) => Ok(stream),
            Err(err6) => v4.await.map_err(|_| err6),
        },
    }
}

/// Connects a loopback `host:port` string (`127.0.0.1:P`, `[::1]:P`, or `localhost:P`) without
/// stalling sequentially on an unbound address family.
pub(crate) async fn connect_loopback(address: &str) -> io::Result<TcpStream> {
    if let Ok(addr) = address.parse::<SocketAddr>() {
        #[cfg(windows)]
        if addr.ip().is_loopback() && tcp_table_may_listen(addr) == Some(false) {
            return Err(connection_refused_error());
        }
        return tcp_connect(addr).await;
    }
    if let Some(port) = parse_localhost_port(address) {
        #[cfg(windows)]
        match listening_families(port) {
            Some((false, false)) => {
                return Err(connection_refused_error());
            }
            Some((true, false)) => {
                return tcp_connect(SocketAddr::from((Ipv4Addr::LOCALHOST, port))).await;
            }
            Some((false, true)) => {
                return tcp_connect(SocketAddr::from((Ipv6Addr::LOCALHOST, port))).await;
            }
            Some((true, true)) | None => {}
        }
        return connect_both_loopback(port).await;
    }
    record_connect_attempt();
    TcpStream::connect(address).await
}

#[cfg(windows)]
fn localhost_url_port(url: &reqwest::Url) -> Option<u16> {
    if url
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("localhost"))
    {
        url.port_or_known_default()
    } else {
        None
    }
}

#[cfg(windows)]
#[derive(Debug, PartialEq, Eq)]
enum LocalhostResolution {
    Addrs([SocketAddr; 2]),
    Refused,
}

#[cfg(windows)]
fn resolve_localhost_target(port: Option<u16>, allow_fast_refuse: bool) -> LocalhostResolution {
    let v4 = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
    let v6 = SocketAddr::from((Ipv6Addr::LOCALHOST, 0));
    if let Some(port) = port {
        match listening_families(port) {
            Some((false, false)) if allow_fast_refuse => return LocalhostResolution::Refused,
            Some((false, true)) => return LocalhostResolution::Addrs([v6, v4]),
            _ => {}
        }
    }
    LocalhostResolution::Addrs([v4, v6])
}

#[cfg(windows)]
struct LocalhostResolver;

#[cfg(windows)]
impl reqwest::dns::Resolve for LocalhostResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        if host.eq_ignore_ascii_case("localhost") {
            let port = LOCALHOST_PORT.try_with(|&p| p).ok();
            let resolution = resolve_localhost_target(port, !has_proxy_env());
            return Box::pin(async move {
                match resolution {
                    LocalhostResolution::Addrs(addrs) => {
                        Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
                    }
                    LocalhostResolution::Refused => Err(Box::new(connection_refused_error())
                        as Box<dyn std::error::Error + Send + Sync>),
                }
            });
        }
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .collect();
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

#[cfg(windows)]
fn reqwest_resolver() -> std::sync::Arc<LocalhostResolver> {
    static RESOLVER: std::sync::OnceLock<std::sync::Arc<LocalhostResolver>> =
        std::sync::OnceLock::new();
    RESOLVER
        .get_or_init(|| std::sync::Arc::new(LocalhostResolver))
        .clone()
}

/// Attaches the Windows `localhost`-aware DNS resolver so `reqwest` connects on the first
/// attempt to both IPv4-only and IPv6-only `localhost` listeners without a 300 ms delay.
pub(crate) fn configure_client(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    #[cfg(windows)]
    {
        builder.dns_resolver(reqwest_resolver())
    }
    #[cfg(not(windows))]
    {
        builder
    }
}

/// Sends a `reqwest::RequestBuilder`, scoping the target `localhost` port on Windows so the
/// resolver can pick the active loopback address family before the first connect attempt.
pub(crate) async fn send(
    req: reqwest::RequestBuilder,
) -> Result<reqwest::Response, reqwest::Error> {
    #[cfg(windows)]
    {
        let (client, built) = req.build_split();
        let request = built?;
        if let Some(port) = localhost_url_port(request.url()) {
            return LOCALHOST_PORT.scope(port, client.execute(request)).await;
        }
        client.execute(request).await
    }
    #[cfg(not(windows))]
    {
        req.send().await
    }
}

// --- SSRF-safe DNS-pinned outbound probing --------------------------------------------------

const PROBE_DNS_TIMEOUT: Duration = Duration::from_secs(4);

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ProbeTargetError {
    InvalidUrl(String),
    BlockedAddress(String),
    ResolveFailed,
    ConnectionRefused,
}

/// Whether an IP address is allowed as an outbound probe destination (usage source or sandbox).
///
/// Blocks link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), unspecified / "this
/// network" (`0.0.0.0/8`, `::`), multicast, broadcast, and reserved ranges — including
/// IPv4-mapped (`::ffff:`), IPv4-compatible (`::`), and NAT64 (`64:ff9b::/96`) encodings.
/// Preserves loopback (`127.0.0.0/8`, `::1`), RFC1918 LAN, CGNAT/private-network
/// (`100.64.0.0/10`), IPv6 ULA (`fc00::/7`), and normal unicast destinations.
pub(crate) fn is_allowed_probe_ip(ip: IpAddr) -> bool {
    let ip = match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        v4 => v4,
    };
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_loopback() {
                return true;
            }
            let first = v4.octets()[0];
            !(v4.is_unspecified()
                || first == 0
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || first >= 240)
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback() {
                return true;
            }
            if v6.is_unspecified() || v6.is_multicast() {
                return false;
            }
            if (v6.segments()[0] & 0xffc0) == 0xfe80 {
                return false;
            }
            // Deprecated IPv4-compatible `::a.b.c.d` (e.g. `::169.254.169.254`).
            if let Some(v4) = v6.to_ipv4() {
                return is_allowed_probe_ip(IpAddr::V4(v4));
            }
            // Well-known NAT64 prefix `64:ff9b::/96`.
            if v6.segments()[0..6] == [0x0064, 0xff9b, 0, 0, 0, 0] {
                let octets = v6.octets();
                let embedded = Ipv4Addr::new(octets[12], octets[13], octets[14], octets[15]);
                return is_allowed_probe_ip(IpAddr::V4(embedded));
            }
            true
        }
    }
}

/// Validate a parsed URL's scheme, port, and literal host without touching the network.
pub(crate) fn validate_probe_url_host(url: &reqwest::Url) -> Result<(), ProbeTargetError> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(ProbeTargetError::InvalidUrl(
            "Enter an address that starts with http:// or https://.".to_string(),
        ));
    }
    if url.port() == Some(0) {
        return Err(ProbeTargetError::InvalidUrl("The address uses an invalid port.".to_string()));
    }
    let Some(host) = url.host_str().filter(|h| !h.is_empty()) else {
        return Err(ProbeTargetError::InvalidUrl("The address is missing a host name.".to_string()));
    };
    let unbracketed = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = unbracketed.parse::<IpAddr>() {
        if !is_allowed_probe_ip(ip) {
            return Err(ProbeTargetError::BlockedAddress(
                "This address is not allowed.".to_string(),
            ));
        }
        return Ok(());
    }
    let domain = unbracketed.trim_end_matches('.').to_ascii_lowercase();
    if domain.is_empty() {
        return Err(ProbeTargetError::InvalidUrl("The address is missing a host name.".to_string()));
    }
    if matches!(domain.as_str(), "metadata.google.internal" | "metadata.goog") {
        return Err(ProbeTargetError::BlockedAddress(
            "This address is not allowed.".to_string(),
        ));
    }
    Ok(())
}

#[cfg(test)]
type TestProbeDnsLookup =
    std::sync::Arc<dyn Fn(&str, u16) -> Option<Vec<SocketAddr>> + Send + Sync>;

#[cfg(test)]
tokio::task_local! {
    static TEST_PROBE_DNS_LOOKUP: TestProbeDnsLookup;
}

/// Keep only resolved addresses allowed by `is_allowed_probe_ip`, failing with `BlockedAddress`
/// only when resolution produced addresses and none remain allowed.
fn filter_allowed_probe_addrs(addrs: Vec<SocketAddr>) -> Result<Vec<SocketAddr>, ProbeTargetError> {
    if addrs.is_empty() {
        return Err(ProbeTargetError::ResolveFailed);
    }
    let allowed: Vec<SocketAddr> = addrs
        .into_iter()
        .filter(|addr| is_allowed_probe_ip(addr.ip()))
        .collect();
    if allowed.is_empty() {
        return Err(ProbeTargetError::BlockedAddress(
            "This address is not allowed.".to_string(),
        ));
    }
    Ok(allowed)
}

/// Resolve destination IPs for `url`, drop any address disallowed by `is_allowed_probe_ip`,
/// and fail with `BlockedAddress` only when no allowed addresses remain.
pub(crate) async fn resolve_probe_addrs(
    url: &reqwest::Url,
) -> Result<Vec<SocketAddr>, ProbeTargetError> {
    validate_probe_url_host(url)?;
    let port = url
        .port_or_known_default()
        .ok_or_else(|| ProbeTargetError::InvalidUrl("The address uses an invalid port.".to_string()))?;
    let host = url.host_str().unwrap_or("");
    let unbracketed = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = unbracketed.parse::<IpAddr>() {
        return Ok(vec![SocketAddr::new(ip, port)]);
    }
    #[cfg(test)]
    if let Ok(Some(mocked)) = TEST_PROBE_DNS_LOOKUP.try_with(|lookup| lookup(unbracketed, port)) {
        return filter_allowed_probe_addrs(mocked);
    }
    if unbracketed.eq_ignore_ascii_case("localhost") {
        #[cfg(windows)]
        {
            match resolve_localhost_target(Some(port), true) {
                LocalhostResolution::Addrs([first, second]) => {
                    return Ok(vec![
                        SocketAddr::new(first.ip(), port),
                        SocketAddr::new(second.ip(), port),
                    ]);
                }
                LocalhostResolution::Refused => return Err(ProbeTargetError::ConnectionRefused),
            }
        }
        #[cfg(not(windows))]
        {
            return Ok(vec![
                SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
                SocketAddr::from((Ipv6Addr::LOCALHOST, port)),
            ]);
        }
    }
    let addrs: Vec<SocketAddr> =
        match timeout(PROBE_DNS_TIMEOUT, tokio::net::lookup_host((unbracketed, port))).await {
            Ok(Ok(iter)) => iter.collect(),
            _ => return Err(ProbeTargetError::ResolveFailed),
        };
    filter_allowed_probe_addrs(addrs)
}

struct PinnedDnsResolver {
    host: String,
    addrs: Vec<SocketAddr>,
}

impl reqwest::dns::Resolve for PinnedDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let matches = name.as_str().eq_ignore_ascii_case(&self.host);
        let addrs = self.addrs.clone();
        Box::pin(async move {
            if matches {
                Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
            } else {
                Err(Box::new(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "unexpected host during pinned probe",
                )) as Box<dyn std::error::Error + Send + Sync>)
            }
        })
    }
}

/// Build an outbound probe client pinned to pre-validated `addrs`, with redirects and proxies disabled.
pub(crate) fn pinned_probe_client(
    url: &reqwest::Url,
    addrs: Vec<SocketAddr>,
    connect_timeout: Duration,
    request_timeout: Duration,
    accept_invalid_certs: bool,
    user_agent: Option<&str>,
) -> Result<reqwest::Client, reqwest::Error> {
    let host = url
        .host_str()
        .unwrap_or("")
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let mut builder = reqwest::Client::builder()
        .connect_timeout(connect_timeout)
        .timeout(request_timeout)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .danger_accept_invalid_certs(accept_invalid_certs)
        .dns_resolver(std::sync::Arc::new(PinnedDnsResolver { host, addrs }));
    if let Some(ua) = user_agent {
        builder = builder.user_agent(ua);
    }
    builder.build()
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::io;
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
    use tokio::net::{TcpListener, TcpSocket};

    const MAX_BIND_ATTEMPTS: usize = 64;

    /// Keeps a loopback `(ip, port)` reserved against parallel ephemeral binds while ensuring
    /// any `connect()` attempt to `(ip, port)` immediately fails with `ConnectionRefused`.
    ///
    /// On Windows and Linux, a bound-but-not-listening `TcpSocket` achieves both directly.
    /// On macOS (XNU), `tcp_input` silently drops SYNs to a bound `TCPS_CLOSED` socket instead of
    /// sending RST, causing `connect()` to hang until `ETIMEDOUT`. Connecting the bound socket to
    /// a temporary local peer and holding the established pair open (without a listener) keeps
    /// the port occupied in the kernel port table so ephemeral binds skip it, while any new
    /// `connect()` to `(ip, port)` receives an immediate TCP RST (`ECONNREFUSED`).
    pub(crate) struct PortGuard {
        #[cfg(not(target_os = "macos"))]
        _socket: TcpSocket,
        #[cfg(target_os = "macos")]
        _pair: (tokio::net::TcpStream, tokio::net::TcpStream),
    }

    #[cfg(windows)]
    pub(crate) fn bind_unlistening_v4(port: u16) -> io::Result<TcpSocket> {
        let sock = TcpSocket::new_v4()?;
        sock.bind(SocketAddr::from((Ipv4Addr::LOCALHOST, port)))?;
        Ok(sock)
    }

    #[cfg(not(target_os = "macos"))]
    async fn bind_closed_guard(addr: SocketAddr) -> io::Result<(u16, PortGuard)> {
        let sock = match addr {
            SocketAddr::V4(_) => TcpSocket::new_v4()?,
            SocketAddr::V6(_) => TcpSocket::new_v6()?,
        };
        sock.bind(addr)?;
        let port = sock.local_addr()?.port();
        Ok((port, PortGuard { _socket: sock }))
    }

    #[cfg(target_os = "macos")]
    async fn bind_closed_guard(addr: SocketAddr) -> io::Result<(u16, PortGuard)> {
        let (sock, peer_bind) = match addr {
            SocketAddr::V4(_) => (
                TcpSocket::new_v4()?,
                SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
            ),
            SocketAddr::V6(_) => (
                TcpSocket::new_v6()?,
                SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
            ),
        };
        sock.bind(addr)?;
        let port = sock.local_addr()?.port();
        let peer_listener = TcpListener::bind(peer_bind).await?;
        let peer_addr = peer_listener.local_addr()?;
        let (client, (server, _)) =
            tokio::try_join!(sock.connect(peer_addr), peer_listener.accept())?;
        drop(peer_listener);
        Ok((port, PortGuard { _pair: (client, server) }))
    }

    fn is_port_unavailable(err: &io::Error) -> bool {
        matches!(err.kind(), io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied)
    }

    /// Holds an ephemeral port reserved on both `127.0.0.1` and `[::1]` without listening on it.
    /// Any connect attempt receives `ConnectionRefused` (and on Windows the TCP tables report
    /// neither family as `LISTEN`), while parallel tests cannot steal the port.
    pub(crate) struct ClosedLoopbackPort {
        port: u16,
        _v4_guard: PortGuard,
        _v6_guard: Option<PortGuard>,
    }

    impl ClosedLoopbackPort {
        pub(crate) async fn reserve() -> Self {
            for _ in 0..MAX_BIND_ATTEMPTS {
                let (port, v4_guard) =
                    bind_closed_guard(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
                        .await
                        .expect("reserve closed IPv4 loopback port");
                match bind_closed_guard(SocketAddr::from((Ipv6Addr::LOCALHOST, port))).await {
                    Ok((_, v6_guard)) => {
                        return Self {
                            port,
                            _v4_guard: v4_guard,
                            _v6_guard: Some(v6_guard),
                        };
                    }
                    Err(err) if is_port_unavailable(&err) => continue,
                    Err(_) => {
                        return Self {
                            port,
                            _v4_guard: v4_guard,
                            _v6_guard: None,
                        };
                    }
                }
            }
            panic!("failed to reserve a loopback port closed on both IPv4 and IPv6");
        }

        pub(crate) fn port(&self) -> u16 {
            self.port
        }

        pub(crate) fn v4_addr(&self) -> SocketAddr {
            SocketAddr::from((Ipv4Addr::LOCALHOST, self.port))
        }
    }

    /// A loopback `TcpListener` on one address family whose peer loopback family (`[::1]` or
    /// `127.0.0.1`) is held non-listening on the same port so parallel tests cannot collide on
    /// `localhost:<port>`.
    pub(crate) struct ExclusiveLoopbackListener {
        listener: TcpListener,
        peer_guard: Option<PortGuard>,
    }

    impl ExclusiveLoopbackListener {
        pub(crate) async fn bind_v4() -> Self {
            Self::bind_v4_addr(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).await
        }

        pub(crate) async fn bind_v4_unspecified() -> Self {
            Self::bind_v4_addr(SocketAddr::from((Ipv4Addr::UNSPECIFIED, 0))).await
        }

        async fn bind_v4_addr(addr: SocketAddr) -> Self {
            for _ in 0..MAX_BIND_ATTEMPTS {
                let listener = TcpListener::bind(addr).await.expect("bind IPv4 listener");
                let port = listener.local_addr().expect("IPv4 local_addr").port();
                match bind_closed_guard(SocketAddr::from((Ipv6Addr::LOCALHOST, port))).await {
                    Ok((_, v6_guard)) => {
                        return Self {
                            listener,
                            peer_guard: Some(v6_guard),
                        };
                    }
                    Err(err) if is_port_unavailable(&err) => continue,
                    Err(_) => {
                        return Self {
                            listener,
                            peer_guard: None,
                        };
                    }
                }
            }
            panic!("failed to bind an IPv4 listener with an uncontested IPv6 loopback port");
        }

        pub(crate) async fn bind_v6() -> Option<Self> {
            for _ in 0..MAX_BIND_ATTEMPTS {
                let listener = TcpListener::bind("[::1]:0").await.ok()?;
                let port = listener.local_addr().ok()?.port();
                match bind_closed_guard(SocketAddr::from((Ipv4Addr::LOCALHOST, port))).await {
                    Ok((_, v4_guard)) => {
                        return Some(Self {
                            listener,
                            peer_guard: Some(v4_guard),
                        });
                    }
                    Err(err) if is_port_unavailable(&err) => continue,
                    Err(err) => panic!("unexpected IPv4 loopback guard bind failure: {err}"),
                }
            }
            panic!("failed to bind an IPv6 listener with an uncontested IPv4 loopback port");
        }

        pub(crate) fn port(&self) -> u16 {
            self.listener.local_addr().expect("listener local_addr").port()
        }

        pub(crate) fn into_parts(self) -> (TcpListener, Option<PortGuard>) {
            (self.listener, self.peer_guard)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::test_support::{ClosedLoopbackPort, ExclusiveLoopbackListener, PortGuard};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpSocket};

    fn encode_v4_table(rows: &[(u32, Ipv4Addr, u16)]) -> Vec<u32> {
        let mut words = Vec::with_capacity(1 + rows.len() * V4_ROW_WORDS);
        words.push(rows.len() as u32);
        for &(state, ip, port) in rows {
            let mut port_bytes = [0u8; 4];
            port_bytes[0..2].copy_from_slice(&port.to_be_bytes());
            words.push(state);
            words.push(u32::from_ne_bytes(ip.octets()));
            words.push(u32::from_ne_bytes(port_bytes));
            words.push(0);
            words.push(0);
        }
        words
    }

    fn encode_v6_table(rows: &[(u32, Ipv6Addr, u16)]) -> Vec<u32> {
        let mut words = Vec::with_capacity(1 + rows.len() * V6_ROW_WORDS);
        words.push(rows.len() as u32);
        for &(state, ip, port) in rows {
            let mut port_bytes = [0u8; 4];
            port_bytes[0..2].copy_from_slice(&port.to_be_bytes());
            let octets = ip.octets();
            words.push(state);
            for chunk in octets.chunks_exact(4) {
                words.push(u32::from_ne_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
            }
            words.push(0); // scope id
            words.push(u32::from_ne_bytes(port_bytes));
            words.extend_from_slice(&[0; 6]); // remote addr, scope, port
        }
        words
    }

    #[test]
    fn parse_v4_table_matches_listen_wildcard_and_specific_loopback() {
        let table = encode_v4_table(&[
            (5, Ipv4Addr::LOCALHOST, 15290),          // ESTABLISHED, not LISTEN
            (MIB_TCP_STATE_LISTEN, Ipv4Addr::new(127, 0, 0, 2), 15291),
            (MIB_TCP_STATE_LISTEN, Ipv4Addr::UNSPECIFIED, 15292),
            (MIB_TCP_STATE_LISTEN, Ipv4Addr::LOCALHOST, 15293),
        ]);
        assert_eq!(parse_v4_listen(&table, Ipv4Addr::LOCALHOST, 15290), Some(false));
        assert_eq!(parse_v4_listen(&table, Ipv4Addr::LOCALHOST, 15291), Some(false));
        assert_eq!(parse_v4_listen(&table, Ipv4Addr::new(127, 0, 0, 2), 15291), Some(true));
        assert_eq!(parse_v4_listen(&table, Ipv4Addr::LOCALHOST, 15292), Some(true));
        assert_eq!(parse_v4_listen(&table, Ipv4Addr::LOCALHOST, 15293), Some(true));
        assert_eq!(parse_v4_listen(&table, Ipv4Addr::LOCALHOST, 15299), Some(false));
        assert_eq!(parse_v4_listen(&[], Ipv4Addr::LOCALHOST, 15293), Some(false));
        // Truncated buffer falls back safely (`None`).
        assert_eq!(parse_v4_listen(&[2, 0, 0], Ipv4Addr::LOCALHOST, 15293), None);
    }

    #[test]
    fn parse_v6_table_matches_listen_wildcard_and_loopback() {
        let table = encode_v6_table(&[
            (5, Ipv6Addr::LOCALHOST, 15290), // ESTABLISHED, not LISTEN
            (MIB_TCP_STATE_LISTEN, Ipv6Addr::UNSPECIFIED, 15291),
            (MIB_TCP_STATE_LISTEN, Ipv6Addr::LOCALHOST, 15292),
        ]);
        assert_eq!(parse_v6_listen(&table, Ipv6Addr::LOCALHOST, 15290), Some(false));
        assert_eq!(parse_v6_listen(&table, Ipv6Addr::LOCALHOST, 15291), Some(true));
        assert_eq!(parse_v6_listen(&table, Ipv6Addr::LOCALHOST, 15292), Some(true));
        assert_eq!(parse_v6_listen(&table, Ipv6Addr::LOCALHOST, 15299), Some(false));
        assert_eq!(parse_v6_listen(&[], Ipv6Addr::LOCALHOST, 15292), Some(false));
        assert_eq!(parse_v6_listen(&[1, 2, 3], Ipv6Addr::LOCALHOST, 15292), None);
    }

    #[test]
    fn fetch_table_retries_on_insufficient_buffer_and_falls_back_on_error() {
        let payload = encode_v4_table(&[(MIB_TCP_STATE_LISTEN, Ipv4Addr::LOCALHOST, 15294)]);
        let needed = (payload.len() * 4) as u32;
        let mut calls = 0usize;
        let got = fetch_table_with_retry(4, |words, size| {
            calls += 1;
            if calls < 3 {
                *size = needed + (calls as u32) * 20;
                return ERROR_INSUFFICIENT_BUFFER;
            }
            assert!((*size as usize) >= payload.len() * 4);
            words[..payload.len()].copy_from_slice(&payload);
            NO_ERROR
        })
        .expect("retry should succeed on third attempt");
        assert_eq!(calls, 3);
        assert_eq!(parse_v4_listen(&got, Ipv4Addr::LOCALHOST, 15294), Some(true));

        // ERROR_NO_DATA yields an empty table (`Some(vec![])`) rather than falling back.
        let empty = fetch_table_with_retry(16, |_, _| ERROR_NO_DATA).unwrap();
        assert!(empty.is_empty());

        // Repeated ERROR_INSUFFICIENT_BUFFER beyond the attempt limit falls back (`None`).
        let mut exhausted_calls = 0usize;
        let exhausted = fetch_table_with_retry(4, |_, size| {
            exhausted_calls += 1;
            *size = 64;
            ERROR_INSUFFICIENT_BUFFER
        });
        assert!(exhausted.is_none());
        assert_eq!(exhausted_calls, MAX_TABLE_ATTEMPTS);

        // Unexpected Win32 error falls back (`None`).
        assert!(fetch_table_with_retry(16, |_, _| 5).is_none());
    }

    async fn read_http_head(sock: &mut TcpStream) -> io::Result<Vec<u8>> {
        let mut buf = Vec::with_capacity(512);
        let mut chunk = [0u8; 1024];
        while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 16 * 1024 {
            let n = sock.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        Ok(buf)
    }

    struct TestHttpServer {
        task: tokio::task::JoinHandle<()>,
        requests: Arc<AtomicUsize>,
        _peer_guard: Option<PortGuard>,
    }

    impl TestHttpServer {
        fn requests(&self) -> usize {
            self.requests.load(Ordering::Relaxed)
        }
    }

    impl Drop for TestHttpServer {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    fn spawn_http_server(
        listener: TcpListener,
        peer_guard: Option<PortGuard>,
        response: String,
    ) -> TestHttpServer {
        let response: Arc<[u8]> = response.into_bytes().into();
        let requests = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&requests);
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let response = Arc::clone(&response);
                let counter = Arc::clone(&counter);
                tokio::spawn(async move {
                    if read_http_head(&mut sock).await.is_ok() {
                        counter.fetch_add(1, Ordering::Relaxed);
                        let _ = sock.write_all(&response).await;
                        let _ = sock.shutdown().await;
                    }
                });
            }
        });
        TestHttpServer {
            task,
            requests,
            _peer_guard: peer_guard,
        }
    }

    fn ok_json_response(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    #[tokio::test]
    async fn probe_port_and_conflict_avoid_refused_connects_and_detect_v4_and_v6() {
        // Closed port
        let closed = ClosedLoopbackPort::reserve().await;
        let closed_port = closed.port();
        let closed_count = Arc::new(AtomicUsize::new(0));
        let (p4, p6, any) = TEST_CONNECT_COUNT
            .scope(closed_count.clone(), async {
                let p4 = probe_port(SocketAddr::from((Ipv4Addr::LOCALHOST, closed_port)), Duration::from_secs(3)).await;
                let p6 = probe_port(SocketAddr::from((Ipv6Addr::LOCALHOST, closed_port)), Duration::from_secs(3)).await;
                let any = probe_any_loopback(closed_port, Duration::from_secs(3)).await;
                (p4, p6, any)
            })
            .await;
        assert_eq!(p4, Some(false));
        assert_eq!(p6, Some(false));
        assert_eq!(any, Some(false));
        #[cfg(windows)]
        assert_eq!(
            closed_count.load(Ordering::Relaxed),
            0,
            "Windows TCP table pre-check must skip refused connects on closed loopback ports"
        );
        drop(closed);

        // IPv4-only listener
        let v4_listener = ExclusiveLoopbackListener::bind_v4().await;
        let v4_port = v4_listener.port();
        let v4_count = Arc::new(AtomicUsize::new(0));
        let (v4_open, v4_conflict) = TEST_CONNECT_COUNT
            .scope(v4_count.clone(), async {
                let open = probe_port(SocketAddr::from((Ipv4Addr::LOCALHOST, v4_port)), Duration::from_secs(3)).await;
                let conflict = probe_any_loopback(v4_port, Duration::from_secs(3)).await;
                (open, conflict)
            })
            .await;
        assert_eq!(v4_open, Some(true));
        assert_eq!(v4_conflict, Some(true));
        #[cfg(windows)]
        assert_eq!(
            v4_count.load(Ordering::Relaxed),
            2,
            "IPv4-only probe + conflict check must only dial 127.0.0.1 (0 refused ::1 connects)"
        );
        drop(v4_listener);

        // IPv6-only listener (skip only if host OS has no IPv6 loopback)
        if let Some(v6_listener) = ExclusiveLoopbackListener::bind_v6().await {
            let v6_port = v6_listener.port();
            let v6_count = Arc::new(AtomicUsize::new(0));
            let (v6_open, v6_conflict) = TEST_CONNECT_COUNT
                .scope(v6_count.clone(), async {
                    let open = probe_port(SocketAddr::from((Ipv6Addr::LOCALHOST, v6_port)), Duration::from_secs(3)).await;
                    let conflict = probe_any_loopback(v6_port, Duration::from_secs(3)).await;
                    (open, conflict)
                })
                .await;
            assert_eq!(v6_open, Some(true));
            assert_eq!(v6_conflict, Some(true));
            #[cfg(windows)]
            assert_eq!(
                v6_count.load(Ordering::Relaxed),
                2,
                "IPv6-only probe + conflict check must only dial [::1] (0 refused 127.0.0.1 connects)"
            );
            drop(v6_listener);
        }
    }

    #[tokio::test]
    async fn connect_loopback_reaches_v4_only_v6_only_and_fails_closed_fast() {
        // IPv4-only localhost
        let v4_listener = ExclusiveLoopbackListener::bind_v4().await;
        let v4_port = v4_listener.port();
        let v4_count = Arc::new(AtomicUsize::new(0));
        let stream = TEST_CONNECT_COUNT
            .scope(v4_count.clone(), connect_loopback(&format!("localhost:{v4_port}")))
            .await
            .expect("connect_loopback should reach IPv4-only localhost");
        assert_eq!(stream.peer_addr().unwrap().ip(), IpAddr::V4(Ipv4Addr::LOCALHOST));
        #[cfg(windows)]
        assert_eq!(v4_count.load(Ordering::Relaxed), 1);
        drop(stream);
        drop(v4_listener);

        // IPv6-only localhost
        if let Some(v6_listener) = ExclusiveLoopbackListener::bind_v6().await {
            let v6_port = v6_listener.port();
            let v6_count = Arc::new(AtomicUsize::new(0));
            let stream = TEST_CONNECT_COUNT
                .scope(v6_count.clone(), connect_loopback(&format!("localhost:{v6_port}")))
                .await
                .expect("connect_loopback should reach IPv6-only localhost");
            assert_eq!(stream.peer_addr().unwrap().ip(), IpAddr::V6(Ipv6Addr::LOCALHOST));
            #[cfg(windows)]
            assert_eq!(v6_count.load(Ordering::Relaxed), 1);
            drop(stream);
            drop(v6_listener);
        }

        // Closed localhost
        let closed = ClosedLoopbackPort::reserve().await;
        let closed_port = closed.port();
        let closed_count = Arc::new(AtomicUsize::new(0));
        let err = TEST_CONNECT_COUNT
            .scope(closed_count.clone(), connect_loopback(&format!("localhost:{closed_port}")))
            .await
            .expect_err("closed localhost must fail");
        assert_eq!(err.kind(), io::ErrorKind::ConnectionRefused);
        #[cfg(windows)]
        assert_eq!(closed_count.load(Ordering::Relaxed), 0);
        drop(closed);
    }

    #[tokio::test]
    async fn reqwest_localhost_resolver_prefers_active_family_and_preserves_ipv6_only() {
        let client = configure_client(
            reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(4))
                .timeout(Duration::from_secs(8)),
        )
        .build()
        .unwrap();

        // IPv4-only server
        let v4_listener = ExclusiveLoopbackListener::bind_v4().await;
        let v4_port = v4_listener.port();
        #[cfg(windows)]
        assert_eq!(
            resolve_localhost_target(Some(v4_port), true),
            LocalhostResolution::Addrs([
                SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
            ])
        );
        let (listener, guard) = v4_listener.into_parts();
        let server = spawn_http_server(listener, guard, ok_json_response("{\"status\":\"ok\"}"));
        let resp = send(client.get(format!("http://localhost:{v4_port}/health")))
            .await
            .expect("reqwest should reach IPv4-only localhost");
        assert_eq!(resp.status(), 200);
        assert_eq!(server.requests(), 1);
        drop(server);

        // IPv6-only server
        if let Some(v6_listener) = ExclusiveLoopbackListener::bind_v6().await {
            let v6_port = v6_listener.port();
            #[cfg(windows)]
            assert_eq!(
                resolve_localhost_target(Some(v6_port), true),
                LocalhostResolution::Addrs([
                    SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
                    SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                ])
            );
            let (listener, guard) = v6_listener.into_parts();
            let server = spawn_http_server(listener, guard, ok_json_response("{\"status\":\"ok\"}"));
            let resp = send(client.get(format!("http://localhost:{v6_port}/health")))
                .await
                .expect("reqwest should reach IPv6-only localhost");
            assert_eq!(resp.status(), 200);
            assert_eq!(server.requests(), 1);
            drop(server);
        }

        // Wildcard IPv4 server (0.0.0.0)
        let any4_listener = ExclusiveLoopbackListener::bind_v4_unspecified().await;
        let any4_port = any4_listener.port();
        let (listener, guard) = any4_listener.into_parts();
        let server = spawn_http_server(listener, guard, ok_json_response("{\"status\":\"ok\"}"));
        let resp = send(client.get(format!("http://localhost:{any4_port}/health")))
            .await
            .expect("reqwest should reach 0.0.0.0 listener via localhost");
        assert_eq!(resp.status(), 200);
        assert_eq!(server.requests(), 1);
        drop(server);

        // Closed port preserves connect error fidelity and skips refused SYN waits when direct.
        let closed = ClosedLoopbackPort::reserve().await;
        let closed_port = closed.port();
        #[cfg(windows)]
        {
            assert_eq!(
                resolve_localhost_target(Some(closed_port), true),
                LocalhostResolution::Refused
            );
            assert_eq!(
                resolve_localhost_target(Some(closed_port), false),
                LocalhostResolution::Addrs([
                    SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                    SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
                ])
            );
            assert_eq!(
                localhost_url_port(&reqwest::Url::parse("http://example.com:8642/health").unwrap()),
                None
            );
            assert_eq!(
                localhost_url_port(&reqwest::Url::parse("http://127.0.0.1:8642/health").unwrap()),
                None
            );
            assert_eq!(
                localhost_url_port(&reqwest::Url::parse("http://LOCALHOST:8642/health").unwrap()),
                Some(8642)
            );
            assert_eq!(
                localhost_url_port(&reqwest::Url::parse("https://localhost/health").unwrap()),
                Some(443)
            );
        }
        let err = send(client.get(format!("http://localhost:{closed_port}/health")))
            .await
            .expect_err("closed localhost port must error");
        assert!(err.is_connect(), "expected connect error, got {err:?}");
        let mut leaf_kind = None;
        let mut cur = std::error::Error::source(&err);
        while let Some(src) = cur {
            if let Some(io_err) = src.downcast_ref::<io::Error>() {
                leaf_kind = Some(io_err.kind());
            }
            cur = src.source();
        }
        assert_eq!(leaf_kind, Some(io::ErrorKind::ConnectionRefused));
        drop(closed);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_tcp_table_sees_freshly_bound_listeners_immediately() {
        let mut verified = 0usize;
        for _ in 0..100 {
            if verified == 25 {
                break;
            }
            let v4 = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let p4 = v4.local_addr().unwrap().port();
            assert_eq!(
                tcp_table_may_listen(SocketAddr::from((Ipv4Addr::LOCALHOST, p4))),
                Some(true)
            );
            drop(v4);
            // Re-claim the port with a bound, non-listening socket before asserting `Some(false)`
            // so a parallel test grabbing `p4` in the drop window cannot race the table read.
            let Ok(guard) = test_support::bind_unlistening_v4(p4) else {
                continue;
            };
            assert_eq!(
                tcp_table_may_listen(SocketAddr::from((Ipv4Addr::LOCALHOST, p4))),
                Some(false)
            );
            drop(guard);
            verified += 1;
        }
        assert_eq!(verified, 25, "expected 25 completed listener-drop checks");
    }

    #[tokio::test]
    async fn end_to_end_http_probes_handle_v4_v6_and_closed_localhost() {
        use crate::config::{HostConfig, IrisConfig, SessionConnection};
        use crate::gateway::GatewayClient;
        use crate::sandboxes::{probe_sandbox, SandboxProbeOutcome};
        use crate::secrets::MemorySecretStore;
        use crate::workspace_settings::{probe_connection, ConnectionOutcome};

        let client = configure_client(
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(4))
                .timeout(Duration::from_secs(8)),
        )
        .build()
        .unwrap();
        let gateway = GatewayClient::new(Arc::new(MemorySecretStore::new()));

        let mut listeners = vec![ExclusiveLoopbackListener::bind_v4().await];
        if let Some(v6) = ExclusiveLoopbackListener::bind_v6().await {
            listeners.push(v6);
        }
        for bound in listeners {
            let port = bound.port();
            let base = format!("http://localhost:{port}");
            // probe_connection makes 2 requests (/health + /health/detailed),
            // probe_sandbox makes 1, GatewayClient::host_health makes 1 => 4 total.
            let (listener, guard) = bound.into_parts();
            let server = spawn_http_server(
                listener,
                guard,
                ok_json_response("{\"status\":\"ok\",\"version\":\"1.0.0\"}"),
            );
            let conn = probe_connection(&client, &base, None).await;
            assert_eq!(conn.outcome, ConnectionOutcome::Healthy, "failed for {base}: {conn:?}");
            let sb = probe_sandbox(&base, None).await;
            assert_eq!(sb.outcome, SandboxProbeOutcome::Reachable, "failed for {base}: {sb:?}");
            let mut cfg = IrisConfig::default();
            cfg.hosts = vec![HostConfig {
                id: "host-local".into(),
                name: "Local".into(),
                base_url: base.clone(),
                secret_ref: "host-local".into(),
                hermes_home: None,
                gateway_restart_command: None,
                gateway_restart_timeout_secs: None,
                session_connection: SessionConnection::Api,
            }];
            let health = gateway.host_health(&cfg, "host-local").await;
            assert!(health.online, "gateway health offline for {base}: {health:?}");
            assert_eq!(server.requests(), 4, "unexpected request count for {base}");
            drop(server);
        }

        // Closed localhost port must fail cleanly with Unreachable / offline.
        let closed = ClosedLoopbackPort::reserve().await;
        let closed_port = closed.port();
        let closed_base = format!("http://localhost:{closed_port}");
        let conn = probe_connection(&client, &closed_base, None).await;
        assert_eq!(conn.outcome, ConnectionOutcome::Unreachable);
        assert!(conn.message.starts_with("Could not connect:"), "unexpected message: {}", conn.message);
        let sb = probe_sandbox(&closed_base, None).await;
        assert_eq!(sb.outcome, SandboxProbeOutcome::Unreachable);
        let mut cfg = IrisConfig::default();
        cfg.hosts = vec![HostConfig {
            id: "host-local".into(),
            name: "Local".into(),
            base_url: closed_base,
            secret_ref: "host-local".into(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Api,
        }];
        let health = gateway.host_health(&cfg, "host-local").await;
        assert!(!health.online);
        assert_eq!(health.status, "offline");
        drop(closed);
    }

    #[test]
    fn probe_ip_policy_blocks_metadata_and_link_local_while_preserving_loopback_lan_and_cgnat() {
        for blocked in [
            "169.254.169.254",
            "169.254.0.1",
            "169.254.170.2",
            "0.0.0.0",
            "0.10.20.30",
            "224.0.0.1",
            "255.255.255.255",
            "240.0.0.1",
            "::",
            "fe80::1",
            "febf::1234",
            "ff02::1",
            "::ffff:169.254.169.254",
            "::ffff:0.0.0.0",
            "::169.254.169.254",
            "64:ff9b::169.254.169.254",
        ] {
            let ip: IpAddr = blocked.parse().unwrap();
            assert!(!is_allowed_probe_ip(ip), "{blocked} must be blocked");
        }

        for allowed in [
            "127.0.0.1",
            "127.0.0.2",
            "::1",
            "::ffff:127.0.0.1",
            "10.0.0.5",
            "172.16.1.10",
            "192.168.1.50",
            "100.64.0.1",
            "100.100.100.100",
            "100.127.255.254",
            "fd7a:115c:a1e0::1",
            "93.184.216.34",
            "2606:2800:220:1:248:1893:25c8:1946",
        ] {
            let ip: IpAddr = allowed.parse().unwrap();
            assert!(is_allowed_probe_ip(ip), "{allowed} must be allowed");
        }

        for bad_url in [
            "http://169.254.169.254/latest/meta-data/",
            "http://2852039166/latest/meta-data/",
            "http://0xa9fea9fe/latest/meta-data/",
            "http://[fe80::1]/",
            "http://[::ffff:169.254.169.254]/",
            "http://0.0.0.0/",
            "http://[::]/",
            "http://metadata.google.internal/computeMetadata/v1/",
            "file:///etc/hosts",
            "http://127.0.0.1:0/",
        ] {
            let parsed = reqwest::Url::parse(bad_url).unwrap();
            assert!(validate_probe_url_host(&parsed).is_err(), "{bad_url} must be rejected");
        }
    }

    #[tokio::test]
    async fn resolve_probe_addrs_filters_blocked_ips_and_pins_only_allowed_ones() {
        use reqwest::dns::Resolve;

        let link_local: IpAddr = "fe80::1".parse().unwrap();
        let metadata: IpAddr = "169.254.169.254".parse().unwrap();
        let lan: IpAddr = "192.168.1.42".parse().unwrap();
        let public_ip: IpAddr = "93.184.216.34".parse().unwrap();
        let local_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local_port = local_listener.local_addr().unwrap().port();

        let lookup: TestProbeDnsLookup = Arc::new(move |host, port| match host {
            "workstation.local" => Some(vec![
                SocketAddr::new(link_local, port),
                SocketAddr::new(lan, port),
            ]),
            "blocked-only.local" => Some(vec![
                SocketAddr::new(link_local, port),
                SocketAddr::new(metadata, port),
                SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), port),
            ]),
            "dual-public.example" => Some(vec![
                SocketAddr::new(metadata, port),
                SocketAddr::new(public_ip, port),
            ]),
            "dual-live.example" => Some(vec![
                SocketAddr::new(metadata, port),
                SocketAddr::new(link_local, port),
                SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
            ]),
            _ => None,
        });

        TEST_PROBE_DNS_LOOKUP
            .scope(lookup, async move {
                // Mixed set (link-local + LAN): drops link-local and keeps only LAN.
                let mixed_url = reqwest::Url::parse("http://workstation.local:8080/").unwrap();
                let mixed = resolve_probe_addrs(&mixed_url).await.unwrap();
                assert_eq!(mixed, vec![SocketAddr::new(lan, 8080)]);

                // Only blocked addresses: fails with BlockedAddress.
                let blocked_url = reqwest::Url::parse("http://blocked-only.local:80/").unwrap();
                assert!(matches!(
                    resolve_probe_addrs(&blocked_url).await,
                    Err(ProbeTargetError::BlockedAddress(_))
                ));

                // Cloud-metadata IP next to a public IP: metadata IP is dropped and the pinned
                // DNS resolver hands reqwest only the public IP.
                let dual_url = reqwest::Url::parse("https://dual-public.example/").unwrap();
                let dual = resolve_probe_addrs(&dual_url).await.unwrap();
                assert_eq!(dual, vec![SocketAddr::new(public_ip, 443)]);
                let resolver = PinnedDnsResolver {
                    host: "dual-public.example".to_string(),
                    addrs: dual,
                };
                let resolved: Vec<SocketAddr> = resolver
                    .resolve("dual-public.example".parse().unwrap())
                    .await
                    .unwrap()
                    .collect();
                assert_eq!(resolved, vec![SocketAddr::new(public_ip, 443)]);

                // Live request for a hostname returning [metadata, link-local, 127.0.0.1]:
                // only the allowed loopback listener is contacted and succeeds.
                let live_url =
                    reqwest::Url::parse(&format!("http://dual-live.example:{local_port}/ok"))
                        .unwrap();
                let live_addrs = resolve_probe_addrs(&live_url).await.unwrap();
                assert_eq!(
                    live_addrs,
                    vec![SocketAddr::from((Ipv4Addr::LOCALHOST, local_port))]
                );
                let server = spawn_http_server(local_listener, None, ok_json_response("{\"status\":\"ok\"}"));
                let client = pinned_probe_client(
                    &live_url,
                    live_addrs,
                    Duration::from_secs(3),
                    Duration::from_secs(5),
                    false,
                    None,
                )
                .unwrap();
                let resp = client.get(live_url).send().await.unwrap();
                assert_eq!(resp.status(), 200);
                assert_eq!(server.requests(), 1);
                drop(server);
            })
            .await;
    }

    #[tokio::test]
    async fn sandbox_redirects_filter_mixed_dns_and_reject_blocked_only_targets() {
        use crate::sandboxes::{probe_sandbox, SandboxProbeOutcome};

        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_port = target_listener.local_addr().unwrap().port();
        let redirect_to_mixed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mixed_port = redirect_to_mixed.local_addr().unwrap().port();
        let redirect_to_blocked = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let blocked_port = redirect_to_blocked.local_addr().unwrap().port();

        let redirect_response = |location: String| {
            format!(
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
        };

        let target_srv = spawn_http_server(target_listener, None, ok_json_response("{\"status\":\"ok\"}"));
        let mixed_srv = spawn_http_server(
            redirect_to_mixed,
            None,
            redirect_response(format!("http://mixed-hop.local:{target_port}/app")),
        );
        let blocked_srv = spawn_http_server(
            redirect_to_blocked,
            None,
            redirect_response("http://blocked-hop.local:80/secret".to_string()),
        );

        let link_local: IpAddr = "fe80::1".parse().unwrap();
        let metadata: IpAddr = "169.254.169.254".parse().unwrap();
        let lookup: TestProbeDnsLookup = Arc::new(move |host, port| match host {
            "mixed-hop.local" => Some(vec![
                SocketAddr::new(link_local, port),
                SocketAddr::new(metadata, port),
                SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
            ]),
            "blocked-hop.local" => Some(vec![
                SocketAddr::new(link_local, port),
                SocketAddr::new(metadata, port),
            ]),
            _ => None,
        });

        TEST_PROBE_DNS_LOOKUP
            .scope(lookup, async move {
                let ok = probe_sandbox(&format!("http://127.0.0.1:{mixed_port}/"), None).await;
                assert_eq!(ok.outcome, SandboxProbeOutcome::Reachable, "got {ok:?}");

                let denied = probe_sandbox(&format!("http://127.0.0.1:{blocked_port}/"), None).await;
                assert_eq!(denied.outcome, SandboxProbeOutcome::InvalidUrl, "got {denied:?}");
                assert!(denied.message.contains("redirected"), "{}", denied.message);
            })
            .await;

        assert_eq!(target_srv.requests(), 1);
        assert_eq!(mixed_srv.requests(), 1);
        assert_eq!(blocked_srv.requests(), 1);
    }

    #[tokio::test]
    async fn exclusive_loopback_guards_block_peer_family_port_collisions() {
        let closed = ClosedLoopbackPort::reserve().await;
        let closed_v4 = TcpSocket::new_v4().unwrap().bind(closed.v4_addr());
        assert_eq!(closed_v4.unwrap_err().kind(), io::ErrorKind::AddrInUse);
        #[cfg(not(target_os = "macos"))]
        {
            let listener_v4 = TcpListener::bind(closed.v4_addr()).await;
            assert_eq!(listener_v4.unwrap_err().kind(), io::ErrorKind::AddrInUse);
        }
        #[cfg(not(windows))]
        {
            let conn = timeout(Duration::from_secs(1), TcpStream::connect(closed.v4_addr()))
                .await
                .expect("closed IPv4 guard must refuse immediately rather than time out");
            assert_eq!(conn.unwrap_err().kind(), io::ErrorKind::ConnectionRefused);
        }
        #[cfg(windows)]
        assert_eq!(listening_families(closed.port()), Some((false, false)));
        drop(closed);

        if let Some(v6) = ExclusiveLoopbackListener::bind_v6().await {
            let v6_port = v6.port();
            let v4_addr = SocketAddr::from((Ipv4Addr::LOCALHOST, v6_port));
            let v4_collision = TcpSocket::new_v4().unwrap().bind(v4_addr);
            assert_eq!(v4_collision.unwrap_err().kind(), io::ErrorKind::AddrInUse);
            #[cfg(not(target_os = "macos"))]
            assert_eq!(TcpListener::bind(v4_addr).await.unwrap_err().kind(), io::ErrorKind::AddrInUse);
            #[cfg(not(windows))]
            {
                let conn = timeout(Duration::from_secs(1), TcpStream::connect(v4_addr))
                    .await
                    .expect("guarded IPv4 peer port must refuse immediately rather than time out");
                assert_eq!(conn.unwrap_err().kind(), io::ErrorKind::ConnectionRefused);
            }
            #[cfg(windows)]
            assert_eq!(listening_families(v6_port), Some((false, true)));
            drop(v6);
        }

        let v4 = ExclusiveLoopbackListener::bind_v4().await;
        let v4_port = v4.port();
        if TcpListener::bind("[::1]:0").await.is_ok() {
            let v6_addr = SocketAddr::from((Ipv6Addr::LOCALHOST, v4_port));
            let v6_collision = TcpSocket::new_v6().unwrap().bind(v6_addr);
            assert_eq!(v6_collision.unwrap_err().kind(), io::ErrorKind::AddrInUse);
            #[cfg(not(target_os = "macos"))]
            assert_eq!(TcpListener::bind(v6_addr).await.unwrap_err().kind(), io::ErrorKind::AddrInUse);
            #[cfg(not(windows))]
            {
                let conn = timeout(Duration::from_secs(1), TcpStream::connect(v6_addr))
                    .await
                    .expect("guarded IPv6 peer port must refuse immediately rather than time out");
                assert_eq!(conn.unwrap_err().kind(), io::ErrorKind::ConnectionRefused);
            }
        }
        #[cfg(windows)]
        assert_eq!(listening_families(v4_port), Some((true, false)));
        drop(v4);
    }
}
