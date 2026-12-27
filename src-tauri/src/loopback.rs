//! Fast loopback probing and `localhost` connection helpers.
//!
//! On Windows, `getaddrinfo("localhost")` returns `::1` before `127.0.0.1`, and every refused
//! loopback TCP connect retries SYN for ~2 seconds before failing with `ConnectionRefused`.
//! Reading the local TCP listening tables (`GetTcpTable`/`GetTcp6Table` in `iphlpapi.dll`) lets
//! Iris skip refused loopback connects and prefer whichever address family actually listens on
//! that port, while preserving IPv6-only `[::1]`, IPv4-only `127.0.0.1`, dual-stack, and
//! non-localhost targets with clean fallback to ordinary `TcpStream::connect` / OS DNS.

use std::io;
#[cfg(any(windows, test))]
use std::net::IpAddr;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
#[cfg(any(feature = "desktop", test))]
use std::time::Duration;
use tokio::net::TcpStream;
#[cfg(any(feature = "desktop", test))]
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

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

    async fn reserve_unused_port() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        port
    }

    #[tokio::test]
    async fn probe_port_and_conflict_avoid_refused_connects_and_detect_v4_and_v6() {
        // Closed port
        let closed_port = reserve_unused_port().await;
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

        // IPv4-only listener
        let v4_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let v4_port = v4_listener.local_addr().unwrap().port();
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
        if let Ok(v6_listener) = TcpListener::bind("[::1]:0").await {
            let v6_port = v6_listener.local_addr().unwrap().port();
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
        let v4_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let v4_port = v4_listener.local_addr().unwrap().port();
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
        if let Ok(v6_listener) = TcpListener::bind("[::1]:0").await {
            let v6_port = v6_listener.local_addr().unwrap().port();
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
        let closed_port = reserve_unused_port().await;
        let closed_count = Arc::new(AtomicUsize::new(0));
        let err = TEST_CONNECT_COUNT
            .scope(closed_count.clone(), connect_loopback(&format!("localhost:{closed_port}")))
            .await
            .expect_err("closed localhost must fail");
        assert_eq!(err.kind(), io::ErrorKind::ConnectionRefused);
        #[cfg(windows)]
        assert_eq!(closed_count.load(Ordering::Relaxed), 0);
    }

    async fn serve_one_ok(listener: TcpListener) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let body = "{\"status\":\"ok\"}";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        })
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
        let v4_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let v4_port = v4_listener.local_addr().unwrap().port();
        #[cfg(windows)]
        assert_eq!(
            resolve_localhost_target(Some(v4_port), true),
            LocalhostResolution::Addrs([
                SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
            ])
        );
        let server = serve_one_ok(v4_listener).await;
        let resp = send(client.get(format!("http://localhost:{v4_port}/health")))
            .await
            .expect("reqwest should reach IPv4-only localhost");
        assert_eq!(resp.status(), 200);
        server.await.unwrap();

        // IPv6-only server
        if let Ok(v6_listener) = TcpListener::bind("[::1]:0").await {
            let v6_port = v6_listener.local_addr().unwrap().port();
            #[cfg(windows)]
            assert_eq!(
                resolve_localhost_target(Some(v6_port), true),
                LocalhostResolution::Addrs([
                    SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
                    SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                ])
            );
            let server = serve_one_ok(v6_listener).await;
            let resp = send(client.get(format!("http://localhost:{v6_port}/health")))
                .await
                .expect("reqwest should reach IPv6-only localhost");
            assert_eq!(resp.status(), 200);
            server.await.unwrap();
        }

        // Wildcard IPv4 server (0.0.0.0)
        let any4_listener = TcpListener::bind("0.0.0.0:0").await.unwrap();
        let any4_port = any4_listener.local_addr().unwrap().port();
        let server = serve_one_ok(any4_listener).await;
        let resp = send(client.get(format!("http://localhost:{any4_port}/health")))
            .await
            .expect("reqwest should reach 0.0.0.0 listener via localhost");
        assert_eq!(resp.status(), 200);
        server.await.unwrap();

        // Closed port preserves connect error fidelity and skips refused SYN waits when direct.
        let closed_port = reserve_unused_port().await;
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
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_tcp_table_sees_freshly_bound_listeners_immediately() {
        for _ in 0..25 {
            let v4 = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let p4 = v4.local_addr().unwrap().port();
            assert_eq!(
                tcp_table_may_listen(SocketAddr::from((Ipv4Addr::LOCALHOST, p4))),
                Some(true)
            );
            drop(v4);
            assert_eq!(
                tcp_table_may_listen(SocketAddr::from((Ipv4Addr::LOCALHOST, p4))),
                Some(false)
            );
        }
    }

    async fn serve_n_ok(listener: TcpListener, count: usize) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            for _ in 0..count {
                if let Ok((mut sock, _)) = listener.accept().await {
                    let mut buf = [0u8; 4096];
                    let _ = sock.read(&mut buf).await;
                    let body = "{\"status\":\"ok\",\"version\":\"1.0.0\"}";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            }
        })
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

        let mut listeners = vec![TcpListener::bind("127.0.0.1:0").await.unwrap()];
        if let Ok(v6) = TcpListener::bind("[::1]:0").await {
            listeners.push(v6);
        }
        for listener in listeners {
            let port = listener.local_addr().unwrap().port();
            let base = format!("http://localhost:{port}");
            // probe_connection makes 2 requests (/health + /health/detailed),
            // probe_sandbox makes 1, GatewayClient::host_health makes 1 => 4 total.
            let server = serve_n_ok(listener, 4).await;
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
            server.await.unwrap();
        }

        // Closed localhost port must fail cleanly with Unreachable / offline.
        let closed_port = reserve_unused_port().await;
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
    }
}
