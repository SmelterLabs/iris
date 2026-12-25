//! The connections of the web server, in the desktop app and in `iris-web`: how long one may
//! stay silent, how many a peer that is not paired may hold open, and how all of them end when
//! the server is stopped.
//!
//! `web_auth::guard` sees a request only once its head is complete, so what a stranger can do
//! before that, or between requests, is bounded here. With pairing on, a connection counts as
//! a stranger's from the start of each request until the guard has found a paired device's
//! key in it. When there are too many strangers the oldest one is closed and the new
//! connection is let in, so a paired browser always gets the chance to show its key.

use axum::body::{Body, HttpBody};
use axum::extract::{ConnectInfo, Request};
use axum::http::StatusCode;
use axum::middleware::{from_fn, Next};
use axum::response::{IntoResponse, Response};
use axum::serve::Listener;
use axum::{Extension, Router};
use futures_util::StreamExt;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use hyper_util::server::conn::auto;
use hyper_util::service::TowerToHyperService;
use std::collections::VecDeque;
use std::net::{IpAddr, SocketAddr};
use std::pin::pin;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::net::{TcpListener, TcpSocket};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

/// Listen on `addr`, and be the only one there. Windows would otherwise let a program of
/// another account take the same port on one address of the computer while this server has it
/// on all of them, and send that program the connections. Other systems refuse that anyway.
pub async fn listen(addr: SocketAddr) -> std::io::Result<TcpListener> {
    let socket = if addr.is_ipv4() { TcpSocket::new_v4() } else { TcpSocket::new_v6() }?;
    #[cfg(windows)]
    take_for_this_socket_only(&socket)?;
    // So a restart gets its port back while connections from before are still winding down.
    #[cfg(not(windows))]
    socket.set_reuseaddr(true)?;
    socket.bind(addr)?;
    socket.listen(1024)
}

#[cfg(windows)]
fn take_for_this_socket_only(socket: &TcpSocket) -> std::io::Result<()> {
    use std::os::windows::io::AsRawSocket;
    #[link(name = "ws2_32")]
    extern "system" {
        fn setsockopt(socket: usize, level: i32, name: i32, value: *const i32, len: i32) -> i32;
    }
    const SOL_SOCKET: i32 = 0xffff;
    const SO_EXCLUSIVEADDRUSE: i32 = !4;
    let on = 1i32;
    // SAFETY: the socket is open for as long as `socket` is borrowed, and `on` is the four
    // bytes this option takes.
    let failed = unsafe {
        setsockopt(socket.as_raw_socket() as usize, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, &on, size_of::<i32>() as i32)
    };
    if failed == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

#[derive(Clone, Copy)]
struct Limits {
    /// Time to deliver a whole request head, counted from the opening of the connection or
    /// from the end of the request before it. So it also ends an unused connection.
    head: Duration,
    /// Longest silence while the body of a request is on its way.
    body: Duration,
    /// How long a command that is running when the server is stopped may take to finish.
    grace: Duration,
    /// Most connections of strangers, all addresses together.
    strangers: usize,
    /// Most connections of strangers from one address.
    strangers_per_address: usize,
}

/// A browser opens at most six connections to a server. The total stays well under the 256
/// open files that the strictest common system default allows a process.
const LIMITS: Limits = Limits {
    head: Duration::from_secs(30),
    body: Duration::from_secs(60),
    grace: Duration::from_secs(2),
    strangers: 128,
    strangers_per_address: 64,
};

struct Stranger {
    id: u64,
    peer: IpAddr,
    close: CancellationToken,
}

/// The open connections not known to be a paired device's, oldest first.
#[derive(Default)]
struct Strangers {
    next_id: u64,
    open: VecDeque<Stranger>,
}

fn lock(strangers: &Mutex<Strangers>) -> MutexGuard<'_, Strangers> {
    strangers.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A connection's entry among the strangers, which goes when the connection ends. Every
/// request on the connection carries it.
#[derive(Clone)]
pub struct Visitor(Arc<Entry>);

struct Entry {
    id: u64,
    peer: IpAddr,
    close: CancellationToken,
    strangers: Arc<Mutex<Strangers>>,
}

impl Visitor {
    /// Let a new connection in, closing the oldest ones of strangers while there is no room.
    fn admit(strangers: &Arc<Mutex<Strangers>>, peer: IpAddr, limits: Limits) -> Self {
        let mut all = lock(strangers);
        loop {
            let from_peer = all.open.iter().filter(|s| s.peer == peer).count();
            let leaves = if from_peer >= limits.strangers_per_address {
                all.open.iter().position(|s| s.peer == peer)
            } else {
                (all.open.len() >= limits.strangers).then_some(0)
            };
            match leaves.and_then(|index| all.open.remove(index)) {
                Some(oldest) => oldest.close.cancel(),
                None => break,
            }
        }
        let id = all.next_id;
        all.next_id += 1;
        drop(all);
        let visitor = Self(Arc::new(Entry {
            id,
            peer,
            close: CancellationToken::new(),
            strangers: Arc::clone(strangers),
        }));
        visitor.arrive();
        visitor
    }

    /// A request begins: whoever sends it is a stranger until it shows a key that is good
    /// now. A device that was removed since the request before is one again.
    fn arrive(&self) {
        let Entry { id, peer, close, strangers } = &*self.0;
        let mut all = lock(strangers);
        if !all.open.iter().any(|s| s.id == *id) {
            all.open.push_back(Stranger { id: *id, peer: *peer, close: close.clone() });
        }
    }

    /// A paired device sent this request: until the next one, the connection does not count
    /// as a stranger's and is not closed to make room.
    pub fn mark_paired(&self) {
        self.0.leave();
    }
}

impl Entry {
    fn leave(&self) {
        lock(&self.strangers).open.retain(|s| s.id != self.id);
    }
}

impl Drop for Entry {
    fn drop(&mut self) {
        self.leave();
    }
}

/// Serve `router` until `stop` is cancelled, then close the port and every connection, and
/// return once the last one is closed. From `stop` on no request begins, one still arriving
/// fails, and every answer still being sent, an event stream included, is cut. A command that
/// is already running, or waiting for its turn, may finish within `LIMITS.grace`; after that
/// it is dropped where it waits, as when its browser hangs up.
///
/// The limits on strangers apply with `pairing` only: without it no connection is ever told
/// apart from another.
pub async fn serve(listener: TcpListener, router: Router, pairing: bool, stop: CancellationToken) {
    serve_within(LIMITS, listener, router, pairing, stop).await;
}

async fn serve_within(
    limits: Limits,
    mut listener: TcpListener,
    router: Router,
    pairing: bool,
    stop: CancellationToken,
) {
    let stopping = stop.clone();
    let router = router.layer(from_fn(move |request: Request, next: Next| {
        answer_until(stopping.clone(), limits.body, request, next)
    }));
    let strangers = Arc::new(Mutex::new(Strangers::default()));
    // Nothing is sent: each connection holds a sender, so the channel ends with the last one.
    let (open, mut all_closed) = mpsc::channel::<()>(1);
    loop {
        let (socket, peer) = tokio::select! {
            biased;
            () = stop.cancelled() => break,
            accepted = Listener::accept(&mut listener) => accepted,
        };
        let mut router = router.clone().layer(Extension(ConnectInfo(peer)));
        let mut close = CancellationToken::new();
        if pairing {
            let visitor = Visitor::admit(&strangers, peer.ip(), limits);
            close = visitor.0.close.clone();
            router = router.layer(Extension(visitor));
        }
        let (open, stop) = (open.clone(), stop.clone());
        tokio::spawn(async move {
            // Dropped last, when the connection and all it was running are gone.
            let _open = open;
            // HTTP/1 only, as axum is built. Told so, the server applies the time limit from
            // the first byte on instead of first waiting to see which version is spoken.
            let mut server = auto::Builder::new(TokioExecutor::new()).http1_only();
            server.http1().timer(TokioTimer::new()).header_read_timeout(limits.head);
            let service = TowerToHyperService::new(router);
            let mut connection = pin!(server.serve_connection(TokioIo::new(socket), service));
            tokio::select! {
                _ = connection.as_mut() => return,
                () = close.cancelled() => return,
                () = stop.cancelled() => connection.as_mut().graceful_shutdown(),
            }
            tokio::select! {
                // Looked at first, so a command never gets another step after its time is up.
                biased;
                () = tokio::time::sleep(limits.grace) => {}
                () = close.cancelled() => {}
                _ = connection => {}
            }
        });
    }
    drop(listener);
    drop(open);
    all_closed.recv().await;
}

/// Answer one request, as long as the server is not stopped.
async fn answer_until(stop: CancellationToken, silence: Duration, request: Request, next: Next) -> Response {
    // The head was completed after the switch, on a connection from before it.
    if stop.is_cancelled() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if let Some(visitor) = request.extensions().get::<Visitor>() {
        visitor.arrive();
    }
    let (parts, body) = request.into_parts();
    let body = arriving(body, stop.clone(), silence);
    let (parts, body) = next.run(Request::from_parts(parts, body)).await.into_parts();
    let body = body.into_data_stream().take_until(stop.cancelled_owned());
    Response::from_parts(parts, Body::from_stream(body))
}

/// The body of a request, which fails when the server is stopped before all of it is there,
/// or when nothing more of it comes for `silence`. It fails rather than ends, because a body
/// that ended early could pass for a complete one.
fn arriving(body: Body, stop: CancellationToken, silence: Duration) -> Body {
    if body.is_end_stream() {
        return body;
    }
    let state = Some((body.into_data_stream(), stop));
    Body::from_stream(futures_util::stream::unfold(state, move |state| async move {
        let (mut chunks, stop) = state?;
        let chunk = tokio::select! {
            biased;
            () = stop.cancelled() => Err(axum::Error::new("the server was stopped")),
            chunk = tokio::time::timeout(silence, chunks.next()) => match chunk {
                Ok(chunk) => chunk?,
                Err(_) => Err(axum::Error::new("the rest of the request did not come")),
            },
        };
        let state = chunk.is_ok().then_some((chunks, stop));
        Some((chunk, state))
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web_auth::{guard, now_secs, DeviceAuth};
    use axum::body::Body;
    use axum::routing::get;
    use futures_util::StreamExt;
    use std::net::Ipv4Addr;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    use tokio::time::timeout;

    const LONG: Duration = Duration::from_secs(20);
    /// Limits nothing in a test runs into unless it sets its own.
    const WIDE: Limits = Limits { head: LONG, body: LONG, grace: LONG, strangers: 50, strangers_per_address: 50 };

    async fn start(limits: Limits, router: Router, pairing: bool) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(serve_within(limits, listener, router, pairing, CancellationToken::new()));
        addr
    }

    /// Open a connection and send `start` of a request.
    async fn send(addr: SocketAddr, start: &str) -> TcpStream {
        let mut socket = TcpStream::connect(addr).await.unwrap();
        socket.write_all(start.as_bytes()).await.unwrap();
        socket
    }

    /// Whether the server closes the connection within `wait`.
    async fn closes(socket: &mut TcpStream, wait: Duration) -> bool {
        timeout(wait, async { while matches!(socket.read(&mut [0; 1024]).await, Ok(1..)) {} })
            .await
            .is_ok()
    }

    #[test]
    fn the_oldest_stranger_makes_room_and_a_paired_device_never_does() {
        let limits = Limits { strangers: 4, strangers_per_address: 2, ..WIDE };
        let strangers = Arc::new(Mutex::new(Strangers::default()));
        let admit = |last| Visitor::admit(&strangers, IpAddr::V4(Ipv4Addr::new(192, 0, 2, last)), limits);
        let count = || lock(&strangers).open.len();
        let closed = |visitor: &Visitor| visitor.0.close.is_cancelled();

        let paired = admit(1);
        paired.mark_paired();
        assert_eq!(count(), 0);

        // One address gets two; its third closes its own first and nobody else's.
        let (other, a, b, c) = (admit(2), admit(1), admit(1), admit(1));
        assert!(closed(&a));
        assert!(!closed(&other) && !closed(&b) && !closed(&c));
        assert_eq!(count(), 3);

        // With many addresses the total holds, and the newest is always let in.
        let d = admit(3);
        assert_eq!(count(), 4);
        let e = admit(4);
        assert!(closed(&other));
        assert!(!closed(&b) && !closed(&d) && !closed(&e));
        assert_eq!(count(), 4);

        // A connection that ends gives its place back.
        drop(d);
        assert_eq!(count(), 3);
        assert!(!closed(&paired));
    }

    #[test]
    fn a_connection_keeps_its_place_only_while_its_device_is_paired() {
        let limits = Limits { strangers: 1, ..WIDE };
        let strangers = Arc::new(Mutex::new(Strangers::default()));
        let admit = || Visitor::admit(&strangers, IpAddr::V4(Ipv4Addr::LOCALHOST), limits);

        let phone = admit();
        phone.mark_paired();
        // The next request of the phone shows its key again...
        phone.arrive();
        phone.mark_paired();
        let _one = admit();
        assert!(!phone.0.close.is_cancelled());
        // ...and the one after that no longer does: the device was removed.
        phone.arrive();
        phone.arrive();
        assert_eq!(lock(&strangers).open.len(), 2);
        let _two = admit();
        assert!(phone.0.close.is_cancelled());
        assert_eq!(lock(&strangers).open.len(), 1);
    }

    #[tokio::test]
    async fn a_request_whose_body_goes_silent_is_given_up_and_a_slow_one_is_not() {
        let silence = Duration::from_millis(400);
        let router = Router::new().route(
            "/save",
            axum::routing::post(|body: Result<String, axum::extract::rejection::StringRejection>| async move {
                body.map_or("incomplete".to_string(), |body| format!("saved {body}"))
            }),
        );
        for pairing in [true, false] {
            let addr = start(Limits { body: silence, ..WIDE }, router.clone(), pairing).await;
            let head = "POST /save HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: 4\r\n\r\n";
            let answer = |mut socket: TcpStream| async move {
                let mut answer = String::new();
                let _ = timeout(LONG, socket.read_to_string(&mut answer)).await.expect("answered and closed");
                answer
            };

            let silent = send(addr, &format!("{head}ab")).await;
            assert!(answer(silent).await.contains("incomplete"));

            let mut slow = send(addr, head).await;
            for byte in ["a", "b", "c", "d"] {
                tokio::time::sleep(silence / 2).await;
                slow.write_all(byte.as_bytes()).await.unwrap();
            }
            assert!(answer(slow).await.contains("saved abcd"));
        }
    }

    #[tokio::test]
    async fn an_unfinished_head_and_an_unused_connection_are_closed_but_no_answer_is_cut() {
        let head = Duration::from_millis(300);
        let router = Router::new()
            .route("/quick", get(|| async { "quick" }))
            .route(
                "/slow",
                get(move || async move {
                    tokio::time::sleep(head * 3).await;
                    "slow"
                }),
            )
            .route(
                "/stream",
                get(move || async move {
                    Body::from_stream(futures_util::stream::iter(0..6).then(move |_| async move {
                        tokio::time::sleep(head / 2).await;
                        Ok::<_, std::convert::Infallible>("tick\n")
                    }))
                }),
            );
        for pairing in [true, false] {
            let limits = Limits { head, ..WIDE };
            let addr = start(limits, router.clone(), pairing).await;
            for unfinished in ["", "PRI * HTTP/2", "GET /quick HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow: "] {
                assert!(closes(&mut send(addr, unfinished).await, LONG).await, "{unfinished:?}");
            }
            let mut unused = send(addr, "GET /quick HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
            assert!(closes(&mut unused, LONG).await);

            let ask = |path| async move { reqwest::get(format!("http://{addr}{path}")).await.unwrap().text().await };
            assert_eq!(ask("/quick").await.unwrap(), "quick");
            assert_eq!(ask("/slow").await.unwrap(), "slow");
            assert_eq!(ask("/stream").await.unwrap(), "tick\n".repeat(6));
        }
    }

    #[tokio::test]
    async fn strangers_holding_connections_open_do_not_keep_a_paired_browser_out() {
        let dir = tempfile::tempdir().unwrap();
        let devices = DeviceAuth::beside_config(&dir.path().join("config.json"), || {});
        let code = devices.new_code(now_secs()).unwrap().code;
        let key = devices.pair(IpAddr::V4(Ipv4Addr::LOCALHOST), &code, "Phone", now_secs()).unwrap();
        let cookie = format!("{}={key}", crate::web_auth::COOKIE_NAME);
        let router = Router::new()
            .route(
                "/api/events",
                get(|| async {
                    Body::from_stream(futures_util::stream::unfold((), |()| async {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        Some((Ok::<_, std::convert::Infallible>("tick\n"), ()))
                    }))
                }),
            )
            .fallback(|| async { "app" })
            .layer(axum::middleware::from_fn_with_state(Arc::clone(&devices), guard));
        let events_of = |devices: &DeviceAuth| devices.session_of(&key).1;
        let limits = Limits { head: LONG * 3, body: LONG * 3, strangers: 8, strangers_per_address: 4, ..WIDE };
        let addr = start(limits, router, true).await;
        let ask = |path: &str| {
            reqwest::Client::new()
                .get(format!("http://{addr}{path}"))
                .header("cookie", &cookie)
                .send()
        };

        let events = ask(&events_of(&devices)).await.unwrap();
        assert_eq!(events.status(), 200);
        let mut events = events.bytes_stream();

        let mut held = Vec::new();
        for n in 0..30 {
            let unfinished = if n % 2 == 0 {
                "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n"
            } else {
                "POST /api/pair HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{"
            };
            held.push(send(addr, unfinished).await);
        }

        // A paired browser still gets in, and the stream it had open goes on.
        for _ in 0..3 {
            assert_eq!(ask("/").await.unwrap().text().await.unwrap(), "app");
        }
        for _ in 0..3 {
            assert_eq!(&events.next().await.unwrap().unwrap()[..5], b"tick\n");
        }
        // Of the thirty only the newest are left.
        let mut open = 0;
        for socket in &mut held {
            open += usize::from(!closes(socket, Duration::from_millis(300)).await);
        }
        assert!(open <= limits.strangers_per_address, "{open} are still open");
    }
}
