//! Optional HTTP + SSE web server (`iris-web`, and the desktop app's Web and mobile access,
//! which `web_access` starts and stops).
//!
//! Serves the built Iris frontend (a `dist/` folder, or the files embedded in the desktop
//! binary) and exposes the same Rust backend commands over `POST /api/cmd/{name}` plus
//! real-time `GET /api/events` SSE streaming. All gateway bearer tokens remain strictly
//! inside Rust.

use crate::attachment_commands::{self, AttachmentState};
use crate::attachments::STORAGE_QUOTA_EXCEEDED_CODE;
use crate::missed_events::EVENTS_MISSED_EVENT;
use crate::web_auth::{DeviceAuth, PairedDevice};
use crate::{account_pool, agent_models, folders, provider_auth, restart_resume, running_sessions, sandboxes, session_link, session_metrics, session_seen, session_titles, voice, workspace_settings, AppState, IrisState};
use axum::body::Body;
use axum::extract::{ConnectInfo, Path as AxumPath, Query, State as AxumState};
use axum::http::{header, Extensions, HeaderMap, HeaderValue, StatusCode, Version};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use futures_util::stream::Stream;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio_stream::wrappers::errors::BroadcastStreamRecvError;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use tokio_util::sync::CancellationToken;
use tower_http::compression::predicate::{Predicate, SizeAbove};
use tower_http::compression::{CompressionLayer, CompressionLevel};
use tower_http::services::{ServeDir, ServeFile};

#[cfg(feature = "desktop")]
use tauri::Manager;

/// Shared context passed to HTTP handlers. Works identically whether running
/// standalone (`iris-web` headless binary) or embedded inside the desktop app.
#[derive(Clone)]
pub struct WebContext {
    #[cfg(feature = "desktop")]
    app: tauri::AppHandle,
    #[cfg(not(feature = "desktop"))]
    app_state: Arc<AppState>,
    #[cfg(not(feature = "desktop"))]
    attachment_state: Arc<AttachmentState>,
}

impl WebContext {
    #[cfg(feature = "desktop")]
    pub fn from_app(app: tauri::AppHandle) -> Self {
        Self { app }
    }

    #[cfg(not(feature = "desktop"))]
    pub fn from_headless(app_state: Arc<AppState>, attachment_state: Arc<AttachmentState>) -> Self {
        Self {
            app_state,
            attachment_state,
        }
    }

    fn app_state(&self) -> IrisState<'_, AppState> {
        #[cfg(feature = "desktop")]
        {
            self.app.state::<AppState>()
        }
        #[cfg(not(feature = "desktop"))]
        {
            IrisState(&*self.app_state)
        }
    }

    fn attachment_state(&self) -> IrisState<'_, AttachmentState> {
        #[cfg(feature = "desktop")]
        {
            self.app.state::<AttachmentState>()
        }
        #[cfg(not(feature = "desktop"))]
        {
            IrisState(&*self.attachment_state)
        }
    }

    fn subscribe_events(&self, epoch: Option<&str>, after_seq: Option<u64>) -> crate::ReplaySubscription {
        let state = self.app_state();
        state.web_event_replay.subscribe(&state.web_events, epoch, after_seq)
    }
}

/// Where the files of the frontend come from. Either way an address that names no file
/// answers with `index.html`, and every file gets the `static_cache_control` rules.
pub enum Frontend {
    /// A folder of built files on disk (`iris-web`).
    Dir(PathBuf),
    /// Files found by request path, such as those embedded in the desktop binary. The path
    /// starts with `/` and never holds `..`, `\` or `:`.
    Lookup(Arc<dyn Fn(&str) -> Option<FrontendFile> + Send + Sync>),
}

pub struct FrontendFile {
    pub bytes: Vec<u8>,
    pub mime_type: String,
}

/// Build the Axum router serving `/api/*` and (when provided) the static frontend. With
/// `devices`, every route is behind `web_auth::guard`: only a paired device gets past the
/// pairing page. Without, every route is behind `web_auth::open_guard`, which keeps websites
/// out; `own_names` are the names the server may be opened by over plain http.
pub fn build_router(
    ctx: WebContext,
    frontend: Option<Frontend>,
    devices: Option<Arc<DeviceAuth>>,
    own_names: Vec<String>,
) -> Router {
    let trust_proxy = devices
        .as_ref()
        .map(|d| d.trust_proxy_flag())
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    build_router_with_limiters(
        ctx,
        frontend,
        devices,
        own_names,
        Arc::new(ClientRateLimiter::for_uploads()),
        Arc::new(ClientRateLimiter::for_ai_commands()),
        trust_proxy,
    )
}

fn build_router_with_limiters(
    ctx: WebContext,
    frontend: Option<Frontend>,
    devices: Option<Arc<DeviceAuth>>,
    own_names: Vec<String>,
    upload_limiter: Arc<ClientRateLimiter>,
    ai_limiter: Arc<ClientRateLimiter>,
    trust_proxy: Arc<AtomicBool>,
) -> Router {
    let router = Router::new()
        .merge(ctx.app_state().media.router("/api/media/{token}"))
        .route("/api/health", get(handle_health))
        .route("/api/events", get(handle_events))
        .route("/api/cmd/{name}", post(handle_command).layer(compression()))
        .route(UPLOAD_ROUTE, post(handle_attachment_upload))
        .layer(Extension(TrustProxy(trust_proxy)))
        .layer(Extension(AiRateLimiter(ai_limiter)))
        .layer(Extension(UploadRateLimiter(upload_limiter)))
        .with_state(ctx);
    let router = match frontend {
        Some(frontend) => router.merge(frontend_router(frontend)),
        None => router,
    };
    match devices {
        Some(devices) => router.layer(axum::middleware::from_fn_with_state(devices, crate::web_auth::guard)),
        None => {
            let own_names: Arc<[String]> = own_names.into();
            router.layer(axum::middleware::from_fn_with_state(own_names, crate::web_auth::open_guard))
        }
    }
}

/// Commands whose answers are never compressed. The first three can hand out a secret of their
/// own: a voice key or token, a sign-in code. The length of a compressed answer can give away a
/// secret that stands next to text someone else chose. The others answer with pictures, which
/// are compressed already, or with the random address of one file.
const UNCOMPRESSED_COMMANDS: [&str; 8] = [
    "voice_live",
    "start_provider_login",
    "poll_provider_login",
    "attachments_preview",
    "sent_image_thumbnails",
    "sent_image_preview",
    "resolve_inline_media",
    "download_workspace_file",
];

/// Marks the answer of one of the `UNCOMPRESSED_COMMANDS`.
#[derive(Clone)]
struct Uncompressed;

/// Compresses text for a browser that accepts it. It goes only on the frontend's files and the
/// commands, so the event stream, media, uploads and everything `web_auth` answers itself
/// (pairing, sign-in) stay as they are. The highest levels would make the main script a fifth
/// smaller still, but take about 2 s of processor time for it; level 4 takes about 30 ms.
fn compression() -> CompressionLayer<impl Predicate> {
    // An answer below 1 KB fits one packet either way.
    CompressionLayer::new().quality(CompressionLevel::Precise(4)).compress_when(SizeAbove::new(1024).and(
        |_: StatusCode, _: Version, headers: &HeaderMap, extensions: &Extensions| {
            let kind = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("");
            let text = kind.starts_with("text/")
                || ["json", "javascript", "svg+xml"].iter().any(|format| kind.contains(format));
            text && extensions.get::<Uncompressed>().is_none()
        },
    ))
}

fn frontend_router(frontend: Frontend) -> Router {
    let files = match frontend {
        Frontend::Dir(dir) => {
            let index = dir.join("index.html");
            Router::new().fallback_service(ServeDir::new(&dir).fallback(ServeFile::new(index)))
        }
        Frontend::Lookup(lookup) => Router::new().fallback_service(get(
            move |uri: axum::http::Uri| {
                let path = uri.path();
                let named = path
                    .split('/')
                    .all(|part| part != ".." && !part.contains(['\\', ':']));
                let file = Some(path)
                    .filter(|path| named && *path != "/")
                    .and_then(|path| lookup(path))
                    .or_else(|| lookup("/index.html"));
                std::future::ready(match file {
                    Some(file) => ([(header::CONTENT_TYPE, file.mime_type)], file.bytes).into_response(),
                    None => StatusCode::NOT_FOUND.into_response(),
                })
            },
        )),
    };
    files
        .layer(compression())
        .layer(axum::middleware::from_fn(static_cache_headers))
        .layer(axum::middleware::map_response(forbid_framing))
}

/// No page may show the interface in a frame, where a person could be led to click in it
/// without seeing it. Only the frontend gets these headers; the `/api` routes answer with
/// data, not pages to click. `vite.config.ts` sends the same ones when it serves a live server.
async fn forbid_framing(mut resp: Response) -> Response {
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    resp
}

/// `Cache-Control` for a file of the frontend. Vite puts a content hash in every name under
/// `/assets/`, so those never change and may be kept for good. Everything else (the page
/// itself, the service worker, the manifest, icons) is checked with the server on each load:
/// without this a browser guesses a lifetime from `Last-Modified` and an installed web app
/// can keep showing an old build after the server was updated.
pub fn static_cache_control(path: &str) -> &'static str {
    if path.starts_with("/assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

async fn static_cache_headers(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let value = static_cache_control(req.uri().path());
    let mut resp = next.run(req).await;
    if resp.status().is_success() || resp.status() == StatusCode::NOT_MODIFIED {
        resp.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static(value));
        // Said on the short answers without a body too (304, `HEAD`), so a cache in between
        // never hands a compressed file to a client that cannot read it.
        resp.headers_mut()
            .insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
    resp
}

/// Bind and serve Iris web/PWA until the listener is dropped or the process exits.
pub async fn serve(
    addr: SocketAddr,
    ctx: WebContext,
    frontend: Option<Frontend>,
    devices: Option<Arc<DeviceAuth>>,
    own_names: Vec<String>,
    trust_proxy: bool,
) -> Result<(), String> {
    let failed = |e| format!("Could not bind Iris web server on {addr}: {e}");
    let listener = crate::web_connections::listen(addr).await.map_err(failed)?;
    let trust_proxy_flag = if let Some(devices) = &devices {
        devices.serve_at(listener.local_addr().map_err(failed)?.port(), true);
        devices.set_trust_proxy(trust_proxy);
        devices.trust_proxy_flag()
    } else {
        Arc::new(AtomicBool::new(trust_proxy))
    };
    let pairing = devices.is_some();
    let router = build_router_with_limiters(
        ctx,
        frontend,
        devices,
        own_names,
        Arc::new(ClientRateLimiter::for_uploads()),
        Arc::new(ClientRateLimiter::for_ai_commands()),
        trust_proxy_flag,
    );
    crate::web_connections::serve(listener, router, pairing, CancellationToken::new()).await;
    Ok(())
}

async fn handle_health() -> impl IntoResponse {
    Json(json!({
        "status": "ok",
        "version": env!("CARGO_PKG_VERSION"),
        "mode": "web",
    }))
}

#[derive(Debug, Default, Deserialize)]
struct EventsQuery {
    after_seq: Option<String>,
    epoch: Option<String>,
}

fn parse_event_cursor(
    query: Option<&EventsQuery>,
    headers: &HeaderMap,
) -> (Option<String>, Option<u64>) {
    // Browsers only attach `Last-Event-ID` when natively auto-reconnecting an existing
    // EventSource, so it is strictly newer than any `?after_seq=` baked into that EventSource's
    // original URL. Malformed headers fail closed instead of falling back to a stale query.
    if let Some(raw) = headers.get("last-event-id") {
        let Ok(raw) = raw.to_str() else {
            return (None, None);
        };
        let Some((epoch, seq)) = raw.rsplit_once(':') else {
            return (None, None);
        };
        let epoch = epoch.trim();
        let Ok(seq) = seq.trim().parse::<u64>() else {
            return (None, None);
        };
        if epoch.is_empty() {
            return (None, None);
        }
        return (Some(epoch.to_string()), Some(seq));
    }
    if let Some(q) = query {
        if q.epoch.is_some() || q.after_seq.is_some() {
            let epoch = q.epoch.as_deref().filter(|s| !s.is_empty()).map(str::to_string);
            let after_seq = q.after_seq.as_deref().and_then(|s| s.parse::<u64>().ok());
            return (epoch, after_seq);
        }
    }
    (None, None)
}

async fn handle_events(
    AxumState(ctx): AxumState<WebContext>,
    query: Result<Query<EventsQuery>, axum::extract::rejection::QueryRejection>,
    headers: HeaderMap,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let (req_epoch, after_seq) = parse_event_cursor(query.as_ref().ok().map(|q| &q.0), &headers);
    let sub = ctx.subscribe_events(req_epoch.as_deref(), after_seq);
    let epoch = sub.epoch;
    let snapshot_seq = sub.seq;
    let mut initial_frames: Vec<Result<Event, Infallible>> = Vec::with_capacity(sub.replay.len() + 1);
    for ev in sub.replay {
        initial_frames.push(Ok(
            Event::default()
                .id(format!("{epoch}:{}", ev.seq))
                .event(ev.event)
                .data(ev.data.as_ref()),
        ));
    }
    let sync_data = json!({
        "epoch": &epoch,
        "seq": snapshot_seq,
        "caughtUp": sub.caught_up,
    })
    .to_string();
    initial_frames.push(Ok(
        Event::default()
            .id(format!("{epoch}:{snapshot_seq}"))
            .event(SYNC_EVENT)
            .data(sync_data),
    ));

    let stream_seq = Arc::new(AtomicU64::new(snapshot_seq));
    let live_epoch = epoch.clone();
    let live_seq = Arc::clone(&stream_seq);
    let stream = BroadcastStream::new(sub.rx).filter_map(move |item| match item {
        // Only takes up room in the channel (see `WebEvent`).
        Ok(ev) if ev.event.is_empty() => None,
        Ok(ev) if ev.seq > 0 && ev.seq <= snapshot_seq => None,
        Ok(ev) => {
            let data = serde_json::to_string(&ev.payload).unwrap_or_else(|_| "null".to_string());
            let mut frame = Event::default().event(ev.event).data(data);
            if ev.seq > 0 {
                live_seq.store(ev.seq, Ordering::Release);
                frame = frame.id(format!("{live_epoch}:{}", ev.seq));
            }
            Some(Ok(frame))
        }
        // This client was too slow and the oldest events are gone. Told here, between what it has
        // and what comes next, it can hold back the rest until it has asked for them.
        Err(BroadcastStreamRecvError::Lagged(_)) => {
            Some(Ok(Event::default().event(EVENTS_MISSED_EVENT).data("{}")))
        }
    });
    // A named event on a timer, beside the comment keep-alive: a page cannot see comments, so
    // without this it has no way to tell a quiet stream from a dead one. A phone or tablet
    // kills the connection of a page in the background without the page being told.
    let hb_epoch = epoch;
    let hb_seq = stream_seq;
    let heartbeat = futures_util::stream::unfold((), move |()| {
        let hb_epoch = hb_epoch.clone();
        let hb_seq = Arc::clone(&hb_seq);
        async move {
            tokio::time::sleep(HEARTBEAT_INTERVAL).await;
            let seq = hb_seq.load(Ordering::Acquire);
            let data = json!({ "epoch": hb_epoch, "seq": seq }).to_string();
            Some((
                Ok(Event::default()
                    .id(format!("{hb_epoch}:{seq}"))
                    .event(HEARTBEAT_EVENT)
                    .data(data)),
                (),
            ))
        }
    });
    let initial = futures_util::stream::iter(initial_frames);
    let tail = futures_util::stream::select(stream, heartbeat);
    Sse::new(futures_util::StreamExt::chain(initial, tail)).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(20))
            .text("ping"),
    )
}

/// Name of the initial cursor-sync event of `/api/events`; the frontend's `SYNC_EVENT`.
pub const SYNC_EVENT: &str = "iris://sync";
/// Name of the timer event of `/api/events`; the frontend's `HEARTBEAT_EVENT`.
pub const HEARTBEAT_EVENT: &str = "iris://heartbeat";
/// The frontend treats 35 s without any event as a dead stream.
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(10);

/// Whether a web command triggers AI / model execution or scheduled AI jobs and therefore
/// counts against the per-client AI rate and concurrency limiter.
fn is_ai_triggering_command(name: &str, args: &Value) -> bool {
    match name {
        "send_turn" | "start_run" | "generate_session_title" | "create_job" | "run_job_now" => true,
        "voice_live" => args
            .get("action")
            .and_then(Value::as_str)
            .is_some_and(|action| action.trim().eq_ignore_ascii_case("session")),
        _ => false,
    }
}

async fn handle_command(
    AxumState(ctx): AxumState<WebContext>,
    AxumPath(name): AxumPath<String>,
    Extension(AiRateLimiter(ai_limiter)): Extension<AiRateLimiter>,
    Extension(TrustProxy(trust_proxy)): Extension<TrustProxy>,
    paired: Option<Extension<PairedDevice>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let args = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let _ai_permit = if is_ai_triggering_command(&name, &args) {
        let client_key = request_client_key(
            paired.as_ref().map(|Extension(d)| d),
            peer.map(|Extension(ConnectInfo(addr))| addr),
            &headers,
            trust_proxy.load(Ordering::Acquire),
        );
        match ai_limiter.acquire(&client_key, Instant::now()) {
            Ok(permit) => Some(permit),
            Err(RateLimitError::TooManyConcurrent) => {
                return rate_limit_error(
                    5,
                    "Too many AI requests are already in progress. Wait for one to finish and try again.",
                );
            }
            Err(RateLimitError::RateExceeded { retry_after_secs }) => {
                return rate_limit_error(
                    retry_after_secs,
                    "Too many AI requests in a short time. Wait a moment and try again.",
                );
            }
        }
    } else {
        None
    };
    let mut resp = match Box::pin(dispatch_command(&ctx, &name, args, paired.is_some())).await {
        Ok(val) => {
            let mut resp = Json(val).into_response();
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-store"),
            );
            resp
        }
        Err((status, message)) => (status, Json(json!({ "error": message }))).into_response(),
    };
    if UNCOMPRESSED_COMMANDS.contains(&name.as_str()) {
        resp.extensions_mut().insert(Uncompressed);
    }
    resp
}

/// Where a browser sends a file of its own device to attach (see `handle_attachment_upload`).
pub const UPLOAD_ROUTE: &str = "/api/attachments/upload";
/// Largest file a browser may send. The same ceiling as the bridge plugin's default for the
/// next hop, from this computer to an agent's host.
pub const MAX_DEVICE_UPLOAD_BYTES: u64 = 256 * 1024 * 1024;
/// Maximum simultaneous device uploads allowed from a single client.
pub const MAX_CONCURRENT_UPLOADS_PER_CLIENT: usize = 4;
/// Maximum device uploads accepted from a single client inside `UPLOAD_RATE_WINDOW`.
pub const MAX_UPLOADS_PER_CLIENT_WINDOW: usize = 30;
/// Sliding window duration for the per-client upload rate limit.
pub const UPLOAD_RATE_WINDOW: Duration = Duration::from_secs(60);
/// Maximum simultaneous AI-triggering commands allowed from a single client.
pub const MAX_CONCURRENT_AI_COMMANDS_PER_CLIENT: usize = 6;
/// Maximum AI-triggering commands accepted from a single client inside `AI_COMMAND_RATE_WINDOW`.
pub const MAX_AI_COMMANDS_PER_CLIENT_WINDOW: usize = 30;
/// Sliding window duration for the per-client AI command rate limit.
pub const AI_COMMAND_RATE_WINDOW: Duration = Duration::from_secs(60);
/// The one body type the upload route takes. It is not a type a web form can send, so a page
/// of another site cannot post here without a preflight, which this server never grants.
const UPLOAD_CONTENT_TYPE: &str = "application/octet-stream";

#[derive(Clone)]
struct UploadRateLimiter(Arc<ClientRateLimiter>);

#[derive(Clone)]
struct AiRateLimiter(Arc<ClientRateLimiter>);

#[derive(Clone)]
struct TrustProxy(Arc<AtomicBool>);

#[derive(Default)]
struct ClientLimitState {
    active: usize,
    recent: VecDeque<Instant>,
}

/// Per-client concurrency and sliding-window rate limiter shared by upload and AI-triggering routes.
struct ClientRateLimiter {
    max_concurrent: usize,
    max_per_window: usize,
    window: Duration,
    clients: Mutex<HashMap<String, ClientLimitState>>,
}

#[derive(Debug, PartialEq, Eq)]
enum RateLimitError {
    TooManyConcurrent,
    RateExceeded { retry_after_secs: u64 },
}

struct RateLimitPermit {
    limiter: Arc<ClientRateLimiter>,
    client: String,
}

impl Drop for RateLimitPermit {
    fn drop(&mut self) {
        let mut clients = self.limiter.clients.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(state) = clients.get_mut(&self.client) {
            state.active = state.active.saturating_sub(1);
            if state.active == 0 && state.recent.is_empty() {
                clients.remove(&self.client);
            }
        }
    }
}

impl ClientRateLimiter {
    fn for_uploads() -> Self {
        Self::new(
            MAX_CONCURRENT_UPLOADS_PER_CLIENT,
            MAX_UPLOADS_PER_CLIENT_WINDOW,
            UPLOAD_RATE_WINDOW,
        )
    }

    fn for_ai_commands() -> Self {
        Self::new(
            MAX_CONCURRENT_AI_COMMANDS_PER_CLIENT,
            MAX_AI_COMMANDS_PER_CLIENT_WINDOW,
            AI_COMMAND_RATE_WINDOW,
        )
    }

    fn new(max_concurrent: usize, max_per_window: usize, window: Duration) -> Self {
        Self {
            max_concurrent,
            max_per_window,
            window,
            clients: Mutex::new(HashMap::new()),
        }
    }

    fn acquire(self: &Arc<Self>, client: &str, now: Instant) -> Result<RateLimitPermit, RateLimitError> {
        let mut clients = self.clients.lock().unwrap_or_else(|p| p.into_inner());
        // Periodically drop idle clients so long-running servers do not accumulate keys.
        if clients.len() > 64 {
            clients.retain(|_, state| {
                while state.recent.front().is_some_and(|t| now.saturating_duration_since(*t) >= self.window) {
                    state.recent.pop_front();
                }
                state.active > 0 || !state.recent.is_empty()
            });
        }
        let state = clients.entry(client.to_string()).or_default();
        while state.recent.front().is_some_and(|t| now.saturating_duration_since(*t) >= self.window) {
            state.recent.pop_front();
        }
        if state.active >= self.max_concurrent {
            return Err(RateLimitError::TooManyConcurrent);
        }
        if state.recent.len() >= self.max_per_window {
            let oldest = state.recent.front().copied().unwrap_or(now);
            let wait = self.window.saturating_sub(now.saturating_duration_since(oldest));
            let retry_after_secs = wait.as_secs().max(1);
            return Err(RateLimitError::RateExceeded { retry_after_secs });
        }
        state.active += 1;
        state.recent.push_back(now);
        Ok(RateLimitPermit {
            limiter: Arc::clone(self),
            client: client.to_string(),
        })
    }
}

fn request_client_key(
    paired: Option<&PairedDevice>,
    peer: Option<SocketAddr>,
    headers: &HeaderMap,
    trust_proxy: bool,
) -> String {
    if let Some(device) = paired {
        return format!("device:{}", device.id);
    }
    if let Some(addr) = peer {
        return format!("ip:{}", crate::web_auth::client_ip(addr.ip(), headers, trust_proxy));
    }
    "ip:unknown".to_string()
}

#[derive(Deserialize)]
struct UploadQuery {
    name: String,
    #[serde(default)]
    source: Option<String>,
}

fn upload_error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

fn rate_limit_error(retry_after_secs: u64, message: &str) -> Response {
    let mut resp = upload_error(StatusCode::TOO_MANY_REQUESTS, message);
    resp.headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from(retry_after_secs));
    resp
}

/// `POST /api/attachments/upload?name=<file name>&source=<where from>` with the file as the
/// raw body: stages a file of the browser's device beside the server's config, as a clipboard
/// picture is staged in the desktop app, and answers with its `StagedAttachment`. The body is
/// written to disk as it arrives and never held whole in memory. From there the attachment
/// is previewed, uploaded to a remote agent host and sent by the ordinary commands.
async fn handle_attachment_upload(
    AxumState(ctx): AxumState<WebContext>,
    Extension(UploadRateLimiter(limiter)): Extension<UploadRateLimiter>,
    Extension(TrustProxy(trust_proxy)): Extension<TrustProxy>,
    paired: Option<Extension<PairedDevice>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    Query(query): Query<UploadQuery>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let client_key = request_client_key(
        paired.as_ref().map(|Extension(d)| d),
        peer.map(|Extension(ConnectInfo(addr))| addr),
        &headers,
        trust_proxy.load(Ordering::Acquire),
    );
    let _permit = match limiter.acquire(&client_key, Instant::now()) {
        Ok(permit) => permit,
        Err(RateLimitError::TooManyConcurrent) => {
            return rate_limit_error(
                5,
                "Too many uploads are already in progress. Wait for one to finish and try again.",
            );
        }
        Err(RateLimitError::RateExceeded { retry_after_secs }) => {
            return rate_limit_error(
                retry_after_secs,
                "Too many uploads in a short time. Wait a moment and try again.",
            );
        }
    };

    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(';').next().unwrap_or("").trim().to_ascii_lowercase());
    if content_type.as_deref() != Some(UPLOAD_CONTENT_TYPE) {
        return upload_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            format!("Send the file as {UPLOAD_CONTENT_TYPE}."),
        );
    }
    if crate::attachments::refuses_upload_name(&query.name) {
        return upload_error(
            StatusCode::BAD_REQUEST,
            format!(
                "\"{}\" could not be attached: Iris does not attach files that usually hold passwords or keys.",
                query.name
            ),
        );
    }
    let too_large = || {
        upload_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!(
                "\"{}\" is too large to attach from this device (over {} MB).",
                query.name,
                MAX_DEVICE_UPLOAD_BYTES / (1024 * 1024)
            ),
        )
    };
    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if declared.is_some_and(|len| len > MAX_DEVICE_UPLOAD_BYTES) {
        return too_large();
    }

    let store = std::sync::Arc::clone(&ctx.attachment_state().store);
    let start_store = Arc::clone(&store);
    // `reservation` is declared before `file` so `file` closes before Drop removes the temp file,
    // and if the handler is dropped while `begin_upload` runs, the dropped guard cleans up too.
    let reservation = match tokio::task::spawn_blocking(move || start_store.begin_upload(declared)).await {
        Ok(Ok(started)) => started,
        Ok(Err(err)) if err.code == STORAGE_QUOTA_EXCEEDED_CODE => {
            return upload_error(StatusCode::INSUFFICIENT_STORAGE, err.message);
        }
        Ok(Err(err)) => return upload_error(StatusCode::INTERNAL_SERVER_ERROR, err.message),
        Err(e) => return upload_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };
    let options = tokio::fs::OpenOptions::from(crate::private_files::write_options());
    let mut file = match options.open(reservation.path()).await {
        Ok(file) => file,
        Err(e) => {
            return upload_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Could not keep \"{}\": {e}", query.name),
            )
        }
    };
    let mut reserved = reservation.reserved_bytes();
    let mut received: u64 = 0;
    let mut stream = body.into_data_stream();
    let mut failure: Option<Response> = None;
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(_) => {
                failure = Some(upload_error(StatusCode::BAD_REQUEST, "The upload was interrupted."));
                break;
            }
        };
        received += chunk.len() as u64;
        if received > MAX_DEVICE_UPLOAD_BYTES {
            failure = Some(too_large());
            break;
        }
        if received > reserved {
            let check_store = Arc::clone(&store);
            let check_id = reservation.id().to_string();
            match tokio::task::spawn_blocking(move || check_store.reserve_upload_bytes(&check_id, received)).await {
                Ok(Ok(next_reserved)) => reserved = next_reserved,
                Ok(Err(err)) if err.code == STORAGE_QUOTA_EXCEEDED_CODE => {
                    failure = Some(upload_error(StatusCode::INSUFFICIENT_STORAGE, err.message));
                    break;
                }
                Ok(Err(err)) => {
                    failure = Some(upload_error(StatusCode::INTERNAL_SERVER_ERROR, err.message));
                    break;
                }
                Err(e) => {
                    failure = Some(upload_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()));
                    break;
                }
            }
        }
        if let Err(e) = file.write_all(&chunk).await {
            failure = Some(upload_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Could not keep \"{}\": {e}", query.name),
            ));
            break;
        }
    }
    if failure.is_none() {
        if let Err(e) = file.flush().await {
            failure = Some(upload_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Could not keep \"{}\": {e}", query.name),
            ));
        }
    }
    drop(file);
    if let Some(response) = failure {
        return response;
    }

    let name = query.name;
    let source = query.source.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "upload".to_string());
    let staged = tokio::task::spawn_blocking(move || reservation.finish(&name, &source)).await;
    match staged {
        Ok(Ok(staged)) => {
            let mut resp = Json(staged).into_response();
            resp.headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            resp
        }
        Ok(Err(err)) if err.code == STORAGE_QUOTA_EXCEEDED_CODE => {
            upload_error(StatusCode::INSUFFICIENT_STORAGE, err.message)
        }
        Ok(Err(err)) => upload_error(StatusCode::BAD_REQUEST, err.message),
        Err(e) => upload_error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

type CmdResult = Result<Value, (StatusCode, String)>;

fn ok_json<T: Serialize>(value: T) -> CmdResult {
    serde_json::to_value(value).map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

fn map_cmd<T: Serialize, E: ToString>(res: Result<T, E>) -> CmdResult {
    match res {
        Ok(v) => ok_json(v),
        Err(e) => Err((StatusCode::BAD_REQUEST, e.to_string())),
    }
}

fn map_settings<T: Serialize>(
    res: Result<T, workspace_settings::SettingsError>,
) -> CmdResult {
    match res {
        Ok(v) => ok_json(v),
        Err(e) => {
            let msg = serde_json::to_string(&e).unwrap_or_else(|_| e.message);
            Err((StatusCode::BAD_REQUEST, msg))
        }
    }
}

fn req_arg<T: DeserializeOwned>(args: &Value, key: &str) -> Result<T, (StatusCode, String)> {
    let v = args
        .get(key)
        .cloned()
        .ok_or_else(|| (StatusCode::BAD_REQUEST, format!("missing required argument '{key}'")))?;
    serde_json::from_value(v)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("invalid argument '{key}': {e}")))
}

fn opt_arg<T: DeserializeOwned>(args: &Value, key: &str) -> Result<Option<T>, (StatusCode, String)> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => serde_json::from_value(v.clone())
            .map(Some)
            .map_err(|e| (StatusCode::BAD_REQUEST, format!("invalid argument '{key}': {e}"))),
    }
}

/// A browser's edit of a host must leave alone what decides which command Iris runs on the
/// computer and where it writes. Those are set in the desktop app's own window, or, for
/// `iris-web`, which has no window, in its config file.
fn computer_only(kept: bool) -> Result<(), (StatusCode, String)> {
    if kept {
        return Ok(());
    }
    let place = if cfg!(feature = "desktop") {
        "in Iris on the computer itself"
    } else {
        "in the config file on the computer that runs iris-web"
    };
    Err((
        StatusCode::FORBIDDEN,
        format!("The gateway restart command and the Hermes folder can only be changed {place}."),
    ))
}

/// The channel an update from a browser runs on: always the one saved in the settings. A
/// request that names the other one is refused, so nobody gets an update they did not review.
fn saved_update_channel(
    saved: &str,
    asked: Option<&str>,
) -> Result<crate::updater::UpdateChannel, (StatusCode, String)> {
    use crate::updater::UpdateChannel;
    let saved = UpdateChannel::parse(Some(saved));
    if asked.is_some_and(|asked| UpdateChannel::parse(Some(asked)) != saved) {
        return Err((
            StatusCode::CONFLICT,
            format!(
                "The update channel in Settings is {}. Check for updates again, or change the channel there first.",
                saved.as_str()
            ),
        ));
    }
    Ok(saved)
}

/// `paired`: the request came with the key of a paired device (`web_auth::PairedDevice`).
async fn dispatch_command(ctx: &WebContext, name: &str, args: Value, paired: bool) -> CmdResult {
    let state = ctx.app_state();
    match name {
        // --- Bootstrap, config & local UI state ---
        "get_app_bootstrap" => map_cmd(super::get_app_bootstrap(state)),
        "save_ui_preferences" => map_cmd(super::save_ui_preferences(
            state,
            req_arg(&args, "ui")?,
            opt_arg(&args, "by")?,
        )),
        "save_new_session_defaults" => {
            map_cmd(super::save_new_session_defaults(state, req_arg(&args, "defaults")?))
        }
        "save_agent_settings" => {
            map_cmd(super::save_agent_settings(state, req_arg(&args, "settings")?))
        }
        "load_local_session_state" => ok_json(super::load_local_session_state(state)),
        "save_local_session_state" => {
            map_cmd(super::save_local_session_state(state, req_arg(&args, "state")?))
        }
        "patch_local_session_state" => {
            map_cmd(super::patch_local_session_state(state, req_arg(&args, "patch")?))
        }
        "get_session_seen" => ok_json(session_seen::get_session_seen(state)),
        "save_session_seen" => {
            map_cmd(session_seen::save_session_seen(state, req_arg(&args, "markers")?))
        }
        "remove_project" => {
            map_cmd(super::remove_project(state, req_arg(&args, "projectId")?))
        }
        "check_host_secret" => {
            map_cmd(super::check_host_secret(state, req_arg(&args, "hostId")?))
        }

        // --- Hosts, sessions, messages, models & skills ---
        "get_hosts_health" => map_cmd(super::get_hosts_health(state).await),
        "get_host_health" => {
            map_cmd(super::get_host_health(state, req_arg(&args, "hostId")?).await)
        }
        "list_all_sessions" => {
            map_cmd(
                super::list_all_sessions(state, opt_arg(&args, "query")?, opt_arg(&args, "hostId")?)
                    .await,
            )
        }
        "list_agent_sessions" => map_cmd(
            super::list_agent_sessions(
                state,
                req_arg(&args, "agentId")?,
                opt_arg(&args, "query")?,
            )
            .await,
        ),
        "create_session" => map_cmd(
            super::create_session(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "request")?,
            )
            .await,
        ),
        "get_session" => map_cmd(
            super::get_session(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
            )
            .await,
        ),
        "patch_session" => map_cmd(
            super::patch_session(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
                req_arg(&args, "patch")?,
            )
            .await,
        ),
        "delete_session" => map_cmd(
            super::delete_session(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
            )
            .await,
        ),
        "fork_session" => map_cmd(
            super::fork_session(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
            )
            .await,
        ),
        "fork_through_message" => map_cmd(
            super::fork_through_message(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
                req_arg(&args, "messageId")?,
                req_arg(&args, "revision")?,
                req_arg(&args, "requestId")?,
            )
            .await,
        ),
        "set_session_workspace" => map_cmd(
            super::set_session_workspace(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
                req_arg(&args, "cwd")?,
            )
            .await,
        ),
        "rewind_session" => map_cmd(
            super::rewind_session(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
                req_arg(&args, "targetMessageId")?,
            )
            .await,
        ),
        "compress_session" => map_cmd(
            super::compress_session(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
            )
            .await,
        ),
        "get_session_messages" => map_cmd(
            super::get_session_messages(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
                opt_arg(&args, "limit")?,
                opt_arg(&args, "offset")?,
                opt_arg(&args, "beforeCursor")?,
            )
            .await,
        ),
        "search_messages" => map_cmd(
            super::search_messages(state, req_arg(&args, "agentId")?, req_arg(&args, "query")?).await,
        ),
        "list_skills" => map_cmd(super::list_skills(state, req_arg(&args, "agentId")?).await),
        "get_model_options" => {
            map_cmd(super::get_model_options(state, req_arg(&args, "agentId")?).await)
        }
        "set_session_model" => map_cmd(
            super::set_session_model(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
                req_arg(&args, "body")?,
            )
            .await,
        ),
        "list_running_sessions" => {
            map_cmd(running_sessions::list_running_sessions(state).await)
        }
        "watch_session" => map_cmd(
            session_link::watch_session(
                state,
                req_arg(&args, "agentId")?,
                opt_arg(&args, "sessionId")?,
            )
            .await,
        ),
        "answer_run_question" => map_cmd(
            session_link::answer_run_question(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "runId")?,
                req_arg(&args, "requestId")?,
                opt_arg(&args, "executionGeneration")?,
                req_arg(&args, "answer")?,
            )
            .await,
        ),
        "get_session_links" => map_cmd(session_link::get_session_links(state)),
        "list_session_subagents" => map_cmd(
            super::list_session_subagents(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
            )
            .await,
        ),
        "get_subagent_tail" => map_cmd(
            super::get_subagent_tail(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
                req_arg(&args, "subagentId")?,
            )
            .await,
        ),
        "get_subagent_transcript" => map_cmd(
            super::get_subagent_transcript(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
                req_arg(&args, "subagentId")?,
                opt_arg(&args, "limit")?,
                opt_arg(&args, "cursor")?,
            )
            .await,
        ),
        "steer_subagent" => map_cmd(
            super::steer_subagent(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
                req_arg(&args, "subagentId")?,
                req_arg(&args, "text")?,
            )
            .await,
        ),
        "continue_subagent" => map_cmd(
            super::continue_subagent(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
                req_arg(&args, "subagentId")?,
                req_arg(&args, "text")?,
            )
            .await,
        ),
        "stop_subagent" => map_cmd(
            super::stop_subagent(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
                req_arg(&args, "subagentId")?,
            )
            .await,
        ),
        "list_background_tasks" => map_cmd(
            super::list_background_tasks(
                state,
                req_arg(&args, "agentId")?,
                opt_arg(&args, "sessionId")?,
                opt_arg(&args, "includeExited")?,
            )
            .await,
        ),
        "list_all_background_tasks" => map_cmd(
            super::list_all_background_tasks(state, opt_arg(&args, "includeExited")?).await,
        ),
        "get_background_task_output" => map_cmd(
            super::get_background_task_output(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "taskId")?,
                opt_arg(&args, "tailLines")?,
                opt_arg(&args, "maxBytes")?,
                opt_arg(&args, "since")?,
            )
            .await,
        ),
        "control_background_task" => map_cmd(
            super::control_background_task(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "taskId")?,
                req_arg(&args, "action")?,
            )
            .await,
        ),
        "get_delegation_routing" => map_cmd(
            super::get_delegation_routing(state, req_arg(&args, "agentId")?).await,
        ),
        "set_delegation_backend" => map_cmd(
            super::set_delegation_backend(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "backend")?,
            )
            .await,
        ),
        "get_session_metrics" => map_cmd(
            session_metrics::get_session_metrics(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
            )
            .await,
        ),
        "get_agent_models_bundle" => map_cmd(
            agent_models::get_agent_models_bundle(state, req_arg(&args, "agentIds")?).await,
        ),
        "get_agent_fallback_chain" => map_cmd(
            agent_models::get_agent_fallback_chain(state, req_arg(&args, "agentId")?).await,
        ),
        "set_agent_fallback_chain" => map_cmd(
            agent_models::set_agent_fallback_chain(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "chain")?,
            )
            .await,
        ),
        "get_agent_delegation_defaults" => map_cmd(
            agent_models::get_agent_delegation_defaults(state, req_arg(&args, "agentId")?).await,
        ),
        "set_agent_delegation_defaults" => map_cmd(
            agent_models::set_agent_delegation_defaults(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "defaults")?,
            )
            .await,
        ),
        "get_agent_tool_routes" => map_cmd(
            agent_models::get_agent_tool_routes(state, req_arg(&args, "agentId")?).await,
        ),
        "set_agent_tool_routes" => map_cmd(
            agent_models::set_agent_tool_routes(
                state,
                req_arg(&args, "agentId")?,
                opt_arg(&args, "computerUse")?,
            )
            .await,
        ),
        "get_session_model_events" => map_cmd(
            agent_models::get_session_model_events(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "sessionId")?,
            )
            .await,
        ),
        "get_title_capabilities" => {
            map_cmd(session_titles::get_title_capabilities(state, req_arg(&args, "agentId")?).await)
        }
        "generate_session_title" => map_cmd(
            session_titles::generate_session_title(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "request")?,
            )
            .await,
        ),

        // --- Runs, streaming & approvals ---
        "start_run" => map_cmd(
            super::start_run(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "body")?,
                opt_arg(&args, "idempotencyKey")?,
            )
            .await,
        ),
        "get_run" => map_cmd(
            super::get_run(state, req_arg(&args, "agentId")?, req_arg(&args, "runId")?).await,
        ),
        "approve_run" => map_cmd(
            super::approve_run(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "runId")?,
                req_arg(&args, "body")?,
            )
            .await,
        ),
        "steer_run" => map_cmd(
            super::steer_run(
                state,
                ctx.attachment_state(),
                req_arg(&args, "agentId")?,
                req_arg(&args, "runId")?,
                req_arg(&args, "body")?,
            )
            .await,
        ),
        "stop_run" => map_cmd(
            super::stop_run(state, req_arg(&args, "agentId")?, req_arg(&args, "runId")?).await,
        ),
        "subscribe_run_events" => map_cmd(
            super::subscribe_run_events(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "runId")?,
                opt_arg(&args, "lastEventId")?,
            )
            .await,
        ),
        "missed_run_events" => map_cmd(
            crate::missed_events::missed_run_events(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "runId")?,
                opt_arg(&args, "lastEventId")?,
            )
            .await,
        ),
        "list_announced_turns" => ok_json(crate::missed_events::list_announced_turns(state)),
        "unsubscribe_run_events" => map_cmd(super::unsubscribe_run_events(
            state,
            req_arg(&args, "agentId")?,
            req_arg(&args, "runId")?,
        )),
        "list_pending_approvals" => map_cmd(
            super::list_pending_approvals(state, opt_arg(&args, "agentIds")?).await,
        ),
        "respond_pending_approval" => map_cmd(
            super::respond_pending_approval(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "body")?,
            )
            .await,
        ),
        "take_pending_deep_link" => ok_json(Value::Null),

        // --- Live voice ---
        "voice_live" => map_cmd(
            voice::voice_live(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "action")?,
                opt_arg(&args, "body")?,
            )
            .await,
        ),
        // Browsers manage microphone permissions through their own site settings; nothing to
        // reset on the host, so Retry proceeds straight to asking the browser again.
        "reset_microphone_permission" => ok_json(Value::Null),

        // --- Crons / jobs ---
        "list_all_jobs" => map_cmd(super::list_all_jobs(state).await),
        "list_agent_jobs" => {
            map_cmd(super::list_agent_jobs(state, req_arg(&args, "agentId")?).await)
        }
        "list_job_runs" => map_cmd(
            super::list_job_runs(state, req_arg(&args, "agentId")?, req_arg(&args, "jobId")?).await,
        ),
        "create_job" => map_cmd(
            super::create_job(state, req_arg(&args, "agentId")?, req_arg(&args, "body")?).await,
        ),
        "patch_job" => map_cmd(
            super::patch_job(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "jobId")?,
                req_arg(&args, "body")?,
            )
            .await,
        ),
        "delete_job" => map_cmd(
            super::delete_job(state, req_arg(&args, "agentId")?, req_arg(&args, "jobId")?).await,
        ),
        "pause_job" => map_cmd(
            super::pause_job(state, req_arg(&args, "agentId")?, req_arg(&args, "jobId")?).await,
        ),
        "resume_job" => map_cmd(
            super::resume_job(state, req_arg(&args, "agentId")?, req_arg(&args, "jobId")?).await,
        ),
        "run_job_now" => map_cmd(
            super::run_job_now(state, req_arg(&args, "agentId")?, req_arg(&args, "jobId")?).await,
        ),

        // --- Account pool & provider auth ---
        "get_account_pool" => {
            map_cmd(account_pool::get_account_pool(state, opt_arg(&args, "agentId")?).await)
        }
        "get_account_usage" => {
            map_cmd(crate::account_usage::get_account_usage(state, req_arg(&args, "agentId")?).await)
        }
        "check_usage_source" => {
            map_cmd(crate::account_usage::check_usage_source(req_arg(&args, "url")?).await)
        }
        "get_host_gpus" => {
            map_cmd(crate::gpu::get_host_gpus(state, req_arg(&args, "hostId")?).await)
        }
        "get_hermes_update" => {
            map_cmd(crate::hermes_update::get_hermes_update(state, req_arg(&args, "hostId")?).await)
        }
        "set_account_pool_priority" => map_cmd(
            account_pool::set_account_pool_priority(
                state,
                opt_arg(&args, "agentId")?,
                req_arg(&args, "provider")?,
                req_arg(&args, "credentialId")?,
            )
            .await,
        ),
        "reset_account_pool_cooldowns" => map_cmd(
            account_pool::reset_account_pool_cooldowns(
                state,
                opt_arg(&args, "agentId")?,
                req_arg(&args, "provider")?,
            )
            .await,
        ),
        "rename_account_pool_credential" => map_cmd(
            account_pool::rename_account_pool_credential(
                state,
                opt_arg(&args, "agentId")?,
                req_arg(&args, "provider")?,
                req_arg(&args, "credentialId")?,
                req_arg(&args, "label")?,
            )
            .await,
        ),
        "reorder_account_pool_credentials" => map_cmd(
            account_pool::reorder_account_pool_credentials(
                state,
                opt_arg(&args, "agentId")?,
                req_arg(&args, "provider")?,
                req_arg(&args, "order")?,
            )
            .await,
        ),
        "get_provider_auth" => {
            map_cmd(provider_auth::get_provider_auth(state, req_arg(&args, "agentId")?).await)
        }
        "custom_endpoints" => map_cmd(crate::custom_endpoints::custom_endpoints(
            state, req_arg(&args, "agentId")?, req_arg(&args, "request")?
        ).await),
        "local_model_runtime" => {
            if args.get("request").and_then(|r| r.get("action")).and_then(Value::as_str) == Some("list") {
                Ok(serde_json::json!({"available": false, "entries": []}))
            } else {
                Err((StatusCode::FORBIDDEN, "Local model commands are available only in the desktop app.".into()))
            }
        },
        "refresh_model_options" => {
            map_cmd(provider_auth::refresh_model_options(state, req_arg(&args, "agentId")?).await)
        }
        "start_provider_login" => map_cmd(
            provider_auth::start_provider_login(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "providerId")?,
            )
            .await,
        ),
        "poll_provider_login" => map_cmd(
            provider_auth::poll_provider_login(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "providerId")?,
                req_arg(&args, "sessionId")?,
            )
            .await,
        ),
        "cancel_provider_login" => map_cmd(
            provider_auth::cancel_provider_login(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "providerId")?,
                req_arg(&args, "sessionId")?,
            )
            .await,
        ),
        "set_provider_api_key" => map_cmd(
            provider_auth::set_provider_api_key(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "providerId")?,
                req_arg(&args, "apiKey")?,
            )
            .await,
        ),

        // --- Workspace settings & folders ---
        "settings_get_workspace" => map_settings(workspace_settings::settings_get_workspace(state)),
        "settings_create_host" => {
            let input: workspace_settings::HostInput = req_arg(&args, "input")?;
            computer_only(workspace_settings::keeps_computer_only_host_settings(None, &input))?;
            map_settings(workspace_settings::settings_create_host(state, input, opt_arg(&args, "token")?))
        }
        "settings_update_host" => {
            let host_id: String = req_arg(&args, "hostId")?;
            let input: workspace_settings::HostInput = req_arg(&args, "input")?;
            map_settings(workspace_settings::update_host_checked(&state, &host_id, &input, |stored| {
                computer_only(workspace_settings::keeps_computer_only_host_settings(stored, &input))
            })?)
        }
        "settings_remove_host" => map_settings(workspace_settings::settings_remove_host(
            state,
            req_arg(&args, "hostId")?,
            opt_arg(&args, "agents")?,
            opt_arg(&args, "reassignTo")?,
        )),
        "settings_set_host_token" => map_settings(workspace_settings::settings_set_host_token(
            state,
            req_arg(&args, "hostId")?,
            req_arg(&args, "token")?,
            opt_arg(&args, "baseUrl")?,
        )),
        "settings_clear_host_token" => {
            map_settings(workspace_settings::settings_clear_host_token(
                state,
                req_arg(&args, "hostId")?,
            ))
        }
        "settings_test_host_connection" => map_settings(
            workspace_settings::settings_test_host_connection(
                state,
                req_arg(&args, "baseUrl")?,
                opt_arg(&args, "token")?,
                opt_arg(&args, "hostId")?,
                opt_arg(&args, "sessionConnection")?,
                // Browsers cannot pass arbitrary local filesystem paths; use saved host or default.
                None,
            )
            .await,
        ),
        "settings_list_host_profiles" => map_settings(
            workspace_settings::settings_list_host_profiles(state, req_arg(&args, "hostId")?)
                .await,
        ),
        "get_connection_readiness" => map_cmd(
            crate::diagnostics::get_connection_readiness(
                state,
                opt_arg(&args, "hostId")?,
                opt_arg(&args, "agentId")?,
            )
            .await,
        ),
        "settings_create_agent" => map_settings(workspace_settings::settings_create_agent(
            state,
            req_arg(&args, "input")?,
        )),
        "settings_update_agent" => map_settings(workspace_settings::settings_update_agent(
            state,
            req_arg(&args, "agentId")?,
            req_arg(&args, "input")?,
        )),
        "settings_remove_agent" => map_settings(workspace_settings::settings_remove_agent(
            state,
            req_arg(&args, "agentId")?,
        )),
        "settings_create_project" => map_settings(workspace_settings::settings_create_project(
            state,
            req_arg(&args, "input")?,
        )),
        "settings_update_project" => map_settings(workspace_settings::settings_update_project(
            state,
            req_arg(&args, "projectId")?,
            req_arg(&args, "input")?,
        )),
        "settings_remove_project" => map_settings(workspace_settings::settings_remove_project(
            state,
            req_arg(&args, "projectId")?,
            opt_arg(&args, "reassignTo")?,
        )),
        "settings_hide_projects" => map_settings(workspace_settings::settings_hide_projects(
            state,
            req_arg(&args, "folders")?,
        )),
        "settings_restore_project" => map_settings(workspace_settings::settings_restore_project(
            state,
            req_arg(&args, "path")?,
            opt_arg(&args, "hostId")?,
        )),
        "sandboxes_list" => map_settings(sandboxes::sandboxes_list(state)),
        "sandboxes_create" => {
            map_settings(sandboxes::sandboxes_create(state, req_arg(&args, "input")?))
        }
        "sandboxes_update" => map_settings(sandboxes::sandboxes_update(
            state,
            req_arg(&args, "sandboxId")?,
            req_arg(&args, "input")?,
        )),
        "sandboxes_rename" => map_settings(sandboxes::sandboxes_rename(
            state,
            req_arg(&args, "sandboxId")?,
            req_arg(&args, "name")?,
        )),
        "sandboxes_remove" => {
            map_settings(sandboxes::sandboxes_remove(state, req_arg(&args, "sandboxId")?))
        }
        "sandboxes_test_connection" => map_settings(
            sandboxes::sandboxes_test_connection(
                req_arg(&args, "url")?,
                opt_arg(&args, "embedderOrigin")?,
            )
            .await,
        ),
        "inspect_folder" => map_cmd(
            folders::inspect_folder(
                state,
                req_arg(&args, "hostId")?,
                req_arg(&args, "path")?,
            )
            .await,
        ),
        "list_host_folders" => map_cmd(
            folders::list_host_folders(
                state,
                req_arg(&args, "hostId")?,
                opt_arg(&args, "path")?,
                opt_arg(&args, "showHidden")?,
            )
            .await,
        ),
        "get_folder_start_dir" => map_cmd(folders::get_folder_start_dir(
            state,
            opt_arg(&args, "hostId")?,
        )),
        "remember_folder_start_dir" => map_cmd(folders::remember_folder_start_dir(
            state,
            opt_arg(&args, "hostId")?,
            req_arg(&args, "folder")?,
        )),

        // --- Attachments, send_turn & inline media ---
        "attachments_stage_text" => map_cmd(
            attachment_commands::attachments_stage_text(
                ctx.attachment_state(),
                req_arg(&args, "name")?,
                req_arg(&args, "text")?,
                req_arg(&args, "source")?,
            )
            .await,
        ),
        "attachments_preview" => map_cmd(
            attachment_commands::attachments_preview(
                ctx.attachment_state(),
                req_arg(&args, "id")?,
            )
            .await,
        ),
        "attachments_lookup" => map_cmd(
            attachment_commands::attachments_lookup(
                ctx.attachment_state(),
                req_arg(&args, "ids")?,
            )
            .await,
        ),
        "attachments_discard" => map_cmd(
            attachment_commands::attachments_discard(
                state,
                ctx.attachment_state(),
                req_arg(&args, "id")?,
            )
            .await,
        ),
        "attachments_prune" => map_cmd(
            attachment_commands::attachments_prune(
                ctx.attachment_state(),
                req_arg(&args, "keep")?,
            )
            .await,
        ),
        "attachments_upload" => map_cmd(
            attachment_commands::attachments_upload(
                state,
                ctx.attachment_state(),
                req_arg(&args, "agentId")?,
                req_arg(&args, "id")?,
            )
            .await,
        ),
        "attachments_cancel_upload" => {
            attachment_commands::attachments_cancel_upload(
                ctx.attachment_state(),
                req_arg(&args, "id")?,
            );
            ok_json(Value::Null)
        }
        "attachments_capabilities" => map_cmd(
            attachment_commands::attachments_capabilities(state, req_arg(&args, "agentId")?).await,
        ),
        "attachments_model_vision" => map_cmd(
            attachment_commands::attachments_model_vision(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "provider")?,
                req_arg(&args, "model")?,
            )
            .await,
        ),
        "search_project_files" => map_cmd(
            attachment_commands::search_project_files(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "root")?,
                req_arg(&args, "query")?,
                opt_arg(&args, "limit")?,
                opt_arg(&args, "showHidden")?,
            )
            .await,
        ),
        "check_workspace_files" => map_cmd(
            attachment_commands::check_workspace_files(
                state,
                req_arg(&args, "agentId")?,
                opt_arg(&args, "root")?,
                req_arg(&args, "paths")?,
            )
            .await,
        ),
        "send_turn" => map_cmd(
            attachment_commands::send_turn(
                state,
                ctx.attachment_state(),
                req_arg(&args, "agentId")?,
                req_arg(&args, "request")?,
            )
            .await,
        ),
        "sent_image_thumbnails" => map_cmd(
            attachment_commands::sent_image_thumbnails(
                state,
                ctx.attachment_state(),
                req_arg(&args, "agentId")?,
                req_arg(&args, "paths")?,
            )
            .await,
        ),
        "sent_image_preview" => map_cmd(
            attachment_commands::sent_image_preview(
                ctx.attachment_state(),
                req_arg(&args, "hash")?,
            )
            .await,
        ),
        "resolve_inline_media" => map_cmd(
            super::resolve_playback(
                &state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "path")?,
                opt_arg(&args, "mode")?,
                true,
            )
            .await,
        ),
        "preview_workspace_file" => map_cmd(
            super::preview_workspace_file(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "path")?,
                opt_arg(&args, "base")?,
            )
            .await,
        ),
        "download_workspace_file" => {
            let cfg = state.snapshot_config().map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
            let agent_id: String = req_arg(&args, "agentId")?;
            let path: String = req_arg(&args, "path")?;
            let base: Option<String> = opt_arg(&args, "base")?;
            map_cmd(
                crate::workspace_files::download_file(&state, true, &cfg, &agent_id, &path, base.as_deref())
                    .await,
            )
        }
        "list_workspace_dir" => map_cmd(
            super::list_workspace_dir(state, req_arg(&args, "agentId")?, req_arg(&args, "path")?)
                .await,
        ),
        "workspace_git_status" => map_cmd(
            super::workspace_git_status(state, req_arg(&args, "agentId")?, req_arg(&args, "path")?)
                .await,
        ),
        "get_session_changes" => map_cmd(
            super::get_session_changes(state, req_arg(&args, "agentId")?, opt_arg(&args, "cwd")?)
                .await,
        ),
        "get_session_change_diff" => map_cmd(
            super::get_session_change_diff(
                state,
                req_arg(&args, "agentId")?,
                req_arg(&args, "root")?,
                req_arg(&args, "path")?,
                opt_arg(&args, "oldPath")?,
                opt_arg(&args, "untracked")?,
            )
            .await,
        ),
        "get_project_note" => {
            map_cmd(super::get_project_note(state, req_arg(&args, "projectId")?))
        }
        "save_project_note" => map_cmd(super::save_project_note(
            state,
            req_arg(&args, "projectId")?,
            req_arg(&args, "text")?,
        )),

        // --- Deploy & update checks ---
        // `needsPairing` lets the page say so before it prepares a restart or an update.
        "get_deploy_status" => map_cmd(super::get_deploy_status(state).await).map(|mut status| {
            status["needsPairing"] = json!(!paired);
            status
        }),
        // These restart a gateway or update Iris / a gateway's bridge plugin, so they take a paired
        // device even on a server that lets everyone in.
        "restart_local_gateway"
        | "install_local_bridge_plugin"
        | "interrupt_gateway_restart"
        | "apply_app_update"
        | "start_host_bridge_update"
        | "interrupt_host_bridge_update"
        | "cancel_host_bridge_update"
            if !paired =>
        {
            Err((
                StatusCode::FORBIDDEN,
                "Only a paired browser can update Iris or restart the gateway. Start iris-web without \
                 --no-pairing and pair this browser, or do it on the server."
                    .to_string(),
            ))
        }
        "inspect_host_bridge_update" => map_cmd(
            crate::bridge_update::inspect_host_bridge_update(state, req_arg(&args, "hostId")?)
                .await,
        ),
        "get_host_bridge_update_status" => map_cmd(
            crate::bridge_update::get_host_bridge_update_status(state, req_arg(&args, "hostId")?)
                .await,
        ),
        "get_bridge_update_batch" => map_cmd(crate::bridge_update::get_bridge_update_batch(state)),
        "dismiss_bridge_update_batch" => {
            map_cmd(crate::bridge_update::dismiss_bridge_update_batch(state))
        }
        "start_host_bridge_update" => {
            let host_id: String = req_arg(&args, "hostId")?;
            let channel: Option<String> = opt_arg(&args, "channel")?;
            let interrupt: Option<bool> = opt_arg(&args, "interrupt")?;
            let cfg = state
                .snapshot_config()
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
            let resolved = saved_update_channel(&cfg.ui.update_channel, channel.as_deref())?;
            map_cmd(
                crate::bridge_update::start_host_bridge_update(
                    state,
                    host_id,
                    Some(resolved.as_str().to_string()),
                    interrupt,
                )
                .await,
            )
        }
        "interrupt_host_bridge_update" => map_cmd(
            crate::bridge_update::interrupt_host_bridge_update(state, req_arg(&args, "hostId")?)
                .await,
        ),
        "cancel_host_bridge_update" => map_cmd(
            crate::bridge_update::cancel_host_bridge_update(state, req_arg(&args, "hostId")?)
                .await,
        ),
        "restart_local_gateway" => map_cmd(
            super::restart_local_gateway(state, opt_arg(&args, "hostId")?).await,
        ),
        "install_local_bridge_plugin" => map_cmd(
            super::install_local_bridge_plugin(state, opt_arg(&args, "hostId")?).await,
        ),
        "interrupt_gateway_restart" => map_cmd(super::interrupt_gateway_restart(state)),
        "dismiss_deploy_error" => map_cmd(super::dismiss_deploy_error(state)),
        "check_app_updates" => {
            map_cmd(super::check_app_updates(state, opt_arg(&args, "channel")?).await)
        }
        // The desktop app updates itself from its own window. The rebuild below is the one of
        // `iris-web` and ends the process it runs in.
        #[cfg(feature = "desktop")]
        "apply_app_update" => Err((
            StatusCode::NOT_IMPLEMENTED,
            "Update Iris from the desktop app on your computer.".to_string(),
        )),
        #[cfg(not(feature = "desktop"))]
        "apply_app_update" => {
            let cfg = state.snapshot_config().map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;
            let active = state.active_stream_count();
            let channel: Option<String> = opt_arg(&args, "channel")?;
            let gateway_host_ids: Vec<String> =
                opt_arg::<Vec<String>>(&args, "gatewayHostIds")?.unwrap_or_default();
            let resolved = saved_update_channel(&cfg.ui.update_channel, channel.as_deref())?;
            let resume_ctx = restart_resume::RestartResumeContext::from_app_state(&state);
            map_cmd(
                crate::updater::apply_web_update(
                    resolved,
                    &state.deploy,
                    &cfg,
                    &state.gateway,
                    &state.links,
                    active,
                    &resume_ctx,
                    &gateway_host_ids,
                    &state.bridge_update_batch,
                )
                .await,
            )
        }
        "set_active_session_hint" => map_cmd(restart_resume::set_active_session_hint(
            state,
            opt_arg(&args, "agentId")?,
            opt_arg(&args, "sessionId")?,
        )),
        "get_restart_resume_state" => map_cmd(restart_resume::get_restart_resume_state(state)),
        "run_restart_resume" => map_cmd(restart_resume::run_restart_resume(state).await),
        "get_diagnostics_summary" => map_cmd(crate::get_diagnostics_summary(state)),

        // Legacy host-secret commands are not exposed over HTTP; clients use
        // `settings_set_host_token` and `settings_clear_host_token` instead.
        "set_host_secret" | "delete_host_secret" => Err((
            StatusCode::NOT_IMPLEMENTED,
            format!(
                "'{name}' is not available over HTTP. Use settings_set_host_token or settings_clear_host_token instead."
            ),
        )),

        // Desktop-only commands return a clear message when invoked from a browser. The
        // clipboard, native dialogs, local PTY shells, open windows, and the screen belong
        // to the computer Iris runs on, so a browser gets none of them.
        "open_config_folder"
        | "create_html_preview_url"
        | "open_local_media"
        | "open_workspace_folder"
        | "open_page_in_browser"
        | "open_external_url"
        | "open_web_link"
        | "reveal_download"
        | "save_text_file"
        | "sandboxes_open_window"
        | "sandboxes_open_external"
        | "browser_leftovers"
        | "browser_leftovers_delete"
        | "terminal_spawn"
        | "terminal_write"
        | "terminal_resize"
        | "terminal_kill"
        | "attachments_stage_paths"
        | "attachments_read_clipboard"
        | "attachments_capture_targets"
        | "attachments_capture"
        | "reload_or_restart_app"
        | "show_main_window"
        | "toast_access"
        | "show_toast"
        | "withdraw_toasts" => Err((
            StatusCode::NOT_IMPLEMENTED,
            format!("'{name}' is only available in the native Iris desktop app."),
        )),

        _ => Err((StatusCode::NOT_FOUND, format!("unknown command '{name}'"))),
    }
}

/// Resolve the default static frontend directory next to the binary or repo root.
pub fn resolve_dist_dir(explicit: Option<PathBuf>) -> Option<PathBuf> {
    if let Some(path) = explicit {
        if path.is_dir() {
            return Some(path);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let beside = dir.join("dist");
            if beside.is_dir() {
                return Some(beside);
            }
        }
    }
    let cwd_dist = Path::new("dist");
    if cwd_dist.is_dir() {
        return Some(cwd_dist.to_path_buf());
    }
    if let Some(repo) = crate::deploy::resolve_repo_dir(
        crate::deploy::BuildStamps::compiled().repo_dir.as_deref(),
        std::env::current_exe().ok().as_deref(),
    ) {
        let repo_dist = repo.join("dist");
        if repo_dist.is_dir() {
            return Some(repo_dist);
        }
    }
    if let Some(repo) = option_env!("IRIS_REPO_DIR") {
        let repo_dist = Path::new(repo).join("dist");
        if repo_dist.is_dir() {
            return Some(repo_dist);
        }
    }
    None
}

#[cfg(all(test, not(feature = "desktop")))]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    use tokio::sync::broadcast;

    #[tokio::test]
    async fn health_and_bootstrap_work_over_http() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let router = build_router(WebContext::from_headless(app_state, att_state), None, None, Vec::new());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let client = reqwest::Client::new();
        let base = format!("http://{addr}");

        let health = client.get(format!("{base}/api/health")).send().await.unwrap();
        assert_eq!(health.status(), reqwest::StatusCode::OK);

        let boot = client
            .post(format!("{base}/api/cmd/get_app_bootstrap"))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(boot.status(), reqwest::StatusCode::OK);
        let boot_json: Value = boot.json().await.unwrap();
        assert!(boot_json.get("appVersion").is_some());

        let local_models = format!("{base}/api/cmd/local_model_runtime");
        let listing = client.post(&local_models)
            .json(&json!({"agentId":"local-root","request":{"action":"list"}}))
            .send().await.unwrap();
        assert_eq!(listing.status(), reqwest::StatusCode::OK);
        assert_eq!(listing.json::<Value>().await.unwrap(), json!({"available":false,"entries":[]}));
        for action in ["save", "plan", "apply"] {
            let response = client.post(&local_models)
                .json(&json!({"agentId":"local-root","request":{"action":action}}))
                .send().await.unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::FORBIDDEN);
        }
        assert!(!cfg_path.with_file_name("local-models.json").exists());

        let missing = client
            .post(format!("{base}/api/cmd/not_a_real_command"))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(missing.status(), reqwest::StatusCode::NOT_FOUND);

        // Browser clients cannot stage server filesystem paths; they upload via /api/attachments/upload.
        let sample_file = dir.path().join("notes.txt");
        std::fs::write(&sample_file, "hello").unwrap();
        let stage_refused = client
            .post(format!("{base}/api/cmd/attachments_stage_paths"))
            .json(&json!({ "paths": [sample_file.display().to_string()], "source": "drop" }))
            .send()
            .await
            .unwrap();
        assert_eq!(stage_refused.status(), reqwest::StatusCode::NOT_IMPLEMENTED);
        assert!(
            stage_refused.json::<Value>().await.unwrap()["error"]
                .as_str()
                .unwrap_or_default()
                .contains("attachments_stage_paths")
        );
        assert!(
            std::fs::read_dir(cfg_path.with_file_name("attachments"))
                .map_or(0, |entries| entries.count())
                == 0
        );

        // Legacy host-secret commands are not exposed over HTTP; clients use settings_*_host_token.
        let set_secret = client
            .post(format!("{base}/api/cmd/set_host_secret"))
            .json(&json!({ "hostId": "host-local", "secretValue": "demo-token-value" }))
            .send()
            .await
            .unwrap();
        assert_eq!(set_secret.status(), reqwest::StatusCode::NOT_IMPLEMENTED);
        let set_err = set_secret.json::<Value>().await.unwrap()["error"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        assert!(set_err.contains("settings_set_host_token"), "{set_err}");
        assert!(!cfg_path.with_file_name("secrets.json").exists());

        let del_secret = client
            .post(format!("{base}/api/cmd/delete_host_secret"))
            .json(&json!({ "hostId": "host-local" }))
            .send()
            .await
            .unwrap();
        assert_eq!(del_secret.status(), reqwest::StatusCode::NOT_IMPLEMENTED);
        let del_err = del_secret.json::<Value>().await.unwrap()["error"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        assert!(del_err.contains("settings_clear_host_token"), "{del_err}");

        // A browser can ask for the sessions of one host, as the desktop window does.
        let one_host = client
            .post(format!("{base}/api/cmd/list_all_sessions"))
            .json(&json!({ "query": { "limit": 100 }, "hostId": "host-gone" }))
            .send()
            .await
            .unwrap();
        assert!(one_host.text().await.unwrap().contains("unknown host id 'host-gone'"));

        // Web and mobile access is switched from the desktop window only: a browser can
        // neither read nor change it, and asking leaves the config file as it was.
        let config_before = std::fs::read_to_string(&cfg_path).unwrap();
        for command in crate::web_access::DESKTOP_COMMANDS {
            let refused = client
                .post(format!("{base}/api/cmd/{command}"))
                .json(&json!({ "enabled": true, "port": 9100 }))
                .send()
                .await
                .unwrap();
            assert_eq!(refused.status(), reqwest::StatusCode::NOT_FOUND, "{command}");
        }
        assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), config_before);

        // Restart-resume IPC commands are exposed over HTTP too.
        let hint_resp = client
            .post(format!("{base}/api/cmd/set_active_session_hint"))
            .json(&json!({ "agentId": "agent-alpha", "sessionId": "sess-1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(hint_resp.status(), reqwest::StatusCode::OK);

        let state_resp = client
            .post(format!("{base}/api/cmd/get_restart_resume_state"))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(state_resp.status(), reqwest::StatusCode::OK);
        assert_eq!(state_resp.json::<Value>().await.unwrap(), Value::Null);

        let run_resp = client
            .post(format!("{base}/api/cmd/run_restart_resume"))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(run_resp.status(), reqwest::StatusCode::OK);

        // Live voice commands are routed over HTTP: reset_microphone_permission is a browser
        // no-op and voice_live reaches the shared voice handler with camelCase arguments.
        let mic_reset = client
            .post(format!("{base}/api/cmd/reset_microphone_permission"))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(mic_reset.status(), reqwest::StatusCode::OK);
        assert_eq!(mic_reset.json::<Value>().await.unwrap(), Value::Null);

        let voice_missing_arg = client
            .post(format!("{base}/api/cmd/voice_live"))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(voice_missing_arg.status(), reqwest::StatusCode::BAD_REQUEST);
        assert!(
            voice_missing_arg.json::<Value>().await.unwrap()["error"]
                .as_str()
                .unwrap()
                .contains("agentId")
        );

        let voice_unknown_action = client
            .post(format!("{base}/api/cmd/voice_live"))
            .json(&json!({ "agentId": "agent-alpha", "action": "bogus" }))
            .send()
            .await
            .unwrap();
        assert_eq!(voice_unknown_action.status(), reqwest::StatusCode::BAD_REQUEST);
        assert_eq!(
            voice_unknown_action.json::<Value>().await.unwrap()["error"],
            "Unknown voice request."
        );

        let voice_status = client
            .post(format!("{base}/api/cmd/voice_live"))
            .json(&json!({ "agentId": "agent-alpha", "action": "status", "body": null }))
            .send()
            .await
            .unwrap();
        assert_eq!(voice_status.status(), reqwest::StatusCode::BAD_REQUEST);
        assert!(
            voice_status.json::<Value>().await.unwrap()["error"]
                .as_str()
                .unwrap()
                .contains("session connection")
        );

        let voice_configure_refused = client
            .post(format!("{base}/api/cmd/voice_live"))
            .json(&json!({
                "agentId": "agent-alpha",
                "action": "configure",
                "body": { "key": "model.default", "value": "demo" }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(voice_configure_refused.status(), reqwest::StatusCode::BAD_REQUEST);
        assert_eq!(
            voice_configure_refused.json::<Value>().await.unwrap()["error"],
            "Iris cannot store this voice setting."
        );

        server.abort();
    }

    /// Over HTTP, without pairing: no edit of a host sets or changes the command that
    /// **Restart Gateway** runs in a shell, or the Hermes folder; every other edit still works.
    #[tokio::test]
    async fn a_host_saved_over_http_keeps_its_restart_command_and_hermes_folder() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        std::fs::write(
            &cfg_path,
            r#"{"version":1,"hosts":[
                {"id":"host-plain","name":"Plain","baseUrl":"http://127.0.0.1:18642","secretRef":"iris:host:host-plain"},
                {"id":"host-set","name":"Set","baseUrl":"http://127.0.0.1:18643","secretRef":"iris:host:host-set",
                 "gatewayRestartCommand":"echo restart","hermesHome":"/workspace/hermes"}
            ],"agents":[],"projects":[]}"#,
        )
        .unwrap();
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let router = build_router(WebContext::from_headless(app_state, att_state), None, None, Vec::new());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let post = |command: &str, body: Value| {
            client.post(format!("http://{addr}/api/cmd/{command}")).json(&body).send()
        };

        let before = std::fs::read_to_string(&cfg_path).unwrap();
        let plain = json!({ "name": "Plain", "baseUrl": "http://127.0.0.1:18642" });
        let set = json!({
            "name": "Set", "baseUrl": "http://127.0.0.1:18643",
            "gatewayRestartCommand": "echo restart", "hermesHome": "/workspace/hermes"
        });
        let new = json!({ "name": "New", "baseUrl": "http://127.0.0.1:18644" });
        let with = |input: &Value, key: &str, value: Value| {
            let mut input = input.clone();
            input[key] = value;
            input
        };
        for (key, value) in [("gatewayRestartCommand", "echo changed"), ("hermesHome", "/workspace/other")] {
            for (command, body) in [
                ("settings_create_host", json!({ "input": with(&new, key, json!(value)) })),
                ("settings_update_host", json!({ "hostId": "host-plain", "input": with(&plain, key, json!(value)) })),
                ("settings_update_host", json!({ "hostId": "host-set", "input": with(&set, key, json!(value)) })),
                ("settings_update_host", json!({ "hostId": "host-set", "input": with(&set, key, Value::Null) })),
            ] {
                let refused = post(command, body.clone()).await.unwrap();
                assert_eq!(refused.status(), reqwest::StatusCode::FORBIDDEN, "{command} {body}");
            }
        }
        assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), before);

        // What the Settings page sends for any other change goes through.
        for (command, body) in [
            ("settings_create_host", json!({ "input": new })),
            ("settings_update_host", json!({ "hostId": "host-plain", "input": with(&plain, "name", json!("Renamed")) })),
            ("settings_update_host", json!({ "hostId": "host-set", "input": with(&set, "gatewayRestartTimeoutSecs", json!(600)) })),
        ] {
            let saved = post(command, body.clone()).await.unwrap();
            assert_eq!(saved.status(), reqwest::StatusCode::OK, "{command} {body}");
        }
        let hosts = serde_json::from_str::<Value>(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap()["hosts"].clone();
        assert_eq!(hosts[0]["name"], "Renamed");
        assert_eq!(hosts[1]["gatewayRestartTimeoutSecs"], 600);
        assert_eq!(hosts[1]["gatewayRestartCommand"], "echo restart");
        assert_eq!(hosts[1]["hermesHome"], "/workspace/hermes");
        assert_eq!(hosts[2]["name"], "New");

        server.abort();
    }

    #[tokio::test]
    async fn saving_some_preferences_keeps_the_rest_and_tells_every_client() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        std::fs::write(
            &cfg_path,
            r#"{"version":1,"hosts":[],"agents":[],"projects":[],"ui":{"groupBy":"project","orderBy":"updated","orderDirection":"desc","density":"compact","sidebarWidth":412,"rightRailOpen":true,"chatTextSize":130}}"#,
        )
        .unwrap();
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let mut events = app_state.web_events.subscribe();
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let router = build_router(WebContext::from_headless(app_state, att_state), None, None, Vec::new());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let save = |body: Value| {
            client
                .post(format!("http://{addr}/api/cmd/save_ui_preferences"))
                .json(&body)
                .send()
        };
        let on_disk = || -> Value {
            serde_json::from_str::<Value>(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap()["ui"].clone()
        };

        // A browser client saves a shared key and names itself.
        let saved = save(json!({ "ui": { "groupBy": "agent" }, "by": "client-1" })).await.unwrap();
        assert_eq!(saved.status(), reqwest::StatusCode::OK);
        let stored: Value = saved.json().await.unwrap();
        assert_eq!(stored["groupBy"], "agent");
        for ui in [&stored, &on_disk()] {
            assert_eq!(ui["groupBy"], "agent");
            assert_eq!(ui["density"], "compact");
            assert_eq!(ui["sidebarWidth"], 412);
            assert_eq!(ui["rightRailOpen"], true);
            assert_eq!(ui["chatTextSize"], 130);
        }
        let event = events.try_recv().expect("an event for the change");
        assert_eq!(event.event, crate::UI_CHANGED_EVENT);
        assert_eq!(event.payload["by"], "client-1");
        assert_eq!(event.payload["ui"], stored);

        // Saving what is already saved writes nothing and tells nobody.
        let before = std::fs::read_to_string(&cfg_path).unwrap();
        for body in [json!({ "ui": { "groupBy": "agent" } }), json!({ "ui": {} })] {
            assert_eq!(save(body).await.unwrap().status(), reqwest::StatusCode::OK);
        }
        assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), before);
        assert!(events.try_recv().is_err());

        // A patch that cannot be read is refused and changes nothing.
        let refused = save(json!({ "ui": { "sidebarWidth": "wide" } })).await.unwrap();
        assert_eq!(refused.status(), reqwest::StatusCode::BAD_REQUEST);
        assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), before);

        // New-session defaults reach every client too.
        let defaults = client
            .post(format!("http://{addr}/api/cmd/save_new_session_defaults"))
            .json(&json!({ "defaults": { "hostId": null, "agentId": null, "projectId": null, "autoName": false } }))
            .send()
            .await
            .unwrap();
        assert_eq!(defaults.status(), reqwest::StatusCode::OK);
        let event = events.try_recv().expect("an event for the defaults");
        assert_eq!(event.event, crate::UI_CHANGED_EVENT);
        assert_eq!(event.payload["by"], Value::Null);
        assert_eq!(event.payload["ui"]["newSessionDefaults"]["autoName"], false);
        assert_eq!(event.payload["ui"]["sidebarWidth"], 412);

        server.abort();
    }

    /// Reads `/api/events` until `done`, as `(name, data)`.
    async fn read_events(
        events: &mut (impl Stream<Item = reqwest::Result<axum::body::Bytes>> + Unpin),
        parser: &mut crate::gateway::SseParser,
        done: impl Fn(&str, &Value) -> bool,
    ) -> Vec<(String, Value)> {
        let mut seen: Vec<(String, Value)> = Vec::new();
        // For all of it: heartbeats arrive for ever.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            let chunk = tokio::time::timeout_at(deadline, events.next()).await;
            let chunk = chunk.unwrap_or_else(|_| {
                let last: String = seen.first().map(|e| format!("{e:?}")).unwrap_or_default().chars().take(400).collect();
                panic!("not there in time, {} events from {last}", seen.len())
            });
            let chunk = chunk.expect("the stream goes on").unwrap();
            for frame in parser.push(&String::from_utf8_lossy(&chunk)) {
                let (name, data) = (frame.event.unwrap_or_default(), frame.json.unwrap_or_default());
                let last = done(&name, &data);
                seen.push((name, data));
                if last {
                    return seen;
                }
            }
        }
    }

    /// The whole way of a client that is too slow: it is told so at the place of the gap, asks
    /// for the missed events of a run, and then has every one of them, in order.
    #[tokio::test]
    async fn a_client_that_falls_behind_is_told_and_can_read_what_it_missed() {
        // A gateway whose run sends 40 events, then 1500 large ones when told to, then waits.
        let (burst, _) = broadcast::channel::<()>(4);
        let go = burst.clone();
        let gateway = Router::new().route(
            "/v1/runs/run-1/events",
            get(move |headers: HeaderMap| {
                let mut go = go.subscribe();
                async move {
                    let after = headers.get("last-event-id").map(|v| v.to_str().unwrap().parse::<i64>().unwrap());
                    let event = |seq: i64| {
                        let data = json!({ "event": "message.delta", "delta": "A".repeat(8192), "seq": seq });
                        Ok::<_, Infallible>(Event::default().id(seq.to_string()).data(data.to_string()))
                    };
                    let first = after.map_or(0, |after| after + 1);
                    let at_once = if after.is_some() { 1540 } else { 40 };
                    // Asked for what follows the first event, it says it no longer has all of it.
                    let cut_off = (after == Some(0)).then(|| Ok(Event::default().event("replay.truncated").data("{}")));
                    let now = futures_util::stream::iter(cut_off.into_iter().chain((first..at_once).map(event)));
                    let later = futures_util::stream::once(async move {
                        let _ = go.recv().await;
                        futures_util::stream::iter((at_once..1540).map(event))
                    });
                    let rest = futures_util::StreamExt::flatten(later);
                    let waits = futures_util::stream::pending();
                    Sse::new(futures_util::StreamExt::chain(futures_util::StreamExt::chain(now, rest), waits))
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gateway_url = format!("http://{}", listener.local_addr().unwrap());
        let gateway = tokio::spawn(async move { axum::serve(listener, gateway).await });

        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        let config = json!({
            "version": 1,
            "hosts": [{ "id": "host-local", "name": "Local", "baseUrl": gateway_url, "secretRef": "env:CARGO_MANIFEST_DIR", "sessionConnection": "api" }],
            "agents": [{ "id": "agent-alpha", "hostId": "host-local", "name": "Alpha", "color": "#6366f1" }],
            "projects": []
        });
        std::fs::write(&cfg_path, config.to_string()).unwrap();
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let router = build_router(WebContext::from_headless(Arc::clone(&app_state), att_state), None, None, Vec::new());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await });
        let client = reqwest::Client::new();
        let call = |name: &str, body: Value| client.post(format!("{base}/api/cmd/{name}")).json(&body).send();
        let run = |after: Option<i64>| json!({ "agentId": "agent-alpha", "runId": "run-1", "lastEventId": after.map(|n| n.to_string()) });

        let unfollowed: Value = call("missed_run_events", run(None)).await.unwrap().json().await.unwrap();
        assert_eq!(unfollowed, json!({ "frames": [], "complete": true, "followed": false }));

        let mut events = client.get(format!("{base}/api/events")).send().await.unwrap().bytes_stream();
        assert_eq!(call("subscribe_run_events", run(None)).await.unwrap().status(), 200);
        let seq = |data: &Value| data["frame"]["json"]["seq"].as_i64();
        let mut parser = crate::gateway::SseParser::default();
        let mut seen = read_events(&mut events, &mut parser, |_, data| seq(data) == Some(39)).await;
        // The client stops reading while the run goes on.
        burst.send(()).unwrap();
        for _ in 0..500 {
            if app_state.gateway.run_position("agent-alpha", "run-1") == Some(1539) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(app_state.gateway.run_position("agent-alpha", "run-1"), Some(1539));
        seen.extend(read_events(&mut events, &mut parser, |_, data| seq(data) == Some(1539)).await);

        let gap = seen.iter().position(|(name, _)| name == EVENTS_MISSED_EVENT).expect("the client is told");
        let before: Vec<i64> = seen[..gap].iter().filter_map(|(_, data)| seq(data)).collect();
        let after: Vec<i64> = seen[gap..].iter().filter_map(|(_, data)| seq(data)).collect();
        let last = *before.last().unwrap();
        assert_eq!(before, (0..=last).collect::<Vec<_>>());
        assert!(after[0] > last + 1, "nothing was lost");

        let missed: Value = call("missed_run_events", run(Some(last))).await.unwrap().json().await.unwrap();
        assert_eq!((&missed["complete"], &missed["followed"]), (&json!(true), &json!(true)));
        let read: Vec<i64> = missed["frames"].as_array().unwrap().iter().filter_map(|f| f["json"]["seq"].as_i64()).collect();
        assert_eq!(read, (last + 1..1540).collect::<Vec<_>>());

        let cut_off: Value = call("missed_run_events", run(Some(0))).await.unwrap().json().await.unwrap();
        assert_eq!(cut_off, json!({ "frames": [], "complete": false, "followed": true }));

        // With nothing missed the gateway is not asked.
        let none: Value = call("missed_run_events", run(Some(1539))).await.unwrap().json().await.unwrap();
        assert_eq!(none, json!({ "frames": [], "complete": true, "followed": true }));
        let turns: Value = call("list_announced_turns", json!({})).await.unwrap().json().await.unwrap();
        assert_eq!(turns, json!([]));
        server.abort();
        gateway.abort();
    }

    #[test]
    fn event_replay_ring_enforces_count_and_byte_caps_and_fails_closed() {
        let (tx, _) = broadcast::channel(64);
        let replay = crate::WebEventReplay::with_limits(4, 128);
        let epoch = replay.epoch().to_string();

        // Zero-gap at seq 0 before any events.
        let sub0 = replay.subscribe(&tx, Some(&epoch), Some(0));
        assert!(sub0.caught_up);
        assert!(sub0.replay.is_empty());
        assert_eq!(sub0.seq, 0);

        // Emit 3 small events (all fit within 4 events and 128 bytes).
        for n in 1..=3 {
            replay.publish(&tx, "ev".into(), json!({ "n": n }), 0);
        }
        let sub_all = replay.subscribe(&tx, Some(&epoch), Some(0));
        assert!(sub_all.caught_up);
        assert_eq!(sub_all.seq, 3);
        assert_eq!(sub_all.replay.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![1, 2, 3]);

        // Emit 3 more events -> count cap (4) evicts seq 1 and 2; retained are [3, 4, 5, 6].
        for n in 4..=6 {
            replay.publish(&tx, "ev".into(), json!({ "n": n }), 0);
        }
        let sub_miss = replay.subscribe(&tx, Some(&epoch), Some(1));
        assert!(!sub_miss.caught_up);
        assert!(sub_miss.replay.is_empty());
        let sub_edge = replay.subscribe(&tx, Some(&epoch), Some(2));
        assert!(sub_edge.caught_up);
        assert_eq!(sub_edge.replay.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![3, 4, 5, 6]);

        // Byte cap (128 B): emitting two 80-byte events evicts earlier entries.
        let pad = "x".repeat(64);
        replay.publish(&tx, "big".into(), json!({ "p": pad }), 0); // seq 7 (~77 B)
        replay.publish(&tx, "big".into(), json!({ "p": pad }), 0); // seq 8 (~77 B) -> evicts through 7
        let sub_byte_evicted = replay.subscribe(&tx, Some(&epoch), Some(6));
        assert!(!sub_byte_evicted.caught_up);
        let sub_byte_kept = replay.subscribe(&tx, Some(&epoch), Some(7));
        assert!(sub_byte_kept.caught_up);
        assert_eq!(sub_byte_kept.replay.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![8]);

        // Single oversized event (> 128 B) clears ring and marks seq 9 evicted.
        let huge = "y".repeat(200);
        replay.publish(&tx, "huge".into(), json!({ "p": huge }), 0); // seq 9
        let sub_before_huge = replay.subscribe(&tx, Some(&epoch), Some(8));
        assert!(!sub_before_huge.caught_up);
        // A client already at seq 9 still catches up with zero gap.
        let sub_at_huge = replay.subscribe(&tx, Some(&epoch), Some(9));
        assert!(sub_at_huge.caught_up);
        assert!(sub_at_huge.replay.is_empty());

        // Future seq or wrong epoch always fails closed.
        assert!(!replay.subscribe(&tx, Some(&epoch), Some(10)).caught_up);
        assert!(!replay.subscribe(&tx, Some("other-epoch"), Some(9)).caught_up);
        assert!(!replay.subscribe(&tx, None, Some(9)).caught_up);
        assert!(!replay.subscribe(&tx, Some(&epoch), None).caught_up);
    }

    #[tokio::test]
    async fn events_endpoint_replays_small_gaps_and_fails_closed_on_epoch_overflow_or_bad_query() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let router = build_router(
            WebContext::from_headless(Arc::clone(&app_state), att_state),
            None,
            None,
            Vec::new(),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let epoch = app_state.web_event_replay.epoch().to_string();

        // 1. Fresh connection receives iris://sync with caughtUp=false and current (epoch, seq).
        let mut stream = client.get(format!("{base}/api/events")).send().await.unwrap().bytes_stream();
        let mut parser = crate::gateway::SseParser::default();
        let first = read_events(&mut stream, &mut parser, |name, _| name == SYNC_EVENT).await;
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].0, SYNC_EVENT);
        assert_eq!(first[0].1, json!({ "epoch": epoch, "seq": 0, "caughtUp": false }));
        drop(stream);

        // 2. Zero-gap reconnect with matching epoch & seq=0 confirms caughtUp=true.
        let mut stream = client
            .get(format!("{base}/api/events?after_seq=0&epoch={epoch}"))
            .send()
            .await
            .unwrap()
            .bytes_stream();
        let mut parser = crate::gateway::SseParser::default();
        let sync0 = read_events(&mut stream, &mut parser, |name, _| name == SYNC_EVENT).await;
        assert_eq!(sync0.len(), 1);
        assert_eq!(sync0[0].1, json!({ "epoch": epoch, "seq": 0, "caughtUp": true }));
        drop(stream);

        // 3. Emit 10 events while disconnected -> reconnect replays exact 10 in order, then sync caughtUp=true, then live 11 without duplicates.
        for n in 1..=10 {
            app_state.emit_event("iris://test-item", &json!({ "n": n }));
        }
        let mut stream = client
            .get(format!("{base}/api/events?after_seq=0&epoch={epoch}"))
            .send()
            .await
            .unwrap()
            .bytes_stream();
        let mut parser = crate::gateway::SseParser::default();
        let replayed = read_events(&mut stream, &mut parser, |name, _| name == SYNC_EVENT).await;
        assert_eq!(replayed.len(), 11);
        let nums: Vec<i64> = replayed[..10].iter().map(|(name, d)| {
            assert_eq!(name, "iris://test-item");
            d["n"].as_i64().unwrap()
        }).collect();
        assert_eq!(nums, (1..=10).collect::<Vec<_>>());
        assert_eq!(replayed[10].0, SYNC_EVENT);
        assert_eq!(replayed[10].1, json!({ "epoch": epoch, "seq": 10, "caughtUp": true }));
        app_state.emit_event("iris://test-item", &json!({ "n": 11 }));
        let live = read_events(&mut stream, &mut parser, |_, d| d["n"] == json!(11)).await;
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].1, json!({ "n": 11 }));
        drop(stream);

        // 4. Native EventSource Last-Event-ID (<epoch>:<seq>) replays missed events and overrides a stale URL query.
        let mut stream = client
            .get(format!("{base}/api/events?after_seq=0&epoch={epoch}"))
            .header("last-event-id", format!("{epoch}:8"))
            .send()
            .await
            .unwrap()
            .bytes_stream();
        let mut parser = crate::gateway::SseParser::default();
        let via_header = read_events(&mut stream, &mut parser, |name, _| name == SYNC_EVENT).await;
        let nums: Vec<i64> = via_header[..via_header.len() - 1]
            .iter()
            .map(|(_, d)| d["n"].as_i64().unwrap())
            .collect();
        assert_eq!(nums, vec![9, 10, 11]);
        assert_eq!(via_header.last().unwrap().1["caughtUp"], json!(true));
        drop(stream);

        // 5. Epoch mismatch, future seq, invalid query params, and bare Last-Event-ID all fail closed (200 SSE + caughtUp=false).
        for bad_url in [
            format!("{base}/api/events?after_seq=11&epoch=wrong-boot"),
            format!("{base}/api/events?after_seq=999&epoch={epoch}"),
            format!("{base}/api/events?after_seq=notanumber&epoch={epoch}"),
            format!("{base}/api/events?after_seq=-1&epoch={epoch}"),
            format!("{base}/api/events?after_seq=11"),
            format!("{base}/api/events?epoch={epoch}"),
        ] {
            let resp = client.get(&bad_url).send().await.unwrap();
            assert_eq!(resp.status(), reqwest::StatusCode::OK, "{bad_url}");
            let mut stream = resp.bytes_stream();
            let mut parser = crate::gateway::SseParser::default();
            let evs = read_events(&mut stream, &mut parser, |name, _| name == SYNC_EVENT).await;
            assert_eq!(evs.len(), 1, "{bad_url}");
            assert_eq!(evs[0].1["caughtUp"], json!(false), "{bad_url}");
        }

        // 6. Count-cap ring overflow (>256 events) fails closed with caughtUp=false.
        for n in 12..=300 {
            app_state.emit_event("iris://test-item", &json!({ "n": n }));
        }
        let mut stream = client
            .get(format!("{base}/api/events?after_seq=10&epoch={epoch}"))
            .send()
            .await
            .unwrap()
            .bytes_stream();
        let mut parser = crate::gateway::SseParser::default();
        let overflow = read_events(&mut stream, &mut parser, |name, _| name == SYNC_EVENT).await;
        assert_eq!(overflow.len(), 1);
        assert_eq!(overflow[0].1, json!({ "epoch": epoch, "seq": 300, "caughtUp": false }));
        drop(stream);

        // 7. Byte-cap ring overflow (>2 MiB) fails closed with caughtUp=false.
        let big_chunk = "z".repeat(512 * 1024);
        for k in 0..6 {
            app_state.emit_event("iris://big-item", &json!({ "k": k, "blob": big_chunk }));
        }
        let mut stream = client
            .get(format!("{base}/api/events?after_seq=300&epoch={epoch}"))
            .send()
            .await
            .unwrap()
            .bytes_stream();
        let mut parser = crate::gateway::SseParser::default();
        let byte_overflow = read_events(&mut stream, &mut parser, |name, _| name == SYNC_EVENT).await;
        assert_eq!(byte_overflow.len(), 1);
        assert_eq!(byte_overflow[0].1, json!({ "epoch": epoch, "seq": 306, "caughtUp": false }));
        drop(stream);

        server.abort();
    }

    #[tokio::test]
    async fn projects_are_hidden_and_restored_over_the_web_routes() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        std::fs::write(
            &cfg_path,
            json!({
                "version": 1,
                "hosts": [{ "id": "host-local", "name": "Local", "baseUrl": "http://127.0.0.1:1", "secretRef": "iris:host:host-local" }],
                "agents": [],
                "projects": [{ "id": "demo-app", "name": "Demo App", "path": "/workspace/demo-app" }]
            })
            .to_string(),
        )
        .unwrap();
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let mut events = app_state.web_events.subscribe();
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let router = build_router(WebContext::from_headless(app_state, att_state), None, None, Vec::new());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let call = |name: &str, body: Value| {
            client.post(format!("http://{addr}/api/cmd/{name}")).json(&body).send()
        };
        let on_disk = || serde_json::from_str::<Value>(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();

        let folder = json!({ "name": "notes", "path": "/work/notes", "hostId": "host-local" });
        let hidden = call("settings_hide_projects", json!({ "folders": [folder] })).await.unwrap();
        assert_eq!(hidden.status(), reqwest::StatusCode::OK);
        let event = events.try_recv().expect("other clients are told");
        assert_eq!(event.payload["ui"]["hiddenProjects"][0]["path"], "/work/notes");
        // The older command hides the folder too.
        let removed = call("remove_project", json!({ "projectId": "demo-app" })).await.unwrap();
        assert_eq!(removed.json::<Value>().await.unwrap(), json!([]));
        assert_eq!(on_disk()["ui"]["hiddenProjects"][1]["path"], "/workspace/demo-app");

        for body in [json!({ "path": "/work/notes", "hostId": "host-local" }), json!({ "path": "/workspace/demo-app" })] {
            let restored = call("settings_restore_project", body).await.unwrap();
            assert_eq!(restored.status(), reqwest::StatusCode::OK);
        }
        assert_eq!(on_disk()["ui"]["hiddenProjects"], json!([]));
        assert_eq!(on_disk()["projects"][0]["name"], "Demo App");
        server.abort();
    }

    #[tokio::test]
    async fn with_pairing_on_the_real_routes_answer_a_paired_device_only() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        let dist = dir.path().join("dist");
        std::fs::create_dir_all(dist.join("assets")).unwrap();
        std::fs::write(dist.join("index.html"), "<!doctype html>app").unwrap();
        std::fs::write(dist.join("assets").join("app.js"), "console.log(1)").unwrap();
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let devices = DeviceAuth::beside_config(&cfg_path, || {});
        let router = build_router(
            WebContext::from_headless(app_state, att_state),
            Some(Frontend::Dir(dist)),
            Some(Arc::clone(&devices)),
            Vec::new(),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(crate::web_connections::serve(listener, router, true, CancellationToken::new()));
        let client = reqwest::Client::new();
        let ask = |method: &str, path: &str, signed_in: Option<(&str, &str)>| {
            let mut request = client.request(method.parse().unwrap(), format!("{base}{path}"));
            if method == "POST" {
                let kind = if path.starts_with(UPLOAD_ROUTE) { "application/octet-stream" } else { "application/json" };
                request = request.header("content-type", kind).header("origin", &base).body("{}");
            }
            if let Some((cookie, session)) = signed_in {
                request = request.header("cookie", cookie).header(crate::web_auth::SESSION_HEADER, session);
            }
            request.send()
        };
        let upload = format!("{UPLOAD_ROUTE}?name=note.txt");
        // (method, path, status for a paired device)
        let routes = [
            ("POST", "/api/cmd/get_app_bootstrap", 200),
            ("POST", "/api/cmd/list_running_sessions", 200),
            ("POST", "/api/cmd/reset_microphone_permission", 200),
            ("POST", "/api/cmd/voice_live", 400),
            ("POST", "/api/cmd/attachments_stage_paths", 501),
            ("POST", "/api/cmd/attachments_read_clipboard", 501),
            ("POST", "/api/cmd/attachments_capture_targets", 501),
            ("POST", "/api/cmd/attachments_capture", 501),
            ("GET", "/api/events", 200),
            ("POST", upload.as_str(), 200),
            ("GET", "/api/media/no-such-token", 404),
            ("GET", "/", 200),
            ("GET", "/index.html", 200),
            ("GET", "/assets/app.js", 200),
            ("GET", "/sessions/any-route", 200),
        ];

        for (method, path, _) in routes {
            let refused = ask(method, path, None).await.unwrap();
            assert_eq!(refused.status(), 401, "{method} {path}");
            let body = refused.text().await.unwrap();
            assert!(!body.contains("<!doctype html>app") && !body.contains("console.log"), "{path}");
        }
        assert_eq!(ask("GET", "/api/health", None).await.unwrap().status(), 200);
        assert!(!cfg_path.with_file_name("attachments").join("note.txt").exists());

        let code = devices.new_code(crate::web_auth::now_secs()).unwrap().code;
        let paired = client
            .post(format!("{base}{}", crate::web_auth::PAIR_ROUTE))
            .header("origin", &base)
            .json(&json!({ "code": code, "name": "Phone" }))
            .send()
            .await
            .unwrap();
        assert_eq!(paired.status(), 200);
        let cookie = paired.headers()["set-cookie"].to_str().unwrap().split(';').next().unwrap().to_string();

        let (session, events) = devices.session_of(cookie.split_once('=').unwrap().1);
        let signed_in = Some((&cookie[..], &session[..]));

        for (method, path, status) in routes {
            let answered = if path == "/api/events" {
                client.get(format!("{base}{events}")).header("cookie", &cookie).send().await.unwrap()
            } else {
                ask(method, path, signed_in).await.unwrap()
            };
            assert_eq!(answered.status().as_u16(), status, "{method} {path}");
        }
        // A paired browser still cannot reach the commands that switch access or manage devices.
        for command in crate::web_access::DESKTOP_COMMANDS {
            let refused = ask("POST", &format!("/api/cmd/{command}"), signed_in).await.unwrap();
            assert_eq!(refused.status(), 404, "{command}");
        }
        assert_eq!(devices.devices().len(), 1);

        server.abort();
    }

    /// A website that points its own name here (DNS rebinding) or posts from its own address
    /// must not reach a command, which can run a shell command as the server's user.
    #[tokio::test]
    async fn with_pairing_off_the_real_routes_do_not_answer_a_website() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let router = build_router(WebContext::from_headless(app_state, att_state), None, None, Vec::new());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let config_before = std::fs::read_to_string(&cfg_path).unwrap();

        let rebound = |request: reqwest::RequestBuilder| request.header("host", "site.example:8765");
        let events = rebound(client.get(format!("{base}/api/events"))).send().await.unwrap();
        assert_eq!(events.status(), 403);
        let host = json!({ "input": { "id": "host-local", "gatewayRestartCommand": "demo-command" } });
        for command in ["settings_create_host", "get_app_bootstrap"] {
            let refused = rebound(client.post(format!("{base}/api/cmd/{command}")))
                .header("origin", "http://site.example:8765")
                .json(&host)
                .send()
                .await
                .unwrap();
            assert_eq!(refused.status(), 403, "{command}");
            let message = refused.json::<Value>().await.unwrap()["error"].as_str().unwrap().to_string();
            assert!(message.contains("--allow-host"), "{message}");
            // The same command posted across sites, with no body type.
            let refused = client
                .post(format!("{base}/api/cmd/{command}"))
                .header("origin", "https://site.example")
                .send()
                .await
                .unwrap();
            assert_eq!(refused.status(), 403, "{command}");
        }
        assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), config_before);

        // The page of this server, and a script that posts without a body, are answered.
        for origin in [Some(&base), None] {
            let mut request = client.post(format!("{base}/api/cmd/get_app_bootstrap"));
            if let Some(origin) = origin {
                request = request.header("origin", origin).json(&json!({}));
            }
            assert_eq!(request.send().await.unwrap().status(), 200, "{origin:?}");
        }
        assert_eq!(client.get(format!("{base}/api/events")).send().await.unwrap().status(), 200);
        server.abort();
    }

    /// A server with the real routes over `cfg_path`, as `iris-web` runs it. The server is
    /// stopped when the token is dropped with the guard.
    async fn start(cfg_path: &Path, pairing: bool) -> (SocketAddr, Arc<DeviceAuth>, Arc<AttachmentState>, tokio_util::sync::DropGuard) {
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.to_path_buf())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(cfg_path));
        let devices = DeviceAuth::beside_config(cfg_path, || {});
        let router = build_router(
            WebContext::from_headless(app_state, Arc::clone(&att_state)),
            None,
            pairing.then(|| Arc::clone(&devices)),
            Vec::new(),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = CancellationToken::new();
        tokio::spawn(crate::web_connections::serve(listener, router, pairing, stop.clone()));
        (addr, devices, att_state, stop.drop_guard())
    }

    /// Pair a device and return the cookie it holds.
    fn pair(devices: &DeviceAuth) -> String {
        let now = crate::web_auth::now_secs();
        let code = devices.new_code(now).unwrap().code;
        let key = devices.pair(std::net::Ipv4Addr::LOCALHOST.into(), &code, "Phone", now).unwrap();
        format!("{}={key}", crate::web_auth::COOKIE_NAME)
    }

    /// Nothing here could start an update or a restart even without the check: the update names
    /// a channel that cannot be read, and the config has no local gateway to restart. Past the
    /// check, each command answers 400 with its own reason.
    #[tokio::test]
    async fn only_a_paired_browser_gets_as_far_as_an_update_or_a_gateway_restart() {
        let commands = [
            ("apply_app_update", json!({ "channel": 5 }), "invalid argument 'channel'"),
            (
                "apply_app_update",
                json!({ "channel": "stable", "gatewayHostIds": 42 }),
                "invalid argument 'gatewayHostIds'",
            ),
            ("restart_local_gateway", json!({}), "No local Hermes gateway host is configured."),
            ("interrupt_gateway_restart", json!({}), "No gateway restart is waiting for live chats."),
            (
                "start_host_bridge_update",
                json!({ "hostId": "host-missing" }),
                "unknown host id 'host-missing'",
            ),
            (
                "interrupt_host_bridge_update",
                json!({ "hostId": "host-missing" }),
                "unknown host id 'host-missing'",
            ),
            (
                "cancel_host_bridge_update",
                json!({ "hostId": "host-missing" }),
                "unknown host id 'host-missing'",
            ),
        ];
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        std::fs::write(&cfg_path, r#"{"version":1,"hosts":[],"agents":[],"projects":[]}"#).unwrap();
        let (open, _, _, _open) = start(&cfg_path, false).await;
        let (guarded, devices, _, _guarded) = start(&cfg_path, true).await;
        let cookie = pair(&devices);
        let (session, _) = devices.session_of(cookie.split_once('=').unwrap().1);
        let client = reqwest::Client::new();
        let ask = |addr: SocketAddr, command: &str, args: &Value, cookie: &str| {
            client
                .post(format!("http://{addr}/api/cmd/{command}"))
                .header("cookie", cookie)
                .header(crate::web_auth::SESSION_HEADER, &session)
                .json(args)
                .send()
        };

        for (command, args, reason) in &commands {
            // Without pairing nobody is known, whatever cookie comes along.
            for sent in ["", "iris_device=made-up", &cookie] {
                let refused = ask(open, command, args, sent).await.unwrap();
                assert_eq!(refused.status(), 403, "{command} {sent}");
                let body: Value = refused.json().await.unwrap();
                assert!(body["error"].as_str().unwrap().contains("Only a paired browser"), "{command} {body}");
            }
            // With pairing, the check lets the paired browser through and nobody else.
            assert_eq!(ask(guarded, command, args, "").await.unwrap().status(), 401, "{command}");
            let answered = ask(guarded, command, args, &cookie).await.unwrap();
            assert_eq!(answered.status(), 400, "{command}");
            let body = answered.text().await.unwrap();
            assert!(body.contains(reason), "{command} {body}");
        }
        // The page is told, so it does not offer what would be refused.
        for (addr, needs_pairing) in [(open, true), (guarded, false)] {
            let status: Value = ask(addr, "get_deploy_status", &json!({}), &cookie).await.unwrap().json().await.unwrap();
            assert_eq!(status["needsPairing"], needs_pairing);
        }
    }

    #[test]
    fn an_update_from_a_browser_runs_on_the_saved_channel_only() {
        use crate::updater::UpdateChannel;
        for (saved, channel) in [("stable", UpdateChannel::Stable), ("main", UpdateChannel::Main)] {
            assert_eq!(saved_update_channel(saved, None), Ok(channel));
            assert_eq!(saved_update_channel(saved, Some(saved)), Ok(channel));
        }
        for (saved, asked) in [("stable", "main"), ("stable", " MAIN "), ("main", "stable"), ("main", "")] {
            let (status, message) = saved_update_channel(saved, Some(asked)).unwrap_err();
            assert_eq!(status, StatusCode::CONFLICT);
            assert!(message.contains(&format!("in Settings is {saved}")), "{message}");
        }
    }

    #[tokio::test]
    async fn command_answers_are_compressed_but_not_secrets_media_events_or_the_sign_in() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        let page: String = (0..2000).map(|n| format!("Line {n} of an invented page.\n")).collect();
        std::fs::write(dir.path().join("page.md"), &page).unwrap();
        let (addr, devices, _, _server) = start(&cfg_path, true).await;
        let base = format!("http://{addr}");
        let cookie = pair(&devices);
        let (session, events) = devices.session_of(cookie.split_once('=').unwrap().1);
        let client = reqwest::Client::new();
        let accepting = |request: reqwest::RequestBuilder, encodings: &str| {
            request
                .header("cookie", &cookie)
                .header(crate::web_auth::SESSION_HEADER, &session)
                .header("accept-encoding", encodings)
                .send()
        };
        let command = |name: &str, args: Value| client.post(format!("{base}/api/cmd/{name}")).json(&args);
        let preview = || command("preview_workspace_file", json!({ "agentId": "local-root", "path": "page.md", "base": dir.path() }));

        // A second router wrapped in DecompressionLayer verifies compressed answers round-trip.
        let roundtrip_router = build_router(
            WebContext::from_headless(
                Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap()),
                Arc::new(AttachmentState::beside_config(&cfg_path)),
            ),
            None,
            None,
            Vec::new(),
        )
        .layer(tower_http::decompression::DecompressionLayer::new());
        let roundtrip_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let roundtrip_base = format!("http://{}", roundtrip_listener.local_addr().unwrap());
        let roundtrip_server = tokio::spawn(async move {
            let _ = axum::serve(roundtrip_listener, roundtrip_router).await;
        });

        // The win, by count, through the whole router with pairing on.
        let plain = accepting(preview(), "identity").await.unwrap();
        assert!(plain.headers().get("content-encoding").is_none());
        let plain = plain.bytes().await.unwrap();
        assert!(plain.len() > page.len());
        for (accepted, sent) in [("gzip, deflate", "gzip"), ("gzip, deflate, br, zstd", "br")] {
            let answer = accepting(preview(), accepted).await.unwrap();
            assert_eq!(answer.headers()["content-encoding"], sent);
            assert_eq!(answer.headers()["cache-control"], "no-store");
            let bytes = answer.bytes().await.unwrap().len();
            assert!(bytes * 6 < plain.len(), "{sent}: {bytes} of {}", plain.len());
            let decoded = client
                .post(format!("{roundtrip_base}/api/cmd/preview_workspace_file"))
                .header("accept-encoding", sent)
                .json(&json!({ "agentId": "local-root", "path": "page.md", "base": dir.path() }))
                .send()
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap();
            assert_eq!(decoded, plain, "{sent}");
        }
        roundtrip_server.abort();

        let untouched = |answer: &reqwest::Response| answer.headers().get("content-encoding").is_none();
        let both = "gzip, br";
        // An answer of the list, here one long enough to be compressed otherwise.
        let sent = client.post(format!("{base}{UPLOAD_ROUTE}?name=note.txt")).header("content-type", UPLOAD_CONTENT_TYPE).body(page.clone());
        let sent = accepting(sent, both).await.unwrap();
        assert!(untouched(&sent));
        let id = sent.json::<Value>().await.unwrap()["id"].clone();
        let shown = accepting(command("attachments_preview", json!({ "id": id })), both).await.unwrap();
        assert!(untouched(&shown));
        assert!(shown.bytes().await.unwrap().len() > 1024);

        // Media keeps its ranges.
        let offered = command("download_workspace_file", json!({ "agentId": "local-root", "path": "page.md", "base": dir.path() }));
        let offered: Value = accepting(offered, both).await.unwrap().json().await.unwrap();
        let media = client.get(format!("{base}{}", offered["url"].as_str().unwrap())).header("range", "bytes=0-1999");
        let media = accepting(media, both).await.unwrap();
        assert_eq!(media.status(), 206);
        assert!(untouched(&media));
        assert_eq!(media.bytes().await.unwrap(), page.as_bytes()[..2000]);

        let stream = accepting(client.get(format!("{base}{events}")), both).await.unwrap();
        assert_eq!(stream.status(), 200);
        assert!(untouched(&stream));
        // Emit a single small event while the stream stays open; it must arrive right away
        // without waiting for a compression buffer to fill or the stream to close.
        let saved = accepting(
            command("save_ui_preferences", json!({ "ui": { "groupBy": "agent" }, "by": "sse-check" })),
            both,
        )
        .await
        .unwrap();
        assert_eq!(saved.status(), 200);
        let mut sse = stream.bytes_stream();
        let mut parser = crate::gateway::SseParser::default();
        let seen = read_events(&mut sse, &mut parser, |name, data| {
            name == crate::UI_CHANGED_EVENT && data["by"] == "sse-check"
        })
        .await;
        assert!(seen.iter().any(|(name, data)| name == crate::UI_CHANGED_EVENT && data["by"] == "sse-check"));

        // What answers before a device is known, the long pairing page included.
        for path in ["/", "/pair", "/api/health", crate::web_auth::DEVICE_ROUTE] {
            let answer = client.get(format!("{base}{path}")).header("accept-encoding", both).send().await.unwrap();
            assert!(untouched(&answer), "{path}");
        }
        let device = accepting(client.get(format!("{base}{}", crate::web_auth::DEVICE_ROUTE)), both).await.unwrap();
        assert_eq!(device.status(), 200);
        assert!(untouched(&device));
    }

    #[tokio::test]
    async fn an_upload_cut_short_by_removing_its_device_leaves_no_file_behind() {
        use tokio::io::AsyncReadExt;
        let dir = tempfile::tempdir().unwrap();
        let (addr, devices, att_state, _server) = start(&dir.path().join("config.json"), true).await;
        let folder = att_state.store.dir().to_path_buf();
        let files = || std::fs::read_dir(&folder).map_or(0, |entries| entries.count());
        let cookie = pair(&devices);
        let (session, _) = devices.session_of(cookie.split_once('=').unwrap().1);

        let before = files();
        let mut connection = tokio::net::TcpStream::connect(addr).await.unwrap();
        let head = format!(
            "POST {UPLOAD_ROUTE}?name=note.txt HTTP/1.1\r\nhost: {addr}\r\ncookie: {cookie}\r\nx-iris-session: {session}\r\n\
             content-type: {UPLOAD_CONTENT_TYPE}\r\ncontent-length: 100\r\n\r\nhalf"
        );
        connection.write_all(head.as_bytes()).await.unwrap();
        let becomes = |count: usize| async move {
            tokio::time::timeout(Duration::from_secs(10), async {
                while files() != count {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
        };
        becomes(before + 1).await.expect("the upload is being written");

        devices.remove(None).unwrap();
        let mut answer = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(10), connection.read_to_end(&mut answer))
            .await
            .expect("the upload is answered");
        assert!(answer.starts_with(b"HTTP/1.1 401"), "{}", String::from_utf8_lossy(&answer));
        becomes(before).await.expect("the half-written file is removed");
    }

    #[tokio::test]
    async fn a_browser_previews_a_large_page_and_downloads_a_larger_one() {
        use crate::workspace_files::MAX_HTML_PREVIEW_BYTES;
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let router = build_router(WebContext::from_headless(app_state, att_state), None, None, Vec::new());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let ask = |command: &str, path: &str| {
            client
                .post(format!("{base}/api/cmd/{command}"))
                .json(&json!({ "agentId": "local-root", "path": path, "base": dir.path() }))
                .send()
        };

        // A page at the limit arrives whole, with characters JSON has to escape.
        let head = "<!doctype html>\n<p title=\"caf\u{e9}\">\\ \u{1f4c8}</p><img src=\"data:image/png;base64,";
        let page = format!("{head}{}\">", "A".repeat(MAX_HTML_PREVIEW_BYTES - head.len() - 2));
        std::fs::write(dir.path().join("album.html"), &page).unwrap();
        let preview: Value = ask("preview_workspace_file", "album.html").await.unwrap().json().await.unwrap();
        assert_eq!(preview["status"], "ok");
        assert_eq!(preview["size"], MAX_HTML_PREVIEW_BYTES);
        assert!(preview["content"].as_str() == Some(page.as_str()));

        // One byte more is not previewed, and can still be saved: as an attachment that no
        // browser renders on this origin.
        let film = format!("{page}x");
        std::fs::write(dir.path().join("film.html"), &film).unwrap();
        let preview: Value = ask("preview_workspace_file", "film.html").await.unwrap().json().await.unwrap();
        assert_eq!(preview["status"], "too_large");
        assert_eq!(preview["limit"], MAX_HTML_PREVIEW_BYTES);
        let offered: Value = ask("download_workspace_file", "film.html").await.unwrap().json().await.unwrap();
        assert_eq!(offered["name"], "film.html");
        let url = offered["url"].as_str().unwrap();
        assert!(url.starts_with("/api/media/") && !url.contains("film"));
        let saved = client.get(format!("{base}{url}")).send().await.unwrap();
        assert_eq!(saved.headers()["content-type"], "application/octet-stream");
        assert_eq!(saved.headers()["x-content-type-options"], "nosniff");
        assert_eq!(
            saved.headers()["content-disposition"],
            "attachment; filename=\"film.html\"; filename*=UTF-8''film.html"
        );
        assert!(saved.bytes().await.unwrap() == film.as_bytes());

        // What a preview refuses is not a download either, and a browser opens nothing here.
        std::fs::write(dir.path().join(".env"), "TOKEN=demo").unwrap();
        std::fs::write(dir.path().join("empty.zip"), "").unwrap();
        for path in [".env", "gone.zip", "empty.zip", ".", r"\\fileserver\share\a.zip"] {
            assert_eq!(ask("download_workspace_file", path).await.unwrap().status(), 400, "{path}");
        }
        assert_eq!(ask("open_page_in_browser", "album.html").await.unwrap().status(), 501);
        server.abort();
    }

    #[tokio::test]
    async fn a_browser_can_attach_a_file_of_its_own_device() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let store = Arc::clone(&att_state.store);
        let router = build_router(WebContext::from_headless(app_state, att_state), None, None, Vec::new());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let url = format!("http://{addr}{UPLOAD_ROUTE}");
        let staged_files = || {
            std::fs::read_dir(store.dir()).map(|d| d.count()).unwrap_or(0)
        };

        // The bytes arrive, are staged under a cleaned name, and can be previewed by id.
        let sent = client
            .post(&url)
            .query(&[("name", "../notes from phone.txt"), ("source", "device")])
            .header("content-type", "application/octet-stream")
            .body("hello from the phone")
            .send()
            .await
            .unwrap();
        assert_eq!(sent.status(), reqwest::StatusCode::OK);
        assert_eq!(sent.headers()["cache-control"], "no-store");
        let staged: Value = sent.json().await.unwrap();
        assert_eq!(staged["name"], "notes from phone.txt");
        assert_eq!(staged["kind"], "text");
        assert_eq!(staged["size"], 20);
        assert_eq!(staged["owned"], true);
        assert_eq!(staged["source"], "device");
        let id = staged["id"].as_str().unwrap().to_string();
        assert_eq!(
            std::fs::read(store.get(&id).unwrap().path).unwrap(),
            b"hello from the phone"
        );
        let preview = client
            .post(format!("http://{addr}/api/cmd/attachments_preview"))
            .json(&json!({ "id": id }))
            .send()
            .await
            .unwrap();
        assert_eq!(preview.json::<Value>().await.unwrap()["text"], "hello from the phone");
        assert_eq!(staged_files(), 2);

        // A body a web form of another site could send is refused before anything is written.
        for content_type in ["text/plain", "multipart/form-data; boundary=x", "application/x-www-form-urlencoded"] {
            let refused = client
                .post(&url)
                .query(&[("name", "x.txt")])
                .header("content-type", content_type)
                .body("x")
                .send()
                .await
                .unwrap();
            assert_eq!(refused.status(), reqwest::StatusCode::UNSUPPORTED_MEDIA_TYPE, "{content_type}");
        }

        // An empty file and a missing name are refused with a message; nothing is left behind.
        let empty = client
            .post(&url)
            .query(&[("name", "empty.txt")])
            .header("content-type", "application/octet-stream")
            .send()
            .await
            .unwrap();
        assert_eq!(empty.status(), reqwest::StatusCode::BAD_REQUEST);
        assert!(empty.json::<Value>().await.unwrap()["error"].as_str().unwrap().contains("empty"));
        let nameless = client
            .post(&url)
            .header("content-type", "application/octet-stream")
            .body("x")
            .send()
            .await
            .unwrap();
        assert_eq!(nameless.status(), reqwest::StatusCode::BAD_REQUEST);

        // A file over the limit is refused from its declared size alone.
        // (Written by hand: a client library will not declare a size it does not send.)
        use tokio::io::AsyncReadExt;
        let mut raw = tokio::net::TcpStream::connect(addr).await.unwrap();
        let request = format!(
            "POST {UPLOAD_ROUTE}?name=huge.bin HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            MAX_DEVICE_UPLOAD_BYTES + 1
        );
        raw.write_all(request.as_bytes()).await.unwrap();
        let mut answer = vec![0u8; 64];
        let read = raw.read(&mut answer).await.unwrap();
        assert!(
            String::from_utf8_lossy(&answer[..read]).starts_with("HTTP/1.1 413"),
            "{}",
            String::from_utf8_lossy(&answer[..read])
        );
        assert_eq!(staged_files(), 2);

        server.abort();
    }

    #[tokio::test]
    async fn get_host_health_probes_single_host_and_rejects_unknown() {
        let fast_router = Router::new().route(
            "/health",
            get(|| async {
                axum::Json(json!({
                    "status": "ok",
                    "version": "0.9.0",
                    "gateway_state": "running"
                }))
            }),
        );
        let fast_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fast_addr = fast_listener.local_addr().unwrap();
        let fast_server = tokio::spawn(async move {
            let _ = axum::serve(fast_listener, fast_router).await;
        });

        // Second configured host never responds, proving single-host probes ignore it.
        let hung_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hung_addr = hung_listener.local_addr().unwrap();
        let hung_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hung_hits_bg = hung_hits.clone();
        let hung_server = tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((stream, _)) = hung_listener.accept().await {
                hung_hits_bg.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                held.push(stream);
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        std::fs::write(
            &cfg_path,
            json!({
                "version": 1,
                "hosts": [
                    {
                        "id": "host-fast",
                        "name": "Fast Host",
                        "baseUrl": format!("http://{fast_addr}"),
                        "secretRef": "",
                        "sessionConnection": "api"
                    },
                    {
                        "id": "host-hung",
                        "name": "Hung Host",
                        "baseUrl": format!("http://{hung_addr}"),
                        "secretRef": "",
                        "sessionConnection": "api"
                    }
                ],
                "agents": [],
                "projects": []
            })
            .to_string(),
        )
        .unwrap();

        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let router = build_router(WebContext::from_headless(app_state, att_state), None, None, Vec::new());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let client = reqwest::Client::new();
        let base = format!("http://{addr}");

        let fast_resp = client
            .post(format!("{base}/api/cmd/get_host_health"))
            .json(&json!({ "hostId": "host-fast" }))
            .send()
            .await
            .unwrap();
        assert_eq!(fast_resp.status(), reqwest::StatusCode::OK);
        let fast_body: Value = fast_resp.json().await.unwrap();
        assert_eq!(fast_body["hostId"], "host-fast");
        assert_eq!(fast_body["online"], true);
        assert_eq!(fast_body["status"], "ok");
        assert_eq!(fast_body["version"], "0.9.0");
        assert_eq!(hung_hits.load(std::sync::atomic::Ordering::SeqCst), 0);

        let unknown_resp = client
            .post(format!("{base}/api/cmd/get_host_health"))
            .json(&json!({ "hostId": "host-missing" }))
            .send()
            .await
            .unwrap();
        assert_ne!(unknown_resp.status(), reqwest::StatusCode::OK);
        assert_ne!(unknown_resp.status(), reqwest::StatusCode::NOT_FOUND);
        let unknown_body: Value = unknown_resp.json().await.unwrap();
        assert!(
            unknown_body["error"]
                .as_str()
                .unwrap_or_default()
                .contains("unknown host id 'host-missing'"),
            "unexpected error: {unknown_body}"
        );

        server.abort();
        fast_server.abort();
        hung_server.abort();
    }

    #[tokio::test]
    async fn upload_route_rejects_secret_file_names_400_and_leaves_no_files_behind() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let store = Arc::clone(&att_state.store);
        let router = build_router(
            WebContext::from_headless(app_state, att_state),
            None,
            None,
            Vec::new(),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let url = format!("http://{addr}{UPLOAD_ROUTE}");
        let staged_files = || std::fs::read_dir(store.dir()).map(|d| d.count()).unwrap_or(0);

        for secret_name in [".env", ".env.local", "id_rsa", "server.pem", ".ssh/config"] {
            let refused = client
                .post(&url)
                .query(&[("name", secret_name)])
                .header("content-type", UPLOAD_CONTENT_TYPE)
                .body("SECRET_VALUE=demo")
                .send()
                .await
                .unwrap();
            assert_eq!(refused.status(), reqwest::StatusCode::BAD_REQUEST, "{secret_name}");
            let err = refused.json::<Value>().await.unwrap()["error"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            assert!(err.contains("passwords or keys"), "{secret_name}: {err}");
            assert_eq!(staged_files(), 0, "no bytes written for {secret_name}");
        }

        // Normal non-secret file still uploads cleanly.
        let ok = client
            .post(&url)
            .query(&[("name", "notes.txt")])
            .header("content-type", UPLOAD_CONTENT_TYPE)
            .body("hello world")
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), reqwest::StatusCode::OK);
        let staged: Value = ok.json().await.unwrap();
        assert_eq!(staged["name"], "notes.txt");
        assert_eq!(staged_files(), 2);

        server.abort();
    }

    #[tokio::test]
    async fn upload_route_enforces_storage_quotas_507_and_rate_concurrency_limits_429() {
        use tokio::io::AsyncReadExt;

        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::from_store(
            crate::attachments::AttachmentStore::with_limits(
                cfg_path.with_file_name("attachments"),
                32,
                2,
            ),
        ));
        let store = Arc::clone(&att_state.store);
        let limiter = Arc::new(ClientRateLimiter::new(1, 3, Duration::from_secs(60)));
        let router = build_router_with_limiters(
            WebContext::from_headless(app_state, att_state),
            None,
            None,
            Vec::new(),
            limiter,
            Arc::new(ClientRateLimiter::for_ai_commands()),
            Arc::new(AtomicBool::new(false)),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let url = format!("http://{addr}{UPLOAD_ROUTE}");
        let staged_files = || std::fs::read_dir(store.dir()).map(|d| d.count()).unwrap_or(0);

        // 1. First upload (20 bytes) succeeds (20/32 bytes used, 1/2 files used).
        let ok = client
            .post(&url)
            .query(&[("name", "a.txt")])
            .header("content-type", UPLOAD_CONTENT_TYPE)
            .body("01234567890123456789")
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), reqwest::StatusCode::OK);
        assert_eq!(staged_files(), 2);

        // 2. Second upload (20 bytes, total 40 > 32) returns 507 Insufficient Storage and leaves no partial file.
        let over_bytes = client
            .post(&url)
            .query(&[("name", "b.txt")])
            .header("content-type", UPLOAD_CONTENT_TYPE)
            .body("01234567890123456789")
            .send()
            .await
            .unwrap();
        assert_eq!(over_bytes.status(), reqwest::StatusCode::INSUFFICIENT_STORAGE);
        assert_eq!(staged_files(), 2);

        // 3. Concurrency limit (max_concurrent = 1): hold one slow upload open, second returns 429.
        let mut held = tokio::net::TcpStream::connect(addr).await.unwrap();
        held.write_all(
            format!(
                "POST {UPLOAD_ROUTE}?name=slow.txt HTTP/1.1\r\nHost: {addr}\r\nContent-Type: {UPLOAD_CONTENT_TYPE}\r\nContent-Length: 10\r\n\r\n12345"
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while staged_files() != 3 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("slow upload started writing");

        let concurrent = client
            .post(&url)
            .query(&[("name", "dup.txt")])
            .header("content-type", UPLOAD_CONTENT_TYPE)
            .body("hi")
            .send()
            .await
            .unwrap();
        assert_eq!(concurrent.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);
        assert!(concurrent.headers().contains_key("retry-after"));

        // Finish the held upload so its concurrency slot is released (this was request #3 in window).
        held.write_all(b"67890").await.unwrap();
        let mut held_resp = vec![0u8; 512];
        let n = held.read(&mut held_resp).await.unwrap();
        assert!(
            String::from_utf8_lossy(&held_resp[..n]).starts_with("HTTP/1.1 200"),
            "{}",
            String::from_utf8_lossy(&held_resp[..n])
        );
        drop(held);

        // 4. Rate limit (max_per_window = 3): the 4th upload in the window returns 429 Too Many Requests.
        let rate_limited = client
            .post(&url)
            .query(&[("name", "fourth.txt")])
            .header("content-type", UPLOAD_CONTENT_TYPE)
            .body("x")
            .send()
            .await
            .unwrap();
        assert_eq!(rate_limited.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);
        assert!(rate_limited.headers().contains_key("retry-after"));

        server.abort();
    }

    #[tokio::test]
    async fn usage_source_and_sandbox_probes_block_metadata_ssrf_and_keep_errors_generic_over_http() {
        use tokio::io::AsyncReadExt;

        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let router = build_router(WebContext::from_headless(app_state, att_state), None, None, Vec::new());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        // A local loopback server that redirects to AWS/GCP cloud metadata.
        let redir_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redir_addr = redir_listener.local_addr().unwrap();
        let redir_server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = redir_listener.accept().await else { break };
                tokio::spawn(async move {
                    let mut buf = Vec::with_capacity(512);
                    let mut chunk = [0u8; 1024];
                    while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 16 * 1024 {
                        match sock.read(&mut chunk).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                    let resp = "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });

        // A legitimate local loopback server returning usage JSON and an embeddable page.
        let ok_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ok_addr = ok_listener.local_addr().unwrap();
        let ok_server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = ok_listener.accept().await else { break };
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let _ = sock.read(&mut buf).await;
                    let body = r#"{"providers":[{"provider":"p","accounts":[{"label":"One"}]}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });

        let client = reqwest::Client::new();
        let cmd = |name: &str, body: Value| {
            client
                .post(format!("http://{addr}/api/cmd/{name}"))
                .json(&body)
                .send()
        };

        // 1. check_usage_source blocks link-local/metadata IPs and allows live loopback.
        for blocked in ["http://169.254.169.254/latest/meta-data/", "http://[fe80::1]/usage"] {
            let resp = cmd("check_usage_source", json!({ "url": blocked })).await.unwrap();
            assert_eq!(resp.status(), reqwest::StatusCode::BAD_REQUEST, "{blocked}");
            let msg = resp.json::<Value>().await.unwrap()["error"].as_str().unwrap().to_string();
            assert!(msg.contains("not allowed"), "{blocked}: {msg}");
        }
        let ok_usage = cmd("check_usage_source", json!({ "url": format!("http://{ok_addr}/usage") })).await.unwrap();
        assert_eq!(ok_usage.status(), reqwest::StatusCode::OK);
        assert_eq!(ok_usage.json::<Value>().await.unwrap(), json!(1));

        // 2. save_ui_preferences validates usageSource consistently and keeps config unchanged on refusal.
        let before = std::fs::read_to_string(&cfg_path).unwrap();
        for blocked in ["http://169.254.169.254/latest/meta-data/", "http://[fe80::1]/", "file:///etc/hosts"] {
            let resp = cmd("save_ui_preferences", json!({ "ui": { "usageSource": blocked } })).await.unwrap();
            assert_eq!(resp.status(), reqwest::StatusCode::BAD_REQUEST, "{blocked}");
        }
        assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), before);
        let saved = cmd(
            "save_ui_preferences",
            json!({ "ui": { "usageSource": format!("http://{ok_addr}/usage") } }),
        )
        .await
        .unwrap();
        assert_eq!(saved.status(), reqwest::StatusCode::OK);

        // 3. sandboxes_test_connection blocks direct metadata IPs, blocks redirects to metadata IPs,
        // keeps closed-port errors generic, and allows live loopback.
        let direct_meta = cmd("sandboxes_test_connection", json!({ "url": "http://169.254.169.254/" }))
            .await
            .unwrap();
        assert_eq!(direct_meta.status(), reqwest::StatusCode::OK);
        assert_eq!(direct_meta.json::<Value>().await.unwrap()["outcome"], "invalid_url");

        let redir_meta = cmd(
            "sandboxes_test_connection",
            json!({ "url": format!("http://{redir_addr}/") }),
        )
        .await
        .unwrap();
        assert_eq!(redir_meta.status(), reqwest::StatusCode::OK);
        assert_eq!(redir_meta.json::<Value>().await.unwrap()["outcome"], "invalid_url");

        let _closed_port = crate::loopback::test_support::ClosedLoopbackPort::reserve().await;
        let closed_addr = _closed_port.v4_addr();
        let closed_probe: Value = cmd(
            "sandboxes_test_connection",
            json!({ "url": format!("http://{closed_addr}/") }),
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert_eq!(closed_probe["outcome"], "unreachable");
        let closed_msg = closed_probe["message"].as_str().unwrap();
        assert!(!closed_msg.contains("os error") && !closed_msg.contains("10061"), "{closed_msg}");

        let ok_probe: Value = cmd(
            "sandboxes_test_connection",
            json!({ "url": format!("http://{ok_addr}/") }),
        )
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
        assert_eq!(ok_probe["outcome"], "reachable");

        server.abort();
        redir_server.abort();
        ok_server.abort();
    }

    #[tokio::test]
    async fn ai_triggering_commands_enforce_per_client_rate_and_concurrency_limits_429() {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("config.json");
        // A slow local gateway that stalls `/v1/runs` so concurrency can be exercised cleanly.
        let slow_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let slow_addr = slow_listener.local_addr().unwrap();
        let (hold_tx, _) = tokio::sync::broadcast::channel::<()>(1);
        let hold_rx_factory = hold_tx.clone();
        let (started_tx, mut started_rx) = tokio::sync::mpsc::channel::<()>(4);
        let slow_server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = slow_listener.accept().await else { break };
                let mut rx = hold_rx_factory.subscribe();
                let started = started_tx.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let _ = tokio::io::AsyncReadExt::read(&mut sock, &mut buf).await;
                    let _ = started.send(()).await;
                    let _ = rx.recv().await;
                    let resp = "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });
        std::fs::write(
            &cfg_path,
            json!({
                "version": 1,
                "hosts": [{ "id": "host-local", "name": "Local", "baseUrl": format!("http://{slow_addr}"), "secretRef": "env:CARGO_MANIFEST_DIR", "sessionConnection": "api" }],
                "agents": [{ "id": "agent-alpha", "hostId": "host-local", "name": "Alpha", "color": "#6366f1" }],
                "projects": []
            })
            .to_string(),
        )
        .unwrap();

        let app_state = Arc::new(AppState::load_headless(Some(cfg_path.clone())).unwrap());
        let att_state = Arc::new(AttachmentState::beside_config(&cfg_path));
        let ai_limiter = Arc::new(ClientRateLimiter::new(1, 3, Duration::from_secs(60)));
        let router = build_router_with_limiters(
            WebContext::from_headless(app_state, att_state),
            None,
            None,
            Vec::new(),
            Arc::new(ClientRateLimiter::for_uploads()),
            ai_limiter,
            Arc::new(AtomicBool::new(false)),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();
        let cmd = |name: &str, body: Value| {
            client
                .post(format!("http://{addr}/api/cmd/{name}"))
                .json(&body)
                .send()
        };

        // 1. Concurrency limit (1): hold a `start_run` in flight; a second AI command gets 429,
        // while non-AI commands (`get_app_bootstrap`, `voice_live` with `action: "status"`) pass.
        let in_flight = tokio::spawn({
            let client = client.clone();
            async move {
                client
                    .post(format!("http://{addr}/api/cmd/start_run"))
                    .json(&json!({ "agentId": "agent-alpha", "body": { "input": "hi" } }))
                    .send()
                    .await
                    .unwrap()
            }
        });
        tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .expect("start_run reached slow gateway");

        let blocked_concurrent = cmd(
            "voice_live",
            json!({ "agentId": "agent-alpha", "action": "session" }),
        )
        .await
        .unwrap();
        assert_eq!(blocked_concurrent.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);
        assert!(blocked_concurrent.headers().contains_key("retry-after"));

        // Non-AI commands stay responsive even while AI concurrency is full.
        assert_eq!(cmd("get_app_bootstrap", json!({})).await.unwrap().status(), reqwest::StatusCode::OK);
        let voice_status = cmd(
            "voice_live",
            json!({ "agentId": "agent-alpha", "action": "status" }),
        )
        .await
        .unwrap();
        assert_ne!(voice_status.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);

        // Release the in-flight `start_run` (#1 in window).
        let _ = hold_tx.send(());
        let _ = in_flight.await.unwrap();

        // 2. Rate limit (3 per window): consume #2 (`create_job`) and #3 (`run_job_now`),
        // then #4 (`generate_session_title` and `send_turn`) return 429 Too Many Requests.
        let r2 = cmd("create_job", json!({ "agentId": "missing", "body": {} })).await.unwrap();
        assert_ne!(r2.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);
        let r3 = cmd("run_job_now", json!({ "agentId": "missing", "jobId": "j1" })).await.unwrap();
        assert_ne!(r3.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);

        for (name, body) in [
            ("generate_session_title", json!({ "agentId": "missing", "request": {} })),
            ("send_turn", json!({ "agentId": "missing", "request": {} })),
            ("voice_live", json!({ "agentId": "missing", "action": "session" })),
        ] {
            let r = cmd(name, body).await.unwrap();
            assert_eq!(r.status(), reqwest::StatusCode::TOO_MANY_REQUESTS, "{name}");
            assert!(r.headers().contains_key("retry-after"), "{name}");
            let msg = r.json::<Value>().await.unwrap()["error"].as_str().unwrap().to_string();
            assert!(msg.contains("Too many AI requests"), "{name}: {msg}");
        }

        // Non-AI commands are still unaffected.
        assert_eq!(cmd("get_app_bootstrap", json!({})).await.unwrap().status(), reqwest::StatusCode::OK);

        server.abort();
        slow_server.abort();
    }
}

#[cfg(test)]
mod frontend_tests {
    use super::*;
    use std::sync::Mutex;
    use tokio::net::TcpListener;

    /// The dispatcher is one `match` on the command name, so a name that is not written in
    /// it cannot be reached from a browser. Holds in the desktop build too, where no test
    /// can stand up a whole `WebContext`.
    #[test]
    fn the_access_commands_are_not_in_the_web_dispatcher() {
        let source = include_str!("web_server.rs");
        let dispatcher = &source[source.find("async fn dispatch_command").unwrap()
            ..source.find("pub fn resolve_dist_dir").unwrap()];
        assert!(dispatcher.contains("\"get_app_bootstrap\" =>"));
        for command in crate::web_access::DESKTOP_COMMANDS {
            assert!(!dispatcher.contains(command), "{command}");
        }
    }

    /// A browser must not be able to hand Iris a command to run. Both ways of saving a host
    /// check the edit first, and the check is compiled into every build.
    #[test]
    fn a_browser_cannot_set_what_iris_runs_on_the_computer() {
        let source = include_str!("web_server.rs");
        let dispatcher = &source[source.find("async fn dispatch_command").unwrap()
            ..source.find("pub fn resolve_dist_dir").unwrap()];
        for arm in ["\"settings_create_host\" =>", "\"settings_update_host\" =>"] {
            let body = &dispatcher[dispatcher.find(arm).unwrap() + arm.len()..];
            let body = &body[..body.find("\" =>").unwrap()]; // up to the next arm
            assert!(!body.contains("#[cfg("), "{arm}");
            assert!(body.contains("computer_only(workspace_settings::keeps_computer_only_host_settings("), "{arm}");
        }
        // An edit is checked and saved under one lock, so a change in between is not undone.
        assert!(!dispatcher.contains("workspace_settings::settings_update_host("));
        assert!(computer_only(true).is_ok());
        let (status, message) = computer_only(false).unwrap_err();
        assert_eq!(status, StatusCode::FORBIDDEN);
        let place = if cfg!(feature = "desktop") { "in Iris on the computer itself" } else { "in the config file" };
        assert!(message.contains(&format!("only be changed {place}")), "{message}");
    }

    /// In the desktop build the path-staging, clipboard, and capture commands are the real ones,
    /// so the dispatcher must name them only in the desktop-only group and never call them.
    #[test]
    fn a_browser_cannot_read_the_clipboard_or_the_screen_of_the_computer() {
        let source = include_str!("web_server.rs");
        let dispatcher = &source[source.find("async fn dispatch_command").unwrap()
            ..source.find("pub fn resolve_dist_dir").unwrap()];
        let group = &dispatcher[dispatcher.find("\"open_config_folder\"").unwrap()..];
        let (names, answer) = group.split_once("=>").unwrap();
        assert!(answer.trim_start().starts_with("Err(("));
        assert!(answer[..answer.find("format!").unwrap()].contains("StatusCode::NOT_IMPLEMENTED"));
        for command in [
            "attachments_stage_paths",
            "attachments_read_clipboard",
            "attachments_capture_targets",
            "attachments_capture",
        ] {
            let quoted = format!("\"{command}\"");
            assert!(names.contains(&quoted), "{command}");
            assert_eq!(dispatcher.matches(&quoted).count(), 1, "{command}");
            assert!(!dispatcher.contains(&format!("attachment_commands::{command}(")), "{command}");
        }
    }

    #[test]
    fn legacy_host_secret_commands_are_not_dispatched_over_http() {
        let source = include_str!("web_server.rs");
        let dispatcher = &source[source.find("async fn dispatch_command").unwrap()
            ..source.find("pub fn resolve_dist_dir").unwrap()];
        let legacy_arm = &dispatcher[dispatcher.find("\"set_host_secret\"").unwrap()..];
        let (names, answer) = legacy_arm.split_once("=>").unwrap();
        assert!(answer.trim_start().starts_with("Err(("));
        assert!(answer[..answer.find("format!").unwrap()].contains("StatusCode::NOT_IMPLEMENTED"));
        for command in ["set_host_secret", "delete_host_secret"] {
            let quoted = format!("\"{command}\"");
            assert!(names.contains(&quoted), "{command}");
            assert_eq!(dispatcher.matches(&quoted).count(), 1, "{command}");
            assert!(!dispatcher.contains(&format!("super::{command}(")), "{command}");
        }
    }

    #[tokio::test]
    async fn no_answer_of_the_frontend_may_be_framed() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("index.html"), "<!doctype html>app").unwrap();
        std::fs::write(dir.path().join("assets").join("app.js"), "console.log(1)").unwrap();
        let lookup = Frontend::Lookup(Arc::new(|path| {
            let (body, mime_type) = match path {
                "/index.html" => ("<!doctype html>app", "text/html"),
                "/assets/app.js" => ("console.log(1)", "text/javascript"),
                _ => return None,
            };
            Some(FrontendFile { bytes: body.into(), mime_type: mime_type.into() })
        }));
        let empty = Frontend::Lookup(Arc::new(|_| None));
        let client = reqwest::Client::new();

        for (source, frontend, page_status) in [
            ("folder", Frontend::Dir(dir.path().to_path_buf()), 200),
            ("lookup", lookup, 200),
            ("no files", empty, 404),
        ] {
            let router = frontend_router(frontend);
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                let _ = axum::serve(listener, router).await;
            });
            for (method, path, status) in [
                ("GET", "/", page_status),
                ("GET", "/index.html", page_status),
                ("GET", "/sessions/any-route", page_status),
                ("GET", "/assets/app.js", page_status),
                ("POST", "/", 405),
            ] {
                let answer = client
                    .request(method.parse().unwrap(), format!("{base}{path}"))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(answer.status().as_u16(), status, "{source}: {method} {path}");
                let sent = |name: &str| -> Vec<_> { answer.headers().get_all(name).iter().cloned().collect() };
                assert_eq!(sent("content-security-policy"), ["frame-ancestors 'none'"], "{source}: {method} {path}");
                assert_eq!(sent("x-frame-options"), ["DENY"], "{source}: {method} {path}");
            }
            server.abort();
        }
    }

    /// Every name on the list is a command, so renaming one does not quietly start compressing it.
    #[test]
    fn the_uncompressed_commands_exist() {
        let source = include_str!("web_server.rs");
        let dispatcher = &source[source.find("async fn dispatch_command").unwrap()..];
        for command in UNCOMPRESSED_COMMANDS {
            assert!(dispatcher.contains(&format!("\"{command}\" =>")), "{command}");
        }
    }

    #[tokio::test]
    async fn files_of_text_are_compressed_for_who_accepts_it_and_nothing_else_changes() {
        let script: String = (0..4000).map(|n| format!("export const value{n} = {n};\n")).collect();
        let files = [
            ("app.js", "text/javascript", script.clone()),
            ("tiny.js", "text/javascript", "export {};".to_string()),
            ("photo.png", "image/png", script.clone()),
            ("face.woff2", "font/woff2", script.clone()),
        ];
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("index.html"), "<!doctype html>app").unwrap();
        for (name, _, body) in &files {
            std::fs::write(dir.path().join("assets").join(name), body).unwrap();
        }
        let lookup = Arc::new(move |path: &str| {
            let (_, mime_type, body) = files.iter().find(|(name, ..)| path == format!("/assets/{name}"))?;
            Some(FrontendFile { bytes: body.clone().into(), mime_type: mime_type.to_string() })
        });
        let client = reqwest::Client::new();

        for source in ["folder", "lookup"] {
            let frontend = || match source {
                "folder" => Frontend::Dir(dir.path().to_path_buf()),
                _ => Frontend::Lookup(lookup.clone()),
            };
            let mut servers = Vec::new();
            let mut handles = Vec::new();
            // The second one reads its answers back, so what it sends is what a browser sees.
            for router in [
                frontend_router(frontend()),
                frontend_router(frontend()).layer(tower_http::decompression::DecompressionLayer::new()),
            ] {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                servers.push(format!("http://{}/assets", listener.local_addr().unwrap()));
                handles.push(tokio::spawn(async move { let _ = axum::serve(listener, router).await; }));
            }
            let ask = |method: &str, name: &str, headers: &[(&str, &str)]| {
                let mut request = client.request(method.parse().unwrap(), format!("{}/{name}", servers[0]));
                for (header, value) in headers {
                    request = request.header(*header, *value);
                }
                request.send()
            };
            let encoding = |answer: &reqwest::Response| {
                answer.headers().get("content-encoding").map(|v| v.to_str().unwrap().to_string())
            };

            // The win, by count: the script arrives in less than a fifth of its bytes.
            for (accepted, sent) in [("gzip, deflate", "gzip"), ("gzip, deflate, br, zstd", "br"), ("br;q=0, gzip", "gzip")] {
                let answer = ask("GET", "app.js", &[("accept-encoding", accepted)]).await.unwrap();
                assert_eq!(encoding(&answer).as_deref(), Some(sent), "{source}: {accepted}");
                assert_eq!(answer.headers()["vary"], "accept-encoding", "{source}: {accepted}");
                assert_eq!(answer.headers()["content-type"], "text/javascript", "{source}: {accepted}");
                assert_eq!(answer.headers()["cache-control"], static_cache_control("/assets/app.js"));
                // No browser may try to go on from the middle of a compressed file.
                assert!(answer.headers().get("accept-ranges").is_none(), "{source}: {accepted}");
                let bytes = answer.bytes().await.unwrap().len();
                assert!(bytes * 5 < script.len(), "{source}: {accepted} {bytes} of {}", script.len());
                let read = client.get(format!("{}/app.js", servers[1])).header("accept-encoding", sent);
                assert!(read.send().await.unwrap().text().await.unwrap() == script, "{source}: {sent}");
            }

            // Who does not ask gets the file as it is, and so does everybody for the rest.
            for (name, headers) in [
                ("app.js", &[][..]),
                ("app.js", &[("accept-encoding", "identity")][..]),
                ("app.js", &[("accept-encoding", "gzip;q=0, br;q=0")][..]),
                ("tiny.js", &[("accept-encoding", "gzip, br")][..]),
                ("photo.png", &[("accept-encoding", "gzip, br")][..]),
                ("face.woff2", &[("accept-encoding", "gzip, br")][..]),
            ] {
                let answer = ask("GET", name, headers).await.unwrap();
                assert_eq!(encoding(&answer), None, "{source}: {name} {headers:?}");
                assert_eq!(answer.headers()["vary"], "accept-encoding", "{source}: {name}");
                let whole = if name == "tiny.js" { "export {};" } else { &script };
                assert_eq!(answer.content_length(), Some(whole.len() as u64), "{source}: {name}");
                assert!(answer.text().await.unwrap() == whole, "{source}: {name} {headers:?}");
            }

            let head = ask("HEAD", "app.js", &[("accept-encoding", "gzip, br")]).await.unwrap();
            assert_eq!(head.status(), 200, "{source}");
            assert_eq!(head.headers()["vary"], "accept-encoding", "{source}");
            assert_eq!(head.bytes().await.unwrap().len(), 0, "{source}");

            if source == "folder" {
                let part = [("accept-encoding", "gzip, br"), ("range", "bytes=100-4099")];
                let answer = ask("GET", "app.js", &part).await.unwrap();
                assert_eq!(answer.status(), 206);
                assert_eq!(encoding(&answer), None);
                assert_eq!(answer.headers()["content-range"], format!("bytes 100-4099/{}", script.len()));
                assert_eq!(answer.bytes().await.unwrap(), script.as_bytes()[100..4100]);

                let first = ask("GET", "app.js", &[("accept-encoding", "gzip, br")]).await.unwrap();
                let changed = first.headers()["last-modified"].to_str().unwrap();
                let again = [("accept-encoding", "gzip, br"), ("if-modified-since", changed)];
                let answer = ask("GET", "app.js", &again).await.unwrap();
                assert_eq!(answer.status(), 304);
                assert_eq!(encoding(&answer), None);
                assert_eq!(answer.headers()["vary"], "accept-encoding");
                assert_eq!(answer.bytes().await.unwrap().len(), 0);
            }
            for handle in handles {
                handle.abort();
            }
        }
    }

    #[tokio::test]
    async fn looked_up_files_get_the_folder_rules_index_fallback_and_cache_headers() {
        let asked = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = Arc::clone(&asked);
        let router = frontend_router(Frontend::Lookup(Arc::new(move |path| {
            seen.lock().unwrap().push(path.to_string());
            let (body, mime_type) = match path {
                "/index.html" => ("<!doctype html>app", "text/html"),
                "/assets/app-AbC123.js" => ("console.log(1)", "text/javascript"),
                _ => return None,
            };
            Some(FrontendFile { bytes: body.into(), mime_type: mime_type.into() })
        })));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        let client = reqwest::Client::new();

        let asset = client.get(format!("http://{addr}/assets/app-AbC123.js")).send().await.unwrap();
        assert_eq!(asset.headers()["content-type"], "text/javascript");
        assert_eq!(asset.headers()["cache-control"], "public, max-age=31536000, immutable");
        assert_eq!(asset.text().await.unwrap(), "console.log(1)");

        for path in ["/", "/index.html", "/sessions/any-route", "/assets/gone.js"] {
            let page = client.get(format!("http://{addr}{path}")).send().await.unwrap();
            assert_eq!(page.status(), reqwest::StatusCode::OK, "{path}");
            assert_eq!(page.headers()["content-type"], "text/html", "{path}");
            assert_eq!(page.text().await.unwrap(), "<!doctype html>app", "{path}");
        }
        let page = client.get(format!("http://{addr}/")).send().await.unwrap();
        assert_eq!(page.headers()["cache-control"], "no-cache");
        let posted = client.post(format!("http://{addr}/")).send().await.unwrap();
        assert_eq!(posted.status(), reqwest::StatusCode::METHOD_NOT_ALLOWED);

        // A path that could leave the frontend's folder never reaches the lookup; the page
        // is served instead. (Written by hand: a client library tidies such a path first.)
        use tokio::io::AsyncReadExt;
        asked.lock().unwrap().clear();
        for path in ["/../secret.txt", "/assets/..\\..\\secret.txt", "/C:/secret.txt"] {
            let mut raw = tokio::net::TcpStream::connect(addr).await.unwrap();
            raw.write_all(format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n").as_bytes())
                .await
                .unwrap();
            let mut answer = String::new();
            raw.read_to_string(&mut answer).await.unwrap();
            assert!(answer.starts_with("HTTP/1.1 200"), "{path}: {answer}");
            assert!(answer.ends_with("<!doctype html>app"), "{path}: {answer}");
        }
        assert_eq!(*asked.lock().unwrap(), ["/index.html"; 3]);

        server.abort();
    }

    #[test]
    fn hashed_assets_are_kept_and_everything_else_is_rechecked() {
        assert_eq!(
            static_cache_control("/assets/index-AbC123.js"),
            "public, max-age=31536000, immutable"
        );
        for path in ["/", "/index.html", "/sw.js", "/manifest.webmanifest", "/sessions/any-route", "/assetsfoo.js"] {
            assert_eq!(static_cache_control(path), "no-cache", "{path}");
        }
    }

    #[test]
    fn upload_limiter_enforces_per_client_concurrency_and_rate_limits() {
        let limiter = Arc::new(ClientRateLimiter::new(2, 3, Duration::from_secs(60)));
        let t0 = Instant::now();

        let p1 = limiter.acquire("device:alpha", t0).unwrap();
        let p2 = limiter.acquire("device:alpha", t0 + Duration::from_secs(1)).unwrap();
        // 3rd simultaneous request from same client hits concurrency limit.
        assert_eq!(
            limiter.acquire("device:alpha", t0 + Duration::from_secs(2)).err(),
            Some(RateLimitError::TooManyConcurrent)
        );
        // Another client is tracked independently.
        let other = limiter.acquire("device:beta", t0 + Duration::from_secs(2)).unwrap();
        drop(other);

        // Dropping a permit frees the concurrency slot, allowing the 3rd request in the window.
        drop(p1);
        let p3 = limiter.acquire("device:alpha", t0 + Duration::from_secs(3)).unwrap();
        drop(p2);
        drop(p3);

        // 4th request within 60s hits the rate limit with a non-zero retry-after.
        match limiter.acquire("device:alpha", t0 + Duration::from_secs(10)).err() {
            Some(RateLimitError::RateExceeded { retry_after_secs }) => {
                assert!(retry_after_secs >= 50 && retry_after_secs <= 60, "{retry_after_secs}");
            }
            other => panic!("expected RateExceeded, got {other:?}"),
        }

        // Once the window elapses, requests succeed again.
        let p4 = limiter.acquire("device:alpha", t0 + Duration::from_secs(61)).unwrap();
        drop(p4);
    }

    #[test]
    fn ai_triggering_command_classification_matches_protected_routes() {
        for name in [
            "send_turn",
            "start_run",
            "generate_session_title",
            "create_job",
            "run_job_now",
        ] {
            assert!(is_ai_triggering_command(name, &json!({})), "{name}");
        }
        assert!(is_ai_triggering_command("voice_live", &json!({ "action": "session" })));
        assert!(is_ai_triggering_command("voice_live", &json!({ "action": " SESSION " })));
        for non_ai_action in ["status", "configure", "stop", ""] {
            assert!(
                !is_ai_triggering_command("voice_live", &json!({ "action": non_ai_action })),
                "voice_live {non_ai_action}"
            );
        }
        assert!(!is_ai_triggering_command("voice_live", &json!({})));
        for non_ai in ["get_app_bootstrap", "stop_run", "approve_run", "list_all_sessions"] {
            assert!(!is_ai_triggering_command(non_ai, &json!({})), "{non_ai}");
        }
    }
}
