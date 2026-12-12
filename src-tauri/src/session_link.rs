//! Conversations over a gateway's own session connection.
//!
//! A Hermes gateway serves two ways to run a turn. `POST /v1/runs` is the HTTP API: the client
//! owns every next turn, so when a background sub-agent or process finishes the gateway only
//! stores the result and waits. The session connection (`/api/ws`, protocol
//! `hermes-gateway-v1`, the one the gateway's own terminal and desktop clients use) makes the
//! gateway the owner: it runs the follow-up turn itself, with or without a client attached.
//!
//! For an agent whose gateway runs on this computer, Iris opens that connection with a ticket
//! from `hermes gateway attach --json` and runs the agent's own sessions over it. Everything
//! else (lists, stored history, bridge routes, remote gateways, sessions the HTTP API created)
//! stays on HTTP. The events of the connection are translated into the `iris://run-event`
//! frames the interface already reads, so a turn looks the same whichever way it ran.
//!
//! Rules of this module:
//! - The ticket is a credential. It is never logged, stored or put in an error.
//! - Only a loopback `ws://` address is dialed.
//! - A run's frames are held until the interface subscribes to the run, so nothing streamed
//!   between the gateway accepting a message and the interface showing it is lost.
//! - A turn the gateway started by itself (a finished sub-agent, a background process) or that
//!   another client started is announced with `iris://session-turn`.

use crate::config::{IrisConfig, SessionConnection};
use crate::deploy::is_local_base_url;
use crate::gateway::SseFrame;
use crate::{EventEmitter, RunStreamPayload};
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, oneshot};

/// WebSocket subprotocol of the gateway's session connection.
pub const PROTOCOL: &str = "hermes-gateway-v1";
/// Prefix of the run ids Iris gives turns of this connection (`adm_<admission id>`).
pub const RUN_PREFIX: &str = "adm_";
/// Session policy Iris creates sessions with: the gateway's terminal-client policy, the one it
/// documents for third-party clients.
const SESSION_SOURCE: &str = "tui";
/// `source` the HTTP session list reports for a session of this connection once it has run a
/// turn. Before that it reports the policy the session was created with.
pub const LOCAL_SOURCE: &str = "local";
/// Sources of the sessions this connection runs: the gateway's own (`local`), and the ones
/// its terminal and desktop clients create, which become `local` with their first turn.
/// Sessions of the HTTP API, of messaging platforms and of automation are not among them.
const LINK_SOURCES: [&str; 3] = [LOCAL_SOURCE, "tui", "gui"];

/// Whether a session with this `source` is run over the session connection.
pub fn is_link_source(source: Option<&str>) -> bool {
    source.is_some_and(|source| LINK_SOURCES.contains(&source.trim().to_ascii_lowercase().as_str()))
}
const CLIENT_NAME: &str = "iris";

const CALL_TIMEOUT: Duration = Duration::from_secs(30);
const SUBMIT_TIMEOUT: Duration = Duration::from_secs(180);
const ATTACH_TIMEOUT: Duration = Duration::from_secs(90);
const HEARTBEAT_EVERY: Duration = Duration::from_secs(15);
const HEARTBEAT_DEAD: Duration = Duration::from_secs(50);
/// After a failed attach the connection is not tried again for this long.
const RETRY_AFTER: Duration = Duration::from_secs(30);
const RECOVER_ATTEMPTS: u32 = 40;
#[cfg(not(test))]
const RECOVER_EVERY: Duration = Duration::from_secs(3);
#[cfg(test)]
const RECOVER_EVERY: Duration = Duration::from_millis(40);
const MAX_RUNS: usize = 120;
const MAX_HELD_FRAMES: usize = 5000;
const MAX_WATCHED: usize = 8;
const DETAIL_LIMIT: usize = 4000;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, thiserror::Error)]
pub enum LinkError {
    /// The session connection cannot be used right now; the caller may use the HTTP API.
    #[error("{0}")]
    Unavailable(String),
    /// The gateway answered the request with a refusal.
    #[error("The gateway refused the request ({reason}).")]
    Refused { reason: String, data: Value },
    #[error("The session connection to the gateway closed.")]
    Closed,
    #[error("The gateway did not answer in time ({0}).")]
    Timeout(String),
    #[error("{0}")]
    Other(String),
}

/// Where and how to dial: the answer of `hermes gateway attach --json`.
#[derive(Clone)]
pub struct AttachGrant {
    pub url: String,
    pub protocols: Vec<String>,
}

// The protocols hold the ticket, so a grant never prints them.
impl std::fmt::Debug for AttachGrant {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AttachGrant").field("url", &self.url).finish_non_exhaustive()
    }
}

/// The agent a connection is opened for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachTarget {
    pub profile: Option<String>,
    pub hermes_home: Option<String>,
}

type AttachFuture = Pin<Box<dyn Future<Output = Result<AttachGrant, String>> + Send>>;
pub type AttachFn = Arc<dyn Fn(AttachTarget) -> AttachFuture + Send + Sync>;

/// Reads the answer of `hermes gateway attach --json`. Refuses anything but a ready gateway
/// on a loopback `ws://` address that offers the session protocol with a ticket.
pub fn parse_attach(stdout: &str) -> Result<AttachGrant, String> {
    let start = stdout
        .find('{')
        .ok_or_else(|| "the Hermes command printed no attach answer".to_string())?;
    let value: Value = serde_json::from_str(stdout[start..].trim())
        .map_err(|_| "the attach answer of the Hermes command could not be read".to_string())?;
    let state = value.get("state").and_then(Value::as_str).unwrap_or("");
    if state != "ready" {
        let reason = value
            .get("reason_code")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(if state.is_empty() { "not ready" } else { state });
        return Err(format!("the gateway is not ready for a session connection ({reason})"));
    }
    let url = value
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let protocols: Vec<String> = value
        .get("protocols")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|p| p.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if loopback_ws_address(&url).is_none() {
        return Err("the gateway's session connection is not on this computer".to_string());
    }
    if protocols.len() < 2 || !protocols.iter().any(|p| p == PROTOCOL) {
        return Err("the gateway does not offer the session protocol Iris speaks".to_string());
    }
    Ok(AttachGrant { url, protocols })
}

/// `host:port` of a `ws://` URL on this computer, or `None` for anything else.
pub fn loopback_ws_address(url: &str) -> Option<String> {
    let rest = url.trim().strip_prefix("ws://")?;
    let authority = rest.split('/').next().unwrap_or("");
    let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
        let (host, tail) = bracketed.split_once(']')?;
        (host, tail.strip_prefix(':')?)
    } else {
        authority.rsplit_once(':')?
    };
    if !matches!(host, "127.0.0.1" | "localhost" | "::1") {
        return None;
    }
    let port: u16 = port.parse().ok()?;
    Some(if host == "::1" {
        format!("[::1]:{port}")
    } else {
        format!("{host}:{port}")
    })
}

/// Candidate paths of the Hermes command, most specific first.
fn hermes_candidates(hermes_home: Option<&str>) -> Vec<std::path::PathBuf> {
    let exe = if cfg!(windows) { "hermes.exe" } else { "hermes" };
    let mut out: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(explicit) = std::env::var("IRIS_HERMES_BIN") {
        if !explicit.trim().is_empty() {
            out.push(explicit.trim().into());
        }
    }
    let in_home = |home: &std::path::Path| home.join("hermes-agent").join(".hermes").join("bin").join(exe);
    if let Some(home) = hermes_home.map(str::trim).filter(|h| !h.is_empty()) {
        out.push(in_home(std::path::Path::new(home)));
    }
    out.push("hermes".into());
    if let Some(dirs) = directories::BaseDirs::new() {
        out.push(in_home(&dirs.home_dir().join(".hermes")));
        out.push(in_home(&dirs.data_local_dir().join("hermes")));
    }
    out
}

fn run_attach_command(target: &AttachTarget) -> Result<AttachGrant, String> {
    let mut last = "the Hermes command was not found on this computer".to_string();
    for candidate in hermes_candidates(target.hermes_home.as_deref()) {
        if candidate.components().count() > 1 && !candidate.is_file() {
            continue;
        }
        let mut cmd = std::process::Command::new(&candidate);
        if let Some(profile) = target.profile.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
            cmd.arg("-p").arg(profile);
        }
        cmd.args(["gateway", "attach", "--json"]);
        if let Some(home) = target.hermes_home.as_deref().map(str::trim).filter(|h| !h.is_empty()) {
            cmd.env("HERMES_HOME", home);
        }
        cmd.stdin(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        match cmd.output() {
            Ok(output) => {
                // The answer holds the ticket: it is parsed here and never passed on as text.
                let stdout = String::from_utf8_lossy(&output.stdout);
                return parse_attach(&stdout).map_err(|reason| {
                    if output.status.success() {
                        reason
                    } else {
                        format!("{reason}; `hermes gateway attach` ended with {}", output.status)
                    }
                });
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => last = format!("the Hermes command could not be started ({err})"),
        }
    }
    Err(last)
}

fn cli_attach() -> AttachFn {
    Arc::new(|target: AttachTarget| {
        Box::pin(async move {
            let work = tokio::task::spawn_blocking(move || run_attach_command(&target));
            match tokio::time::timeout(ATTACH_TIMEOUT, work).await {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => Err("the Hermes command stopped unexpectedly".to_string()),
                Err(_) => Err("the Hermes command did not answer in time".to_string()),
            }
        })
    })
}

// ---------------------------------------------------------------------------------------
// Event translation (pure)
// ---------------------------------------------------------------------------------------

fn cap(text: &str) -> String {
    if text.chars().count() <= DETAIL_LIMIT {
        return text.to_string();
    }
    let mut out: String = text.chars().take(DETAIL_LIMIT - 1).collect();
    out.push('…');
    out
}

fn text_of(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::Null) | None => None,
        Some(Value::String(_)) => None,
        Some(other) => Some(other.to_string()),
    }
}

/// Session-cumulative token counters, as a gateway reports them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counters {
    pub prompt: u64,
    pub output: u64,
    pub total: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

impl Counters {
    /// From a `session.usage` payload or a `session.stats` answer.
    pub fn from_payload(payload: &Value) -> Option<Self> {
        let num = |key: &str| payload.get(key).and_then(Value::as_u64);
        let prompt = num("prompt_tokens").or_else(|| num("input_tokens"))?;
        Some(Self {
            prompt,
            output: num("completion_tokens").or_else(|| num("output_tokens")).unwrap_or(0),
            total: num("total_tokens").unwrap_or(0),
            cache_read: num("cache_read_tokens").unwrap_or(0),
            cache_write: num("cache_write_tokens").unwrap_or(0),
        })
    }

    /// What one turn used: the counters now minus the counters when it began.
    pub fn since(&self, before: &Counters) -> Value {
        json!({
            "input_tokens": self.prompt.saturating_sub(before.prompt),
            "output_tokens": self.output.saturating_sub(before.output),
            "total_tokens": self.total.saturating_sub(before.total),
            "cache_read_tokens": self.cache_read.saturating_sub(before.cache_read),
            "cache_write_tokens": self.cache_write.saturating_sub(before.cache_write),
        })
    }
}

/// How a turn ended, from a `message.complete` payload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunEnd {
    Completed,
    Cancelled,
    Failed,
}

pub fn run_end(payload: &Value) -> RunEnd {
    let status = payload.get("status").and_then(Value::as_str).unwrap_or("");
    let outcome = payload.get("outcome").and_then(Value::as_str).unwrap_or("");
    if status == "interrupted" || matches!(outcome, "cancelled" | "interrupted") {
        RunEnd::Cancelled
    } else if status == "error" || matches!(outcome, "failed" | "error") {
        RunEnd::Failed
    } else {
        RunEnd::Completed
    }
}

/// Translates one event of the session connection into the data of an `iris://run-event`
/// frame (the vocabulary of `/v1/runs` events, which the interface already reads). `None` for
/// an event the interface has no use for. `message.complete` is built by the caller, which
/// knows the turn's usage.
pub fn translate_event(kind: &str, payload: &Value) -> Option<Value> {
    let get = |key: &str| payload.get(key);
    let s = |key: &str| get(key).and_then(Value::as_str).filter(|v| !v.is_empty());
    match kind {
        "message.start" => Some(json!({ "event": "run.started" })),
        "message.delta" => s("text").map(|text| json!({ "event": "message.delta", "delta": text })),
        "message.interim" => s("text").map(|text| {
            json!({
                "event": "message.interim",
                "text": text,
                "already_streamed": get("already_streamed").and_then(Value::as_bool).unwrap_or(false),
            })
        }),
        "reasoning.delta" => s("text").map(|text| json!({ "event": "reasoning.delta", "delta": text })),
        "reasoning.available" => s("text").map(|text| json!({ "event": "reasoning.available", "text": text })),
        "tool.start" => {
            let name = s("name").or_else(|| s("tool_name")).unwrap_or("tool");
            let preview = s("context")
                .map(str::to_string)
                .or_else(|| s("preview").map(str::to_string))
                .or_else(|| get("args").filter(|a| a.as_object().is_some_and(|m| !m.is_empty())).map(Value::to_string))
                .unwrap_or_default();
            Some(json!({
                "event": "tool.started",
                "tool": name,
                "tool_call_id": s("tool_id").or_else(|| s("tool_call_id")),
                "preview": cap(&preview),
            }))
        }
        "tool.complete" => {
            let name = s("name").or_else(|| s("tool_name")).unwrap_or("tool");
            let failed = get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let preview = s("result_text")
                .map(str::to_string)
                .or_else(|| text_of(get("result")))
                .or_else(|| s("summary").map(str::to_string))
                .unwrap_or_default();
            Some(json!({
                "event": if failed { "tool.failed" } else { "tool.completed" },
                "tool": name,
                "tool_call_id": s("tool_id").or_else(|| s("tool_call_id")),
                "duration": get("duration_s").and_then(Value::as_f64),
                "preview": cap(&preview),
            }))
        }
        "subagent.start" => Some(json!({
            "event": "subagent.start",
            "subagent_id": s("subagent_id"),
            "goal": s("goal").or_else(|| s("text")).map(cap),
        })),
        "subagent.complete" => Some(json!({
            "event": "subagent.complete",
            "subagent_id": s("subagent_id"),
            "summary": s("summary").or_else(|| s("text")).map(cap),
            "status": s("status"),
            "duration_seconds": get("duration_seconds").and_then(Value::as_f64),
        })),
        "approval.request" => Some(json!({
            "event": "approval.request",
            "request_id": s("prompt_id"),
            "execution_generation": get("execution_generation").and_then(Value::as_i64),
            "command": s("command"),
            "description": s("description"),
            "choices": get("choices").cloned().unwrap_or(Value::Null),
        })),
        "approval.settled" => Some(json!({ "event": "approval.responded", "request_id": s("prompt_id") })),
        "clarify.request" => Some(json!({
            "event": "clarify.request",
            "request_id": s("prompt_id"),
            "execution_generation": get("execution_generation").and_then(Value::as_i64),
            "question": s("question"),
            "choices": get("choices").cloned().unwrap_or(Value::Null),
            "multi_select": get("multi_select").and_then(Value::as_bool).unwrap_or(false),
            "timeout_s": get("timeout_s").and_then(Value::as_u64),
        })),
        "clarify.settled" => Some(json!({ "event": "clarify.settled", "request_id": s("prompt_id") })),
        _ => None,
    }
}

/// The terminal frame of a turn, from its `message.complete` payload.
pub fn terminal_frame(payload: &Value, usage: Option<Value>, model: Option<&str>, provider: Option<&str>) -> Value {
    let text = text_of(payload.get("text")).unwrap_or_default();
    match run_end(payload) {
        RunEnd::Completed => {
            let mut data = Map::new();
            data.insert("event".into(), json!("run.completed"));
            data.insert("output".into(), json!(text));
            if let Some(usage) = usage {
                data.insert("usage".into(), usage);
            }
            if model.is_some() || provider.is_some() {
                data.insert("runtime".into(), json!({ "model": model, "provider": provider }));
            }
            Value::Object(data)
        }
        RunEnd::Cancelled => json!({ "event": "run.cancelled" }),
        RunEnd::Failed => {
            let error = text_of(payload.get("error"))
                .or_else(|| text_of(payload.get("failure_reason")))
                .or_else(|| (!text.is_empty()).then_some(text))
                .unwrap_or_else(|| "The turn failed.".to_string());
            json!({ "event": "run.failed", "error": error })
        }
    }
}

pub fn run_id_of(admission_id: &str) -> String {
    format!("{RUN_PREFIX}{admission_id}")
}

/// The admission id inside a run id of this connection.
pub fn admission_of(run_id: &str) -> Option<&str> {
    run_id.strip_prefix(RUN_PREFIX).filter(|id| !id.is_empty())
}

fn unique_id(counter: &AtomicU64) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(nanos.to_le_bytes());
    hasher.update(counter.fetch_add(1, Ordering::Relaxed).to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.finalize().iter().take(16).map(|b| format!("{b:02x}")).collect()
}

// ---------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RunStatus {
    Queued,
    Running,
    Completed,
    Cancelled,
    Failed,
    Interrupted,
}

impl RunStatus {
    fn is_terminal(self) -> bool {
        !matches!(self, RunStatus::Queued | RunStatus::Running)
    }
    fn word(self) -> &'static str {
        match self {
            RunStatus::Queued => "queued",
            RunStatus::Running => "running",
            RunStatus::Completed => "completed",
            RunStatus::Cancelled => "cancelled",
            RunStatus::Failed => "failed",
            RunStatus::Interrupted => "interrupted",
        }
    }
}

struct RunTrack {
    session_id: String,
    status: RunStatus,
    output: Option<String>,
    error: Option<String>,
    usage: Option<Value>,
    model: Option<String>,
    /// Counters of the session when the turn began.
    baseline: Option<Counters>,
    /// The interface follows this run; until then its frames are held.
    subscribed: bool,
    held: VecDeque<RunStreamPayload>,
}

impl RunTrack {
    fn new(session_id: &str, status: RunStatus) -> Self {
        Self {
            session_id: session_id.to_string(),
            status,
            output: None,
            error: None,
            usage: None,
            model: None,
            baseline: None,
            subscribed: false,
            held: VecDeque::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Prompt {
    kind: String,
    generation: i64,
    admission: Option<String>,
}

#[derive(Default)]
struct SessionTrack {
    /// The connection this subscription belongs to.
    conn: u64,
    replay_epoch: Option<String>,
    last_seq: i64,
    generation: i64,
    revision: i64,
    running: bool,
    model: Option<String>,
    provider: Option<String>,
    effort: Option<String>,
    counters: Option<Counters>,
    provider_seen: Option<String>,
    prompts: HashMap<String, Prompt>,
    /// The admission whose turn is running.
    active: Option<String>,
    /// Messages sent whose admission is not known yet.
    expecting: u32,
}

#[derive(Default)]
struct LinkState {
    sessions: HashMap<String, SessionTrack>,
    runs: HashMap<String, RunTrack>,
    run_order: VecDeque<String>,
    watched: VecDeque<String>,
    unavailable: Option<(Instant, String)>,
    sources: Vec<String>,
    capabilities: Vec<String>,
    create_parameters: Vec<String>,
    connected: bool,
    recovering: bool,
}

impl LinkState {
    fn add_run(&mut self, admission: &str, run: RunTrack) {
        if !self.runs.contains_key(admission) {
            self.run_order.push_back(admission.to_string());
        }
        self.runs.insert(admission.to_string(), run);
        while self.run_order.len() > MAX_RUNS {
            let Some(position) = self
                .run_order
                .iter()
                .position(|id| self.runs.get(id).is_none_or(|r| r.status.is_terminal()))
            else {
                break;
            };
            if let Some(old) = self.run_order.remove(position) {
                self.runs.remove(&old);
            }
        }
    }
}

struct Conn {
    id: u64,
    tx: mpsc::UnboundedSender<String>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, LinkError>>>>,
    next: AtomicU64,
    alive: AtomicBool,
    last_inbound: Mutex<Instant>,
}

impl Conn {
    async fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, LinkError> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(LinkError::Closed);
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        if let Ok(mut pending) = self.pending.lock() {
            pending.insert(id, tx);
        }
        let frame = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string();
        if self.tx.send(frame).is_err() {
            self.forget(id);
            return Err(LinkError::Closed);
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Err(LinkError::Closed),
            Err(_) => {
                self.forget(id);
                Err(LinkError::Timeout(method.to_string()))
            }
        }
    }

    fn forget(&self, id: u64) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&id);
        }
    }

    fn fail_all(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let waiting: Vec<_> = self
            .pending
            .lock()
            .map(|mut p| p.drain().map(|(_, tx)| tx).collect())
            .unwrap_or_default();
        for tx in waiting {
            let _ = tx.send(Err(LinkError::Closed));
        }
    }
}

fn rpc_error(error: &Value) -> LinkError {
    let data = error.get("data").cloned().unwrap_or(Value::Null);
    let reason = data
        .get("reason")
        .and_then(Value::as_str)
        .or_else(|| error.get("message").and_then(Value::as_str))
        .unwrap_or("request refused")
        .to_string();
    LinkError::Refused { reason, data }
}

/// A turn the interface did not start, announced with `iris://session-turn`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionTurn {
    pub agent_id: String,
    pub session_id: String,
    pub run_id: String,
    /// `automation`: the gateway started it (a finished sub-agent, a background process).
    /// `external`: another client started it, or it was already running when Iris attached.
    pub origin: String,
    pub display_kind: Option<String>,
    pub display_text: Option<String>,
    pub text: Option<String>,
    /// The turn was already under way when Iris attached; what came before is in the history.
    pub in_progress: bool,
}

/// A model choice of a session: model, provider and reasoning effort.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ModelPick {
    pub model: String,
    pub provider: Option<String>,
    pub effort: Option<String>,
}

/// A picture sent with a message.
pub struct OutgoingImage {
    pub name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

/// What Settings shows for one agent.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinkStatus {
    pub agent_id: String,
    /// `session`: conversations run over the session connection. `api`: over the HTTP API.
    pub mode: String,
    /// `connected`, `idle` (not opened yet), `unavailable` or `off`.
    pub state: String,
    pub detail: Option<String>,
}

pub struct AgentLink {
    agent_id: String,
    target: AttachTarget,
    emitter: EventEmitter,
    attach: AttachFn,
    version: String,
    conn: tokio::sync::Mutex<Option<Arc<Conn>>>,
    /// One subscribe or model change at a time.
    ops: tokio::sync::Mutex<()>,
    state: Mutex<LinkState>,
    ids: AtomicU64,
    conn_ids: AtomicU64,
}

enum Out {
    Frame(RunStreamPayload),
    Turn(SessionTurn),
}

impl AgentLink {
    fn new(agent_id: &str, target: AttachTarget, emitter: EventEmitter, attach: AttachFn) -> Self {
        Self {
            agent_id: agent_id.to_string(),
            target,
            emitter,
            attach,
            version: env!("CARGO_PKG_VERSION").to_string(),
            conn: tokio::sync::Mutex::new(None),
            ops: tokio::sync::Mutex::new(()),
            state: Mutex::new(LinkState::default()),
            ids: AtomicU64::new(1),
            conn_ids: AtomicU64::new(1),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, LinkState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn frame(&self, run_id: &str, seq: Option<i64>, data: Value) -> RunStreamPayload {
        RunStreamPayload {
            agent_id: self.agent_id.clone(),
            run_id: run_id.to_string(),
            kind: "frame".to_string(),
            frame: Some(SseFrame {
                event: data.get("event").and_then(Value::as_str).map(str::to_string),
                id: seq.map(|s| s.to_string()),
                data: data.to_string(),
                json: Some(data),
            }),
            error: None,
        }
    }

    fn send_out(&self, out: Vec<Out>) {
        for item in out {
            match item {
                Out::Frame(payload) => self.emitter.emit("iris://run-event", &payload),
                Out::Turn(turn) => self.emitter.emit("iris://session-turn", &turn),
            }
        }
    }

    /// Queues a frame for a run: sent now when the interface follows the run, held otherwise.
    fn deliver(state: &mut LinkState, admission: &str, payload: RunStreamPayload, out: &mut Vec<Out>) {
        let Some(run) = state.runs.get_mut(admission) else {
            return;
        };
        if run.subscribed {
            out.push(Out::Frame(payload));
        } else if run.held.len() < MAX_HELD_FRAMES {
            run.held.push_back(payload);
        }
    }

    // --- connection -------------------------------------------------------------------

    async fn connection(self: &Arc<Self>) -> Result<Arc<Conn>, LinkError> {
        let mut slot = self.conn.lock().await;
        if let Some(conn) = slot.as_ref() {
            if conn.alive.load(Ordering::SeqCst) {
                return Ok(Arc::clone(conn));
            }
        }
        if let Some((until, reason)) = self.lock().unavailable.clone() {
            if Instant::now() < until {
                return Err(LinkError::Unavailable(reason));
            }
        }
        match self.dial().await {
            Ok(conn) => {
                *slot = Some(Arc::clone(&conn));
                let mut state = self.lock();
                state.unavailable = None;
                state.connected = true;
                Ok(conn)
            }
            Err(err) => {
                *slot = None;
                let reason = match &err {
                    LinkError::Unavailable(reason) => reason.clone(),
                    other => other.to_string(),
                };
                let mut state = self.lock();
                state.connected = false;
                state.unavailable = Some((Instant::now() + RETRY_AFTER, reason.clone()));
                Err(LinkError::Unavailable(reason))
            }
        }
    }

    async fn dial(self: &Arc<Self>) -> Result<Arc<Conn>, LinkError> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        use tokio_tungstenite::tungstenite::http::HeaderValue;
        use tokio_tungstenite::tungstenite::Message;

        let grant = (self.attach)(self.target.clone())
            .await
            .map_err(LinkError::Unavailable)?;
        let address = loopback_ws_address(&grant.url)
            .ok_or_else(|| LinkError::Unavailable("the gateway's session connection is not on this computer".into()))?;
        let stream = tokio::time::timeout(Duration::from_secs(8), tokio::net::TcpStream::connect(&address))
            .await
            .map_err(|_| LinkError::Unavailable("the gateway's session connection did not answer".into()))?
            .map_err(|e| LinkError::Unavailable(format!("the gateway's session connection could not be reached ({e})")))?;
        let _ = stream.set_nodelay(true);
        let mut request = grant
            .url
            .as_str()
            .into_client_request()
            .map_err(|_| LinkError::Unavailable("the gateway's session address could not be read".into()))?;
        let offered = HeaderValue::from_str(&grant.protocols.join(", "))
            .map_err(|_| LinkError::Unavailable("the gateway's session ticket could not be used".into()))?;
        request.headers_mut().insert("Sec-WebSocket-Protocol", offered);
        let (socket, response) = tokio::time::timeout(
            Duration::from_secs(10),
            tokio_tungstenite::client_async_with_config(request, stream, None),
        )
        .await
        .map_err(|_| LinkError::Unavailable("the gateway did not accept the session connection in time".into()))?
        .map_err(|_| LinkError::Unavailable("the gateway refused the session connection".into()))?;
        let chosen = response
            .headers()
            .get("Sec-WebSocket-Protocol")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if chosen != PROTOCOL {
            return Err(LinkError::Unavailable("the gateway does not speak the session protocol Iris speaks".into()));
        }

        let (mut sink, mut source) = socket.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let conn = Arc::new(Conn {
            id: self.conn_ids.fetch_add(1, Ordering::SeqCst),
            tx,
            pending: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            alive: AtomicBool::new(true),
            last_inbound: Mutex::new(Instant::now()),
        });

        tokio::spawn(async move {
            while let Some(text) = rx.recv().await {
                if sink.send(Message::text(text)).await.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });

        let reader_conn = Arc::clone(&conn);
        let reader_link = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(message) = source.next().await {
                let text = match message {
                    Ok(Message::Text(text)) => text.as_str().to_string(),
                    Ok(Message::Close(_)) | Err(_) => break,
                    Ok(_) => continue,
                };
                if let Ok(mut at) = reader_conn.last_inbound.lock() {
                    *at = Instant::now();
                }
                let Ok(frame) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                reader_link.on_frame(&reader_conn, frame);
            }
            reader_conn.fail_all();
            reader_link.on_disconnect(reader_conn.id);
        });

        let beat = Arc::clone(&conn);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(HEARTBEAT_EVERY).await;
                if !beat.alive.load(Ordering::SeqCst) {
                    break;
                }
                let silent = beat.last_inbound.lock().map(|at| at.elapsed()).unwrap_or_default();
                if silent > HEARTBEAT_DEAD {
                    // Nothing for too long: the socket is dead without having said so.
                    beat.fail_all();
                    let _ = beat.tx.send(String::new());
                    break;
                }
                let ping = Arc::clone(&beat);
                tokio::spawn(async move {
                    let _ = ping.call("gateway.ping", json!({}), Duration::from_secs(20)).await;
                });
            }
        });

        let described = conn.call("runtime.describe", json!({}), CALL_TIMEOUT).await;
        let describe = match described {
            Ok(value) => value,
            Err(err) => {
                conn.fail_all();
                return Err(LinkError::Unavailable(format!("the gateway did not describe its session connection ({err})")));
            }
        };
        let list = |value: Option<&Value>| -> Vec<String> {
            value
                .and_then(Value::as_array)
                .map(|items| items.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default()
        };
        let sources = list(describe.pointer("/session_create/sources"));
        let parameters = list(describe.pointer("/session_create/parameters"));
        let capabilities = list(describe.get("capabilities"));
        if !sources.iter().any(|s| s == SESSION_SOURCE) {
            conn.fail_all();
            return Err(LinkError::Unavailable("this gateway does not offer sessions to other clients".into()));
        }
        if capabilities.iter().any(|c| c == "client-identity-v1") {
            // A label for attribution only; an older gateway refuses it and nothing depends on it.
            let label = json!({ "client": { "name": CLIENT_NAME, "version": self.version, "kind": "desktop" } });
            let _ = conn.call("client.capabilities", label, Duration::from_secs(10)).await;
        }
        {
            let mut state = self.lock();
            state.sources = sources;
            state.create_parameters = parameters;
            state.capabilities = capabilities;
        }
        Ok(conn)
    }

    fn on_frame(self: &Arc<Self>, conn: &Arc<Conn>, frame: Value) {
        let method = frame.get("method").and_then(Value::as_str);
        match (method, frame.get("id")) {
            (None, Some(id)) => {
                let Some(id) = id.as_u64() else { return };
                let waiter = conn.pending.lock().ok().and_then(|mut p| p.remove(&id));
                if let Some(tx) = waiter {
                    let answer = match frame.get("error") {
                        Some(error) if !error.is_null() => Err(rpc_error(error)),
                        _ => Ok(frame.get("result").cloned().unwrap_or(Value::Null)),
                    };
                    let _ = tx.send(answer);
                }
            }
            (Some("event"), _) => {
                if let Some(params) = frame.get("params") {
                    let out = self.on_event(conn.id, params, false);
                    self.send_out(out);
                }
            }
            (Some(_), Some(id)) if !id.is_null() => {
                // A question to the client that Iris did not offer to answer: decline, so the
                // gateway does not wait for it.
                let refusal = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "not supported by this client" } });
                let _ = conn.tx.send(refusal.to_string());
            }
            _ => {}
        }
    }

    /// Applies one event of the connection. `replay` marks events read back after a gap.
    fn on_event(&self, conn_id: u64, params: &Value, replay: bool) -> Vec<Out> {
        let mut out = Vec::new();
        let Some(kind) = params.get("type").and_then(Value::as_str) else {
            return out;
        };
        let Some(session_id) = params.get("session_id").and_then(Value::as_str) else {
            return out;
        };
        let null = Value::Null;
        let payload = params.get("payload").unwrap_or(&null);
        let seq = params.get("seq").and_then(Value::as_i64);
        let admission = params
            .get("admission_id")
            .and_then(Value::as_str)
            .or_else(|| payload.get("admission_id").and_then(Value::as_str))
            .map(str::to_string);

        let mut guard = self.lock();
        let state = &mut *guard;
        let Some(track) = state.sessions.get_mut(session_id) else {
            return out;
        };
        if track.conn != conn_id && !replay {
            return out;
        }
        if let Some(seq) = seq {
            if seq <= track.last_seq {
                return out;
            }
            track.last_seq = seq;
        }
        if let Some(generation) = params.get("execution_generation").and_then(Value::as_i64) {
            track.generation = track.generation.max(generation);
        }
        match kind {
            "session.info" => {
                if let Some(running) = payload.get("running").and_then(Value::as_bool) {
                    track.running = running;
                }
                if let Some(model) = payload.get("model").and_then(Value::as_str) {
                    track.model = Some(model.to_string());
                }
            }
            "session.usage" => {
                if let Some(counters) = Counters::from_payload(payload) {
                    track.counters = Some(counters);
                }
                if let Some(provider) = payload.get("provider").and_then(Value::as_str) {
                    track.provider_seen = Some(provider.to_string());
                }
            }
            "session.updated" => {
                if let Some(revision) = payload.get("revision").and_then(Value::as_i64) {
                    track.revision = track.revision.max(revision);
                }
            }
            _ => {}
        }

        let admission = match admission {
            Some(admission) => admission,
            None => {
                // A failure outside any turn ends the turn that was running, if there was one.
                if kind == "error" {
                    if let Some(active) = track.active.take() {
                        let message = text_of(payload.get("message")).unwrap_or_else(|| "The session reported an error.".into());
                        if let Some(run) = state.runs.get_mut(&active) {
                            if !run.status.is_terminal() {
                                run.status = RunStatus::Failed;
                                run.error = Some(message.clone());
                                let frame = self.frame(&run_id_of(&active), None, json!({ "event": "run.failed", "error": message }));
                                Self::deliver(state, &active, frame, &mut out);
                            }
                        }
                    }
                }
                return out;
            }
        };
        let run_id = run_id_of(&admission);

        if !state.runs.contains_key(&admission) {
            let is_turn_event = matches!(
                kind,
                "message.start" | "message.delta" | "message.interim" | "reasoning.delta" | "reasoning.available"
                    | "tool.start" | "tool.complete" | "approval.request" | "clarify.request"
            );
            if !is_turn_event {
                return out;
            }
            let automation = payload.get("display_kind").and_then(Value::as_str).is_some();
            let mut run = RunTrack::new(session_id, RunStatus::Running);
            run.baseline = track.counters;
            if !automation && track.expecting > 0 && kind == "message.start" {
                // The turn of a message Iris just sent, seen before its receipt: no announcement.
                track.expecting -= 1;
                state.add_run(&admission, run);
            } else {
                state.add_run(&admission, run);
                out.push(Out::Turn(SessionTurn {
                    agent_id: self.agent_id.clone(),
                    session_id: session_id.to_string(),
                    run_id: run_id.clone(),
                    origin: if automation { "automation" } else { "external" }.to_string(),
                    display_kind: payload.get("display_kind").and_then(Value::as_str).map(str::to_string),
                    display_text: payload.get("display_text").and_then(Value::as_str).map(str::to_string),
                    text: payload.get("text").and_then(Value::as_str).map(cap),
                    in_progress: kind != "message.start",
                }));
            }
        }
        let Some(track) = state.sessions.get_mut(session_id) else {
            return out;
        };

        let data = match kind {
            "message.start" => {
                track.active = Some(admission.clone());
                track.running = true;
                let baseline = track.counters;
                if let Some(run) = state.runs.get_mut(&admission) {
                    if !run.status.is_terminal() {
                        run.status = RunStatus::Running;
                    }
                    run.baseline = run.baseline.or(baseline);
                }
                translate_event(kind, payload)
            }
            "message.complete" => {
                if track.active.as_deref() == Some(admission.as_str()) {
                    track.active = None;
                }
                track.prompts.retain(|_, p| p.admission.as_deref() != Some(admission.as_str()));
                let usage_model = payload.pointer("/usage/model").and_then(Value::as_str).map(str::to_string);
                let now = track.counters;
                let provider = track.provider_seen.clone();
                let Some(run) = state.runs.get_mut(&admission) else {
                    return out;
                };
                if run.status.is_terminal() {
                    return out;
                }
                let usage = match (now, run.baseline) {
                    (Some(now), Some(before)) => Some(now.since(&before)),
                    _ => None,
                };
                run.model = usage_model.clone().or(run.model.take());
                run.usage = usage.clone();
                run.status = match run_end(payload) {
                    RunEnd::Completed => RunStatus::Completed,
                    RunEnd::Cancelled => RunStatus::Cancelled,
                    RunEnd::Failed => RunStatus::Failed,
                };
                let frame = terminal_frame(payload, usage, usage_model.as_deref(), provider.as_deref());
                run.output = frame.get("output").and_then(Value::as_str).map(str::to_string);
                run.error = frame.get("error").and_then(Value::as_str).map(str::to_string);
                Some(frame)
            }
            "approval.request" | "clarify.request" => {
                if let Some(prompt_id) = payload.get("prompt_id").and_then(Value::as_str) {
                    track.prompts.insert(
                        prompt_id.to_string(),
                        Prompt {
                            kind: if kind == "approval.request" { "approval" } else { "clarify" }.to_string(),
                            generation: payload
                                .get("execution_generation")
                                .and_then(Value::as_i64)
                                .unwrap_or(track.generation),
                            admission: Some(admission.clone()),
                        },
                    );
                }
                translate_event(kind, payload)
            }
            "approval.settled" | "clarify.settled" => {
                if let Some(prompt_id) = payload.get("prompt_id").and_then(Value::as_str) {
                    track.prompts.remove(prompt_id);
                }
                translate_event(kind, payload)
            }
            _ => translate_event(kind, payload),
        };
        if let Some(data) = data {
            let frame = self.frame(&run_id, seq, data);
            Self::deliver(state, &admission, frame, &mut out);
        }
        out
    }

    fn on_disconnect(self: &Arc<Self>, conn_id: u64) {
        let needs_recovery = {
            let mut state = self.lock();
            state.connected = false;
            for track in state.sessions.values_mut() {
                if track.conn == conn_id {
                    // The subscription died with the socket.
                    track.conn = 0;
                    track.expecting = 0;
                }
            }
            let busy = state.runs.values().any(|r| !r.status.is_terminal()) || !state.watched.is_empty();
            if busy && !state.recovering {
                state.recovering = true;
                true
            } else {
                false
            }
        };
        if needs_recovery {
            let link = Arc::clone(self);
            tokio::spawn(async move { link.recover().await });
        }
    }

    /// After a lost connection: dial again, attach to what was being followed and bring every
    /// unfinished run up to date. Gives up after a while and tells the interface.
    async fn recover(self: Arc<Self>) {
        let mut connected = false;
        for _ in 0..RECOVER_ATTEMPTS {
            tokio::time::sleep(RECOVER_EVERY).await;
            // A failed attach sets a retry pause meant for callers; recovery keeps its own pace.
            self.lock().unavailable = None;
            if self.connection().await.is_ok() {
                connected = true;
                break;
            }
        }
        let (unfinished, watched): (Vec<(String, String)>, Vec<String>) = {
            let mut state = self.lock();
            state.recovering = false;
            (
                state
                    .runs
                    .iter()
                    .filter(|(_, r)| !r.status.is_terminal())
                    .map(|(admission, r)| (admission.clone(), r.session_id.clone()))
                    .collect(),
                state.watched.iter().cloned().collect(),
            )
        };
        if !connected {
            let out: Vec<Out> = unfinished
                .iter()
                .map(|(admission, _)| {
                    Out::Frame(RunStreamPayload {
                        agent_id: self.agent_id.clone(),
                        run_id: run_id_of(admission),
                        kind: "error".to_string(),
                        frame: None,
                        error: Some("The session connection to the gateway was lost.".to_string()),
                    })
                })
                .collect();
            self.send_out(out);
            return;
        }
        for (admission, _) in &unfinished {
            let _ = self.reconcile(admission).await;
        }
        for session_id in watched {
            let _ = self.attach_session(&session_id).await;
        }
    }

    // --- sessions ---------------------------------------------------------------------

    fn apply_snapshot(&self, conn_id: u64, session_id: &str, snapshot: &Value) -> Vec<Out> {
        let mut out = Vec::new();
        let mut guard = self.lock();
        let state = &mut *guard;
        let track = state.sessions.entry(session_id.to_string()).or_default();
        let int = |key: &str| snapshot.get(key).and_then(Value::as_i64);
        let info = |key: &str| {
            snapshot
                .pointer(&format!("/info/{key}"))
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        };
        let fresh = track.conn != conn_id;
        track.conn = conn_id;
        track.replay_epoch = snapshot.get("replay_epoch").and_then(Value::as_str).map(str::to_string);
        if fresh {
            track.last_seq = track.last_seq.max(int("last_sequence").unwrap_or(0));
        }
        track.generation = track.generation.max(int("execution_generation").unwrap_or(0));
        track.revision = track.revision.max(int("revision").unwrap_or(0));
        track.running = snapshot.get("running").and_then(Value::as_bool).unwrap_or(false);
        track.model = info("model").or(track.model.take());
        track.provider = info("provider").or(track.provider.take());
        track.effort = info("reasoning_effort").or(track.effort.take());
        if let Some(counters) = snapshot.pointer("/info/usage").and_then(Counters::from_payload) {
            track.counters = Some(counters);
        }

        let pending = snapshot.get("pending").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut started: Option<String> = None;
        for row in &pending {
            let (Some(admission), Some(status)) = (
                row.get("admission_id").and_then(Value::as_str),
                row.get("status").and_then(Value::as_str),
            ) else {
                continue;
            };
            if status == "started" {
                started = Some(admission.to_string());
            }
        }
        if let Some(admission) = &started {
            track.active = Some(admission.clone());
            if !state.runs.contains_key(admission) {
                let mut run = RunTrack::new(session_id, RunStatus::Running);
                run.baseline = None;
                state.add_run(admission, run);
                out.push(Out::Turn(SessionTurn {
                    agent_id: self.agent_id.clone(),
                    session_id: session_id.to_string(),
                    run_id: run_id_of(admission),
                    origin: "external".to_string(),
                    display_kind: None,
                    display_text: None,
                    text: None,
                    in_progress: true,
                }));
            }
        }
        // Questions still open on the running turn.
        let prompts = snapshot.get("prompts").and_then(Value::as_array).cloned().unwrap_or_default();
        if let Some(admission) = &started {
            for prompt in &prompts {
                let kind = match prompt.get("kind").and_then(Value::as_str) {
                    Some("approval") => "approval.request",
                    Some("clarify") => "clarify.request",
                    _ => continue,
                };
                let Some(prompt_id) = prompt.get("prompt_id").and_then(Value::as_str) else {
                    continue;
                };
                let known = state
                    .sessions
                    .get(session_id)
                    .is_some_and(|t| t.prompts.contains_key(prompt_id));
                if known {
                    continue;
                }
                if let Some(track) = state.sessions.get_mut(session_id) {
                    track.prompts.insert(
                        prompt_id.to_string(),
                        Prompt {
                            kind: kind.trim_end_matches(".request").to_string(),
                            generation: prompt
                                .get("execution_generation")
                                .and_then(Value::as_i64)
                                .unwrap_or(track.generation),
                            admission: Some(admission.clone()),
                        },
                    );
                }
                if let Some(data) = translate_event(kind, prompt) {
                    let frame = self.frame(&run_id_of(admission), None, data);
                    Self::deliver(state, admission, frame, &mut out);
                }
            }
        }
        out
    }

    /// Subscribes this connection to a session (once per connection) and returns its snapshot
    /// when a new subscription was made.
    async fn attach_session(self: &Arc<Self>, session_id: &str) -> Result<Option<Value>, LinkError> {
        let conn = self.connection().await?;
        let _op = self.ops.lock().await;
        if self.lock().sessions.get(session_id).is_some_and(|t| t.conn == conn.id) {
            return Ok(None);
        }
        let snapshot = conn
            .call("session.resume", json!({ "session_id": session_id, "omit_messages": true }), CALL_TIMEOUT)
            .await?;
        let out = self.apply_snapshot(conn.id, session_id, &snapshot);
        self.send_out(out);
        self.settle_lost_turns(&conn, session_id, &snapshot).await;
        Ok(Some(snapshot))
    }

    /// A turn that was running when the gateway restarted is lost: it is never replayed, and it
    /// holds the session's queue until a client acknowledges it. Iris ends its run and does so.
    async fn settle_lost_turns(&self, conn: &Arc<Conn>, session_id: &str, snapshot: &Value) {
        let pending = snapshot.get("pending").and_then(Value::as_array).cloned().unwrap_or_default();
        for row in pending {
            if row.get("status").and_then(Value::as_str) != Some("unknown") {
                continue;
            }
            let Some(admission) = row.get("admission_id").and_then(Value::as_str) else {
                continue;
            };
            let generation = row
                .get("execution_generation")
                .and_then(Value::as_i64)
                .or_else(|| snapshot.get("execution_generation").and_then(Value::as_i64))
                .unwrap_or(0);
            let mut out = Vec::new();
            {
                let mut guard = self.lock();
                let state = &mut *guard;
                if let Some(run) = state.runs.get_mut(admission) {
                    if !run.status.is_terminal() {
                        run.status = RunStatus::Interrupted;
                        let message = "The gateway restarted while this turn was running.";
                        run.error = Some(message.to_string());
                        let frame = self.frame(&run_id_of(admission), None, json!({ "event": "run.interrupted", "error": message }));
                        Self::deliver(state, admission, frame, &mut out);
                    }
                }
            }
            self.send_out(out);
            let _ = conn
                .call(
                    "prompt.resolve_unknown",
                    json!({ "session_id": session_id, "admission_id": admission, "execution_generation": generation }),
                    CALL_TIMEOUT,
                )
                .await;
        }
    }

    /// Follows a session the user has in view, so a turn the gateway starts in it shows live.
    pub async fn watch(self: &Arc<Self>, session_id: Option<&str>) -> Result<(), LinkError> {
        let Some(session_id) = session_id else {
            self.connection().await?;
            return Ok(());
        };
        {
            let mut state = self.lock();
            state.watched.retain(|id| id != session_id);
            state.watched.push_back(session_id.to_string());
            while state.watched.len() > MAX_WATCHED {
                state.watched.pop_front();
            }
        }
        self.attach_session(session_id).await.map(|_| ())
    }

    /// Creates a session and returns its id.
    pub async fn create_session(
        self: &Arc<Self>,
        cwd: Option<&str>,
        title: Option<&str>,
        pick: Option<&ModelPick>,
    ) -> Result<String, LinkError> {
        let conn = self.connection().await?;
        let offers = |name: &str| self.lock().create_parameters.iter().any(|p| p == name);
        let mut params = Map::new();
        params.insert("request_id".into(), json!(unique_id(&self.ids)));
        params.insert("source".into(), json!(SESSION_SOURCE));
        if let Some(cwd) = cwd.map(str::trim).filter(|c| !c.is_empty()) {
            params.insert("cwd".into(), json!(cwd));
        }
        if let Some(title) = title.map(str::trim).filter(|t| !t.is_empty()) {
            if offers("title") {
                params.insert("title".into(), json!(title));
            }
        }
        if let Some(pick) = pick {
            params.insert("model".into(), json!(pick.model));
            if let Some(provider) = pick.provider.as_deref() {
                params.insert("provider".into(), json!(provider));
            }
            if let Some(effort) = pick.effort.as_deref() {
                if offers("reasoning") {
                    params.insert("reasoning".into(), json!(effort));
                }
            }
        }
        if offers("client") {
            params.insert("client".into(), json!({ "name": CLIENT_NAME, "version": self.version }));
        }
        let snapshot = conn.call("session.create", Value::Object(params), CALL_TIMEOUT).await?;
        let session_id = snapshot
            .get("stored_session_id")
            .or_else(|| snapshot.get("session_id"))
            .and_then(Value::as_str)
            .ok_or_else(|| LinkError::Other("The gateway created a session without an id.".into()))?
            .to_string();
        let out = self.apply_snapshot(conn.id, &session_id, &snapshot);
        self.send_out(out);
        Ok(session_id)
    }

    /// Makes `pick` the session's own model, so every turn of the session runs on it, also the
    /// ones the gateway starts by itself.
    pub async fn set_model(self: &Arc<Self>, session_id: &str, pick: &ModelPick) -> Result<(), LinkError> {
        self.attach_session(session_id).await?;
        let conn = self.connection().await?;
        let _op = self.ops.lock().await;
        let mut payload = Map::new();
        payload.insert("model".into(), json!(pick.model));
        if let Some(provider) = pick.provider.as_deref() {
            payload.insert("provider".into(), json!(provider));
        }
        if let Some(effort) = pick.effort.as_deref() {
            payload.insert("reasoning".into(), json!(effort));
        }
        let (mut revision, mut generation) = {
            let state = self.lock();
            let track = state.sessions.get(session_id);
            (track.map_or(0, |t| t.revision), track.map_or(0, |t| t.generation))
        };
        let mut confirm: Option<String> = None;
        for _ in 0..4 {
            let mut body = payload.clone();
            if let Some(token) = confirm.as_deref() {
                body.insert("confirm".into(), json!(token));
            }
            let params = json!({
                "session_id": session_id,
                "request_id": unique_id(&self.ids),
                "expected_revision": revision,
                "expected_generation": generation,
                "operation": "model",
                "payload": body,
            });
            match conn.call("session.mutate", params, CALL_TIMEOUT).await {
                Ok(answer) => {
                    if answer.get("status").and_then(Value::as_str) == Some("confirmation_required") {
                        // The user already chose this model in Iris: that is the confirmation.
                        if let Some(token) = answer.get("confirm").and_then(Value::as_str) {
                            confirm = Some(token.to_string());
                            continue;
                        }
                    }
                    let mut state = self.lock();
                    if let Some(track) = state.sessions.get_mut(session_id) {
                        if let Some(r) = answer.get("revision").and_then(Value::as_i64) {
                            track.revision = track.revision.max(r);
                        }
                        if let Some(g) = answer.get("execution_generation").and_then(Value::as_i64) {
                            track.generation = track.generation.max(g);
                        }
                        track.model = Some(pick.model.clone());
                        track.provider = pick.provider.clone().or(track.provider.take());
                        track.effort = pick.effort.clone().or(track.effort.take());
                    }
                    return Ok(());
                }
                Err(LinkError::Refused { reason, data }) if reason == "revision_conflict" || reason == "generation_conflict" => {
                    let current = |key: &str| data.get(key).and_then(Value::as_i64);
                    match (current("revision"), current("execution_generation")) {
                        (Some(r), Some(g)) if r != revision || g != generation => {
                            revision = r;
                            generation = g;
                        }
                        _ => return Err(LinkError::Refused { reason, data }),
                    }
                }
                Err(err) => return Err(err),
            }
        }
        Err(LinkError::Other("The gateway kept changing the session while its model was being set.".into()))
    }

    // --- turns ------------------------------------------------------------------------

    /// Sends a message. Returns the run id and whether the turn was queued or started.
    pub async fn send_turn(
        self: &Arc<Self>,
        session_id: &str,
        text: &str,
        images: Vec<OutgoingImage>,
        pick: Option<&ModelPick>,
        submission_id: &str,
    ) -> Result<(String, String), LinkError> {
        self.attach_session(session_id).await?;
        let conn = self.connection().await?;

        // The session's own model follows the model chosen in Iris. When the session cannot be
        // changed right now, this one message still runs on the chosen model.
        let mut override_pick: Option<ModelPick> = None;
        if let Some(pick) = pick {
            let differs = {
                let state = self.lock();
                state.sessions.get(session_id).is_none_or(|t| {
                    t.model.as_deref() != Some(pick.model.as_str())
                        || (pick.provider.is_some() && t.provider != pick.provider)
                        || (pick.effort.is_some() && t.effort != pick.effort)
                })
            };
            if differs && self.set_model(session_id, pick).await.is_err() {
                override_pick = Some(pick.clone());
            }
        }

        let mut attachments: Vec<Value> = Vec::new();
        for image in images {
            let staged = conn
                .call(
                    "image.attach_bytes",
                    json!({
                        "session_id": session_id,
                        "content_base64": base64::engine::general_purpose::STANDARD.encode(&image.bytes),
                        "filename": image.name,
                    }),
                    SUBMIT_TIMEOUT,
                )
                .await?;
            let path = staged
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| LinkError::Other(format!("The gateway did not take the picture \"{}\".", image.name)))?;
            let mime = staged.get("mime").and_then(Value::as_str).unwrap_or(image.mime.as_str());
            attachments.push(json!({ "path": path, "mime": mime }));
        }

        // Counters to measure this turn against, when the session has reported none yet.
        if self.lock().sessions.get(session_id).is_some_and(|t| t.counters.is_none()) {
            if let Ok(stats) = conn
                .call("session.stats", json!({ "session_id": session_id }), Duration::from_secs(5))
                .await
            {
                if let Some(counters) = Counters::from_payload(&stats) {
                    if let Some(track) = self.lock().sessions.get_mut(session_id) {
                        track.counters.get_or_insert(counters);
                    }
                }
            }
        }

        let mut params = Map::new();
        params.insert("session_id".into(), json!(session_id));
        params.insert("submission_id".into(), json!(submission_id));
        params.insert("text".into(), json!(text));
        if !attachments.is_empty() {
            params.insert("attachments".into(), Value::Array(attachments));
        }
        if let Some(pick) = override_pick {
            let mut chosen = Map::new();
            chosen.insert("model".into(), json!(pick.model));
            if let Some(provider) = pick.provider {
                chosen.insert("provider".into(), json!(provider));
            }
            if let Some(effort) = pick.effort {
                chosen.insert("reasoning".into(), json!(effort));
            }
            params.insert("model_override".into(), Value::Object(chosen));
        }
        if let Some(track) = self.lock().sessions.get_mut(session_id) {
            track.expecting += 1;
        }
        let answer = conn.call("prompt.submit", Value::Object(params), SUBMIT_TIMEOUT).await;
        let mut state = self.lock();
        let receipt = match answer {
            Ok(receipt) => receipt,
            Err(err) => {
                if let Some(track) = state.sessions.get_mut(session_id) {
                    track.expecting = track.expecting.saturating_sub(1);
                }
                return Err(err);
            }
        };
        let Some(admission) = receipt.get("admission_id").and_then(Value::as_str) else {
            if let Some(track) = state.sessions.get_mut(session_id) {
                track.expecting = track.expecting.saturating_sub(1);
            }
            return Err(LinkError::Other("The gateway accepted the message without saying which turn it became.".into()));
        };
        let status = receipt.get("status").and_then(Value::as_str).unwrap_or("queued");
        if state.runs.contains_key(admission) {
            // Its first event arrived before this receipt and already claimed the expectation.
        } else {
            if let Some(track) = state.sessions.get_mut(session_id) {
                track.expecting = track.expecting.saturating_sub(1);
            }
            let started = status == "started";
            state.add_run(admission, RunTrack::new(session_id, if started { RunStatus::Running } else { RunStatus::Queued }));
        }
        Ok((run_id_of(admission), if status == "started" { "started" } else { "queued" }.to_string()))
    }

    /// The interface follows a run from here on: held frames are sent, in order. With
    /// `catch_up` the run is also brought up to date with the gateway (after a gap).
    pub async fn subscribe(self: &Arc<Self>, run_id: &str, catch_up: bool) -> Result<(), LinkError> {
        let Some(admission) = admission_of(run_id) else {
            return Ok(());
        };
        let held: Vec<Out> = {
            let mut state = self.lock();
            match state.runs.get_mut(admission) {
                Some(run) => {
                    run.subscribed = true;
                    run.held.drain(..).map(Out::Frame).collect()
                }
                None => Vec::new(),
            }
        };
        self.send_out(held);
        if catch_up {
            self.reconcile(admission).await?;
        }
        Ok(())
    }

    /// Reads back what a run missed and, when the turn ended meanwhile, ends the run.
    async fn reconcile(self: &Arc<Self>, admission: &str) -> Result<(), LinkError> {
        let Some(session_id) = self.lock().runs.get(admission).map(|r| r.session_id.clone()) else {
            return Ok(());
        };
        let conn = self.connection().await?;
        let fresh = self.attach_session(&session_id).await?;
        if fresh.is_none() {
            let (last, epoch) = {
                let state = self.lock();
                let track = state.sessions.get(&session_id);
                (track.map_or(0, |t| t.last_seq), track.and_then(|t| t.replay_epoch.clone()))
            };
            let mut params = json!({ "session_id": session_id, "last_sequence": last });
            if let Some(epoch) = epoch {
                params["replay_epoch"] = json!(epoch);
            }
            if let Ok(replay) = conn.call("session.events.since", params, CALL_TIMEOUT).await {
                for event in replay.get("events").and_then(Value::as_array).cloned().unwrap_or_default() {
                    let out = self.on_event(conn.id, &event, true);
                    self.send_out(out);
                }
            }
        }
        if self.lock().runs.get(admission).is_none_or(|r| r.status.is_terminal()) {
            return Ok(());
        }
        let receipt = conn
            .call("prompt.receipt", json!({ "session_id": session_id, "admission_id": admission }), CALL_TIMEOUT)
            .await?;
        if receipt.get("status").and_then(Value::as_str) != Some("terminal") {
            return Ok(());
        }
        // The turn ended in the gap: its stored result is the end of the run.
        let detailed = conn
            .call(
                "prompt.receipt",
                json!({ "session_id": session_id, "admission_id": admission, "include_result": true }),
                CALL_TIMEOUT,
            )
            .await
            .unwrap_or(receipt);
        let outcome = detailed.get("outcome").and_then(Value::as_str).unwrap_or("");
        let payload = json!({
            "text": detailed.pointer("/result/final_response").cloned().unwrap_or(Value::Null),
            "outcome": outcome,
            "error": detailed.pointer("/result/error").cloned().unwrap_or(Value::Null),
            "failure_reason": detailed.pointer("/result/failure_reason").cloned().unwrap_or(Value::Null),
        });
        let mut out = Vec::new();
        {
            let mut guard = self.lock();
            let state = &mut *guard;
            if let Some(run) = state.runs.get_mut(admission) {
                if !run.status.is_terminal() {
                    run.status = match run_end(&payload) {
                        RunEnd::Completed => RunStatus::Completed,
                        RunEnd::Cancelled => RunStatus::Cancelled,
                        RunEnd::Failed => RunStatus::Failed,
                    };
                    let frame = terminal_frame(&payload, None, None, None);
                    run.output = frame.get("output").and_then(Value::as_str).map(str::to_string);
                    run.error = frame.get("error").and_then(Value::as_str).map(str::to_string);
                    let payload = self.frame(&run_id_of(admission), None, frame);
                    Self::deliver(state, admission, payload, &mut out);
                }
            }
        }
        self.send_out(out);
        Ok(())
    }

    /// The state of a run, in the shape `GET /v1/runs/{id}` answers.
    pub async fn get_run(self: &Arc<Self>, run_id: &str) -> Result<Value, LinkError> {
        let admission = admission_of(run_id).ok_or_else(|| LinkError::Other("This run is not known.".into()))?;
        let terminal = self.lock().runs.get(admission).map(|r| r.status.is_terminal());
        match terminal {
            Some(true) => {}
            Some(false) => {
                // Asking is how the interface recovers a run: bring it up to date first.
                self.reconcile(admission).await?;
            }
            None => return Err(LinkError::Other("This run is not known any more.".into())),
        }
        let state = self.lock();
        let run = state
            .runs
            .get(admission)
            .ok_or_else(|| LinkError::Other("This run is not known any more.".into()))?;
        let track = state.sessions.get(&run.session_id);
        let approval = track.and_then(|t| {
            t.prompts
                .iter()
                .find(|(_, p)| p.kind == "approval" && p.admission.as_deref() == Some(admission))
                .map(|(id, p)| (id.clone(), p.generation))
        });
        let status = if !run.status.is_terminal() && approval.is_some() {
            "waiting_for_approval"
        } else {
            run.status.word()
        };
        let mut answer = Map::new();
        answer.insert("run_id".into(), json!(run_id));
        answer.insert("session_id".into(), json!(run.session_id));
        answer.insert("status".into(), json!(status));
        answer.insert("execution_generation".into(), json!(track.map_or(0, |t| t.generation)));
        if let Some(output) = &run.output {
            answer.insert("output".into(), json!(output));
        }
        if let Some(error) = &run.error {
            answer.insert("error".into(), json!(error));
        }
        if let Some(usage) = &run.usage {
            answer.insert("usage".into(), usage.clone());
        }
        if let Some(model) = &run.model {
            answer.insert("runtime".into(), json!({ "model": model, "provider": track.and_then(|t| t.provider_seen.clone()) }));
        }
        if let Some((prompt_id, generation)) = approval {
            answer.insert(
                "pending_controls".into(),
                json!([{ "kind": "approval", "prompt_id": prompt_id, "execution_generation": generation }]),
            );
        }
        Ok(Value::Object(answer))
    }

    fn run_session(&self, run_id: &str) -> Result<(String, String), LinkError> {
        let admission = admission_of(run_id).ok_or_else(|| LinkError::Other("This run is not known.".into()))?;
        let session_id = self
            .lock()
            .runs
            .get(admission)
            .map(|r| r.session_id.clone())
            .ok_or_else(|| LinkError::Other("This run is not known any more.".into()))?;
        Ok((admission.to_string(), session_id))
    }

    /// Answers a question of a running turn: `approval` with a choice, `clarify` with text.
    pub async fn respond(self: &Arc<Self>, run_id: &str, kind: &str, prompt_id: &str, generation: Option<i64>, answer: &str) -> Result<Value, LinkError> {
        let (_, session_id) = self.run_session(run_id)?;
        let conn = self.connection().await?;
        let generation = generation
            .or_else(|| {
                let state = self.lock();
                let track = state.sessions.get(&session_id)?;
                Some(track.prompts.get(prompt_id).map_or(track.generation, |p| p.generation))
            })
            .unwrap_or(0);
        let field = if kind == "clarify" { "answer" } else { "choice" };
        let mut params = json!({ "session_id": session_id, "execution_generation": generation, "prompt_id": prompt_id });
        params[field] = json!(answer);
        let result = conn.call(&format!("{kind}.respond"), params, CALL_TIMEOUT).await;
        if result.is_ok() {
            if let Some(track) = self.lock().sessions.get_mut(&session_id) {
                track.prompts.remove(prompt_id);
            }
        }
        result
    }

    /// Hands a correction to the running turn.
    pub async fn steer(self: &Arc<Self>, run_id: &str, text: &str) -> Result<Value, LinkError> {
        let (_, session_id) = self.run_session(run_id)?;
        let conn = self.connection().await?;
        let generation = self.lock().sessions.get(&session_id).map_or(0, |t| t.generation);
        let answer = conn
            .call(
                "session.steer",
                json!({ "session_id": session_id, "execution_generation": generation, "text": text }),
                CALL_TIMEOUT,
            )
            .await?;
        if answer.get("status").and_then(Value::as_str) == Some("rejected") {
            return Err(LinkError::Other("The turn is not taking a correction right now.".into()));
        }
        Ok(answer)
    }

    /// Stops a run: a queued message is withdrawn, a running turn is interrupted.
    pub async fn stop(self: &Arc<Self>, run_id: &str) -> Result<Value, LinkError> {
        let (admission, session_id) = self.run_session(run_id)?;
        let conn = self.connection().await?;
        let (queued, generation) = {
            let state = self.lock();
            (
                state.runs.get(&admission).is_some_and(|r| r.status == RunStatus::Queued),
                state.sessions.get(&session_id).map_or(0, |t| t.generation),
            )
        };
        if queued {
            let answer = conn
                .call("prompt.cancel", json!({ "session_id": session_id, "admission_id": admission }), CALL_TIMEOUT)
                .await?;
            let mut out = Vec::new();
            {
                let mut guard = self.lock();
                let state = &mut *guard;
                if let Some(run) = state.runs.get_mut(&admission) {
                    if !run.status.is_terminal() && answer.get("status").and_then(Value::as_str) == Some("terminal") {
                        run.status = RunStatus::Cancelled;
                        let frame = self.frame(run_id, None, json!({ "event": "run.cancelled" }));
                        Self::deliver(state, &admission, frame, &mut out);
                    }
                }
            }
            self.send_out(out);
            return Ok(answer);
        }
        conn.call(
            "session.interrupt",
            json!({ "session_id": session_id, "execution_generation": generation }),
            CALL_TIMEOUT,
        )
        .await
    }

    /// Ids of this agent's sessions with a turn in progress, as far as the open connection
    /// knows. Never opens a connection.
    async fn running_sessions(self: &Arc<Self>) -> Vec<String> {
        let conn = {
            let slot = self.conn.lock().await;
            match slot.as_ref() {
                Some(conn) if conn.alive.load(Ordering::SeqCst) => Arc::clone(conn),
                _ => return Vec::new(),
            }
        };
        let Ok(answer) = conn
            .call("session.list", json!({ "scope": "live", "limit": 200 }), Duration::from_secs(6))
            .await
        else {
            return Vec::new();
        };
        answer
            .get("sessions")
            .and_then(Value::as_array)
            .map(|rows| {
                rows.iter()
                    .filter(|row| row.get("running").and_then(Value::as_bool) == Some(true))
                    .filter_map(|row| row.get("session_id").and_then(Value::as_str))
                    .filter(|id| !id.is_empty() && id.len() <= 128)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    }

    fn forget_session(&self, session_id: &str) {
        let mut state = self.lock();
        state.sessions.remove(session_id);
        state.watched.retain(|id| id != session_id);
    }

    fn status(&self) -> (String, Option<String>) {
        let state = self.lock();
        if state.connected {
            return ("connected".to_string(), None);
        }
        match &state.unavailable {
            // Unavailable only until the pause is over: after it the next use dials again, so a
            // gateway that was restarting is not left on the HTTP API for good.
            Some((until, reason)) if Instant::now() < *until => ("unavailable".to_string(), Some(reason.clone())),
            _ => ("idle".to_string(), None),
        }
    }
}

// ---------------------------------------------------------------------------------------
// All agents
// ---------------------------------------------------------------------------------------

pub struct SessionLinks {
    emitter: EventEmitter,
    attach: AttachFn,
    links: Mutex<HashMap<String, Arc<AgentLink>>>,
    /// `<agentId>:<sessionId>` -> whether the session is run over the session connection.
    routes: Mutex<HashMap<String, bool>>,
}

impl SessionLinks {
    pub fn new(emitter: EventEmitter) -> Self {
        Self::with_attach(emitter, cli_attach())
    }

    pub fn with_attach(emitter: EventEmitter, attach: AttachFn) -> Self {
        Self {
            emitter,
            attach,
            links: Mutex::new(HashMap::new()),
            routes: Mutex::new(HashMap::new()),
        }
    }

    /// The agent's attach target when its conversations may run over the session connection:
    /// its gateway is on this computer and the host is not set to the HTTP API.
    pub fn target(cfg: &IrisConfig, agent_id: &str) -> Option<AttachTarget> {
        let (agent, host) = cfg.host_for_agent(agent_id)?;
        if host.session_connection == SessionConnection::Api || !is_local_base_url(&host.base_url) {
            return None;
        }
        if std::env::var("IRIS_SESSION_CONNECTION").is_ok_and(|v| v.trim().eq_ignore_ascii_case("api")) {
            return None;
        }
        let profile = agent
            .profile
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty() && !p.eq_ignore_ascii_case("default"))
            .map(str::to_string);
        Some(AttachTarget {
            profile,
            hermes_home: host.hermes_home.clone().filter(|h| !h.trim().is_empty()),
        })
    }

    /// The agent's link, or `None` when its conversations run over the HTTP API.
    pub fn link(&self, cfg: &IrisConfig, agent_id: &str) -> Option<Arc<AgentLink>> {
        let target = Self::target(cfg, agent_id)?;
        let mut links = self.links.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = links.get(agent_id) {
            if existing.target == target {
                return Some(Arc::clone(existing));
            }
        }
        let link = Arc::new(AgentLink::new(agent_id, target, self.emitter.clone(), Arc::clone(&self.attach)));
        links.insert(agent_id.to_string(), Arc::clone(&link));
        Some(link)
    }

    /// The link a run id belongs to: only runs of the session connection have one.
    pub fn link_of_run(&self, cfg: &IrisConfig, agent_id: &str, run_id: &str) -> Option<Arc<AgentLink>> {
        admission_of(run_id)?;
        self.link(cfg, agent_id)
    }

    fn route_key(agent_id: &str, session_id: &str) -> String {
        format!("{agent_id}:{session_id}")
    }

    /// Remembers which connection runs a session, from the `source` the gateway reports.
    pub fn note_source(&self, agent_id: &str, session_id: &str, source: Option<&str>) {
        if let Ok(mut routes) = self.routes.lock() {
            if routes.len() > 20_000 {
                routes.clear();
            }
            routes.insert(Self::route_key(agent_id, session_id), is_link_source(source));
        }
    }

    pub fn route(&self, agent_id: &str, session_id: &str) -> Option<bool> {
        self.routes
            .lock()
            .ok()
            .and_then(|routes| routes.get(&Self::route_key(agent_id, session_id)).copied())
    }

    pub fn forget_session(&self, agent_id: &str, session_id: &str) {
        if let Ok(mut routes) = self.routes.lock() {
            routes.remove(&Self::route_key(agent_id, session_id));
        }
        let link = self.links.lock().ok().and_then(|links| links.get(agent_id).cloned());
        if let Some(link) = link {
            link.forget_session(session_id);
        }
    }

    /// Session keys (`<agentId>:<sessionId>`) with a turn in progress on an open connection.
    pub async fn running_session_keys(&self) -> Vec<String> {
        let links: Vec<Arc<AgentLink>> = self
            .links
            .lock()
            .map(|links| links.values().cloned().collect())
            .unwrap_or_default();
        let mut keys = Vec::new();
        for link in links {
            for id in link.running_sessions().await {
                keys.push(format!("{}:{id}", link.agent_id));
            }
        }
        keys
    }

    /// One line per agent for Settings.
    pub fn statuses(&self, cfg: &IrisConfig) -> Vec<LinkStatus> {
        cfg.agents
            .iter()
            .map(|agent| {
                if Self::target(cfg, &agent.id).is_none() {
                    let local = cfg
                        .host_for_agent(&agent.id)
                        .is_some_and(|(_, host)| is_local_base_url(&host.base_url));
                    return LinkStatus {
                        agent_id: agent.id.clone(),
                        mode: "api".to_string(),
                        state: "off".to_string(),
                        detail: (!local).then(|| "The gateway is on another computer.".to_string()),
                    };
                }
                let existing = self.links.lock().ok().and_then(|links| links.get(&agent.id).cloned());
                let (state, detail) = existing.map_or(("idle".to_string(), None), |link| link.status());
                LinkStatus {
                    agent_id: agent.id.clone(),
                    mode: if state == "unavailable" { "api" } else { "session" }.to_string(),
                    state,
                    detail,
                }
            })
            .collect()
    }
}

// ---------------------------------------------------------------------------------------
// What the commands use
// ---------------------------------------------------------------------------------------

use crate::gateway::{resolve_create_session_cwd, CreateSessionRequest, NormalizedSession};
use crate::AppState;
use crate::IrisState as State;

/// A model choice as the interface sends it (`{ provider, model, model_options }`).
pub fn pick_from_body(body: &Value) -> Option<ModelPick> {
    let model = body.get("model").and_then(Value::as_str).map(str::trim).filter(|m| !m.is_empty())?;
    let text = |value: Option<&Value>| {
        value
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    Some(ModelPick {
        model: model.to_string(),
        provider: text(body.get("provider")),
        effort: text(body.pointer("/model_options/reasoning_effort")),
    })
}

/// Whether a session is run over the session connection. The gateway is asked once for the
/// session's `source`; the answer is remembered.
pub async fn session_uses_link(state: &AppState, cfg: &IrisConfig, agent_id: &str, session_id: &str) -> bool {
    if SessionLinks::target(cfg, agent_id).is_none() {
        return false;
    }
    if let Some(known) = state.links.route(agent_id, session_id) {
        return known;
    }
    match state.gateway.get_session(cfg, agent_id, session_id).await {
        Ok(session) => {
            state.links.note_source(agent_id, session_id, session.source.as_deref());
            is_link_source(session.source.as_deref())
        }
        Err(_) => false,
    }
}

/// Creates a session over the session connection. `Ok(None)`: this agent's sessions are
/// created over the HTTP API (another computer, set to the API, or the connection is not
/// available right now).
pub async fn create_session(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    request: &CreateSessionRequest,
) -> Result<Option<NormalizedSession>, String> {
    let Some(link) = state.links.link(cfg, agent_id) else {
        return Ok(None);
    };
    // A session with its own system prompt or source label is a feature of the HTTP API.
    let named = |value: &Option<String>| value.as_deref().is_some_and(|v| !v.trim().is_empty());
    if named(&request.system_prompt) || named(&request.source) {
        return Ok(None);
    }
    let Some((agent, _)) = cfg.host_for_agent(agent_id) else {
        return Ok(None);
    };
    let cwd = resolve_create_session_cwd(request.cwd.as_deref(), agent);
    let choice = json!({ "model": request.model, "provider": request.provider });
    let pick = pick_from_body(&choice);
    match link.create_session(cwd.as_deref(), request.title.as_deref(), pick.as_ref()).await {
        Ok(session_id) => {
            state.links.note_source(agent_id, &session_id, Some(LOCAL_SOURCE));
            if pick.is_some() {
                state.gateway.remember_session_model(agent_id, &session_id, &choice);
            }
            state
                .gateway
                .get_session(cfg, agent_id, &session_id)
                .await
                .map(Some)
                .map_err(|e| e.to_string())
        }
        Err(LinkError::Unavailable(_)) => Ok(None),
        Err(err) => Err(err.to_string()),
    }
}

/// Follows the session the user has in view (or, without a session, opens the agent's
/// connection ahead of a first message). Never an error to show: a session that cannot be
/// followed is still shown from its stored history.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn watch_session(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: Option<String>,
) -> Result<bool, String> {
    let cfg = state.snapshot_config()?;
    let Some(link) = state.links.link(&cfg, &agent_id) else {
        return Ok(false);
    };
    let session_id = session_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if let Some(session_id) = session_id.as_deref() {
        if !session_uses_link(&state, &cfg, &agent_id, session_id).await {
            return Ok(false);
        }
    }
    Ok(link.watch(session_id.as_deref()).await.is_ok())
}

/// Answers a question the agent asked the user during a turn (the clarify tool). An empty
/// answer skips the question.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn answer_run_question(
    state: State<'_, AppState>,
    agent_id: String,
    run_id: String,
    request_id: String,
    execution_generation: Option<i64>,
    answer: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    let link = state
        .links
        .link_of_run(&cfg, &agent_id, &run_id)
        .ok_or_else(|| "This turn does not take answers here.".to_string())?;
    link.respond(&run_id, "clarify", &request_id, execution_generation, &answer)
        .await
        .map_err(|e| e.to_string())
}

/// How each agent's conversations are run, for Settings and for deciding whether a session
/// of the gateway's own (`source: local`) can be written to directly.
#[cfg_attr(feature = "desktop", tauri::command)]
pub fn get_session_links(state: State<'_, AppState>) -> Result<Vec<LinkStatus>, String> {
    let cfg = state.snapshot_config()?;
    Ok(state.links.statuses(&cfg))
}

#[cfg(test)]
mod tests;
