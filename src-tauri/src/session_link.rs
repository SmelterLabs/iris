//! Conversations over a local Hermes gateway's native session connection.
//!
//! Each local host opens **one** long-lived `hermes gateway tickets --serve --json` process and
//! **one** multiplexed WebSocket (`/api/ws`, protocol `hermes-gateway-v1`) that serves every
//! agent (profile) on that host, following the six client rules from Hermes's
//! `gateway-ssh-clients.md` contract (`ticket_client.rs`) and Hermes's own liveness, backoff,
//! and replay rules.
//!
//! Per-agent `AgentLink` handles are lightweight views over their host's shared `HostLink`.
//! Each frame for a named profile carries `"profile": "<name>"` in `params`, while the root
//! (`default`) profile omits `"profile"`. Gateway-wide calls (`runtime.describe`,
//! `client.capabilities`, `gateway.ping`) never carry `"profile"`.
//!
//! Rules of this module:
//! - Tickets are credentials: never logged, persisted, sent to the webview, or repeated in errors.
//! - Only loopback `ws://` / `http://` addresses on this computer are dialed.
//! - Once `tickets --probe` succeeds for a host, Iris never falls back silently to `:8642`.
//! - On every connect, `runtime.describe` and any installed Hermes OpenRPC contract file are
//!   checked against Iris's generated contract (`gateway_contract.rs`); drift surfaces as a named
//!   warning in Settings.

pub mod ticket_client;

use crate::config::{HostConfig, HostTransportMode, IrisConfig};
use crate::deploy::is_local_base_url;
use crate::gateway::{GatewayError, SseFrame};
use crate::gateway_answers::{parse_json, read_body, MAX_MESSAGES_BYTES, MAX_SESSION_ID_BYTES};
use crate::gateway_contract::{
    self, check_contract, ApprovalRespondParams, ClarifyRespondParams, ClientCapabilitiesParams,
    ClientIdentity, ContractReport, ImageAttachBytesParams, PromptCancelParams,
    PromptReceiptParams, PromptResolveUnknownParams, PromptSubmitParams, SessionCreateParams,
    SessionEventsSinceParams, SessionInterruptParams, SessionListParams, SessionMutateParams,
    SessionResumeParams, SessionStatsParams, SessionSteerParams,
};
use crate::secrets::{MemorySecretStore, SecretStore};
use crate::{EventEmitter, RunStreamPayload};
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use ticket_client::{
    classify_reqwest_error, is_tls_error_message, remote_wss_connect_target, CliHostDialer,
    DialError, HostDialer, HttpTicketGrant, LegacyAttachDialer, NativeHostDialer,
    NativeTransportKind, RemoteNativeDialer,
};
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
const LINK_SOURCES: [&str; 3] = [LOCAL_SOURCE, "tui", "gui"];

/// Whether a session with this `source` is run over the session connection.
pub fn is_link_source(source: Option<&str>) -> bool {
    source.is_some_and(|source| LINK_SOURCES.contains(&source.trim().to_ascii_lowercase().as_str()))
}

const CLIENT_NAME: &str = "iris";

const CALL_TIMEOUT: Duration = Duration::from_secs(30);
const SUBMIT_TIMEOUT: Duration = Duration::from_secs(180);
/// Matches Hermes's `approvals.timeout` default (300 s) so late answers do not falsely time out.
const APPROVAL_RESPOND_TIMEOUT: Duration = Duration::from_secs(300);
const WS_OPEN_TIMEOUT: Duration = Duration::from_secs(15);
const HEARTBEAT_EVERY: Duration = Duration::from_secs(15);
const HEARTBEAT_DEAD: Duration = Duration::from_secs(45);
/// A tick that lands >= 1.5x late (OS suspend / timer throttling) gets one grace probe first.
const LATE_TICK_THRESHOLD: Duration = Duration::from_millis(22_500);
const LIVENESS_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const LIVENESS_REPROBE_DELAY: Duration = Duration::from_secs(3);
/// Consecutive unanswered liveness probes tolerated while a turn is in flight.
pub const LIVENESS_PROBE_FAILURE_STREAK: u32 = 2;
/// Socket must stay open this long before resetting the reconnect backoff ladder.
const RECONNECT_STABLE_OPEN: Duration = Duration::from_secs(5);
/// After a failed unsupported attach the connection is not tried again for this long.
const RETRY_AFTER: Duration = Duration::from_secs(30);
/// Short coalesce cooldown when a native-capable host is temporarily restarting or draining,
/// so concurrent refreshes don't stampede while recovery still succeeds promptly once ready.
#[cfg(not(test))]
const REFUSAL_RETRY_AFTER: Duration = Duration::from_secs(2);
#[cfg(test)]
const REFUSAL_RETRY_AFTER: Duration = Duration::from_millis(15);
const RECOVER_ATTEMPTS: u32 = 40;
#[cfg(not(test))]
const RECONNECT_BASE_MS: u64 = 300;
#[cfg(not(test))]
const RECONNECT_CAP_MS: u64 = 15_000;
#[cfg(test)]
const RECONNECT_BASE_MS: u64 = 30;
#[cfg(test)]
const RECONNECT_CAP_MS: u64 = 80;
const MAX_RUNS: usize = 240;
const MAX_HELD_FRAMES: usize = 5000;
const MAX_WATCHED: usize = 16;
/// Maximum concurrent session reconciles and re-attaches during reconnect recovery.
const RECOVER_CONCURRENCY: usize = 8;
const DETAIL_LIMIT: usize = 4000;

/// Pure wake/suspend detector: returns true when either the monotonic tick gap OR the
/// wall-clock gap exceeds `threshold` (catching both Modern Standby where `Instant` advances
/// and S3/Hibernate where `Instant` may pause while `SystemTime` jumps forward).
pub fn detect_tick_or_wall_wake(
    tick_gap: Duration,
    wall_gap: Duration,
    threshold: Duration,
) -> bool {
    tick_gap >= threshold || wall_gap >= threshold
}

/// Pure liveness force-close decision mirroring Hermes's `decideLivenessForceClose`.
///
/// - Idle (`working_sessions == 0`): close immediately on the 1st failed probe.
/// - Busy (`working_sessions > 0`): defer the 1st failure so a silent tool call or Windows AV
///   stall does not falsely kill a live turn; force-close once `consecutive_failures >= 2`.
pub fn decide_liveness_force_close(working_sessions: usize, consecutive_failures: u32) -> bool {
    let streak = consecutive_failures.max(1);
    if working_sessions > 0 && streak < LIVENESS_PROBE_FAILURE_STREAK {
        return false;
    }
    true
}

/// Full-jitter exponential reconnect backoff mirroring Hermes's `reconnectBackoffDelayMs`.
/// `jitter_unit` lies in `[0.0, 1.0)`.
pub fn reconnect_backoff_ms(attempt: u32, base_ms: u64, cap_ms: u64, jitter_unit: f64) -> u64 {
    let exp = attempt.min(30);
    let factor = 1u64.checked_shl(exp).unwrap_or(u64::MAX);
    let ceiling = base_ms.saturating_mul(factor).min(cap_ms);
    let clamped = jitter_unit.clamp(0.0, 0.999_999);
    ((ceiling as f64) * clamped).round() as u64
}

fn pseudo_jitter_unit(counter: &AtomicU64) -> f64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let seq = counter.fetch_add(1, Ordering::Relaxed);
    let mixed = nanos
        .wrapping_mul(6364136223846793005)
        .wrapping_add(seq.wrapping_mul(1442695040888963407));
    ((mixed >> 11) as f64) / ((1u64 << 53) as f64)
}

#[derive(Debug, Clone, thiserror::Error)]
pub enum LinkError {
    /// The session connection is not offered by this host (no `hermes` / older gateway without
    /// `tickets`); the caller may use the HTTP API.
    #[error("{0}")]
    Unavailable(String),
    /// The gateway answered with a refusal (or refused after `tickets --probe` succeeded: Rule 1
    /// forbids falling back to `:8642`).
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
        f.debug_struct("AttachGrant")
            .field("url", &self.url)
            .finish_non_exhaustive()
    }
}

/// The agent target when attaching directly or configuring a local host.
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
        return Err(format!(
            "the gateway is not ready for a session connection ({reason})"
        ));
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
pub(crate) fn hermes_candidates(hermes_home: Option<&str>) -> Vec<std::path::PathBuf> {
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

// ---------------------------------------------------------------------------------------
// Event translation (pure)
// ---------------------------------------------------------------------------------------

/// What Hermes's fallback notice says: `⚠️ Model fallback: <model> via <provider> could not
/// respond (<reason>); using <model> via <provider>.`, optionally followed by a retry note.
/// Providers may be absent. Model ids and providers carry no spaces; the reason may contain
/// brackets, so it runs to the last `); using`.
#[derive(Debug, Default, PartialEq, Eq)]
struct FallbackNoticeText {
    from_model: Option<String>,
    from_provider: Option<String>,
    to_model: Option<String>,
    to_provider: Option<String>,
    reason: Option<String>,
}

/// A model and optional provider from `<model> via <provider>`; a trailing full stop is
/// punctuation, not part of the id.
fn model_via(text: &str) -> (Option<String>, Option<String>) {
    let mut words = text.split_whitespace();
    let clean = |w: &str| {
        let w = w.trim_end_matches('.');
        (!w.is_empty()).then(|| w.to_string())
    };
    let model = words.next().and_then(clean);
    let provider = match words.next() {
        Some("via") => words.next().and_then(clean),
        _ => None,
    };
    (model, provider)
}

fn parse_fallback_notice(text: &str) -> Option<FallbackNoticeText> {
    const LEAD: &str = "Model fallback:";
    const FAILED: &str = " could not respond";
    let rest = &text[text.find(LEAD)? + LEAD.len()..];
    let failed_at = rest.find(FAILED)?;
    let (from_model, from_provider) = model_via(&rest[..failed_at]);
    let after = rest[failed_at + FAILED.len()..].trim_start();
    let inner = after.strip_prefix('(')?;
    // The last `using` preceded by `)` and `;` ends the reason.
    let (reason, target) = inner.rmatch_indices("using").find_map(|(at, _)| {
        let before = inner[..at].trim_end().strip_suffix(';')?.trim_end().strip_suffix(')')?;
        let next = inner[at + "using".len()..].chars().next();
        next.is_some_and(char::is_whitespace)
            .then(|| (before.trim().to_string(), &inner[at + "using".len()..]))
    })?;
    let (to_model, to_provider) = model_via(target);
    Some(FallbackNoticeText {
        from_model,
        from_provider,
        to_model,
        to_provider,
        reason: (!reason.is_empty()).then(|| cap(&reason.split_whitespace().collect::<Vec<_>>().join(" "))),
    })
}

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
            output: num("completion_tokens")
                .or_else(|| num("output_tokens"))
                .unwrap_or(0),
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
/// frame (the vocabulary of `/v1/runs` events, which the interface already reads).
/// Normalizes one gateway event into the compact native event payload Iris's frontend turn reducer
/// consumes directly (keeping Hermes's own event names and field semantics without translating into
/// HTTP-API SSE frame names).
pub fn translate_event(kind: &str, payload: &Value) -> Option<Value> {
    let get = |key: &str| payload.get(key);
    let s = |key: &str| get(key).and_then(Value::as_str).filter(|v| !v.is_empty());
    match kind {
        "message.start" => Some(json!({ "event": "message.start" })),
        "message.delta" => s("text").map(|text| json!({ "event": "message.delta", "delta": text })),
        "message.interim" => s("text").map(|text| {
            json!({
                "event": "message.interim",
                "text": text,
                "already_streamed": get("already_streamed").and_then(Value::as_bool).unwrap_or(false),
            })
        }),
        "reasoning.delta" => {
            s("text").map(|text| json!({ "event": "reasoning.delta", "delta": text }))
        }
        "reasoning.available" => {
            s("text").map(|text| json!({ "event": "reasoning.available", "text": text }))
        }
        "tool.start" => {
            let name = s("name").or_else(|| s("tool_name")).unwrap_or("tool");
            let preview = s("context")
                .map(str::to_string)
                .or_else(|| s("preview").map(str::to_string))
                .or_else(|| {
                    get("args")
                        .filter(|a| a.as_object().is_some_and(|m| !m.is_empty()))
                        .map(Value::to_string)
                })
                .unwrap_or_default();
            Some(json!({
                "event": "tool.start",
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
                "event": "tool.complete",
                "tool": name,
                "tool_call_id": s("tool_id").or_else(|| s("tool_call_id")),
                "is_error": failed,
                "duration": get("duration_s").and_then(Value::as_f64),
                "preview": cap(&preview),
            }))
        }
        "subagent.spawn_requested"
        | "subagent.start"
        | "subagent.tool"
        | "subagent.thinking"
        | "subagent.progress"
        | "subagent.complete" => translate_subagent_event(kind, payload),
        "approval.request" => Some(json!({
            "event": "approval.request",
            "request_id": s("prompt_id"),
            "execution_generation": get("execution_generation").and_then(Value::as_i64),
            "command": s("command"),
            "description": s("description"),
            "why": s("why"),
            "choices": get("choices").cloned().unwrap_or(Value::Null),
            "timeout_s": get("timeout_s").and_then(Value::as_f64),
        })),
        "approval.settled" => Some(json!({
            "event": "approval.settled",
            "request_id": s("prompt_id"),
        })),
        "clarify.request" => Some(json!({
            "event": "clarify.request",
            "request_id": s("prompt_id"),
            "execution_generation": get("execution_generation").and_then(Value::as_i64),
            "question": s("question"),
            "choices": get("choices").cloned().unwrap_or(Value::Null),
            "multi_select": get("multi_select").and_then(Value::as_bool).unwrap_or(false),
            "timeout_s": get("timeout_s").and_then(Value::as_u64),
        })),
        "clarify.settled" => Some(json!({
            "event": "clarify.settled",
            "request_id": s("prompt_id"),
        })),
        "status.update" | "notice" if is_model_route_status(payload) => {
            Some(build_model_route_stream_event(payload, None, None))
        }
        _ => None,
    }
}

fn is_model_route_status(payload: &Value) -> bool {
    let status_kind = payload.get("kind").and_then(Value::as_str).unwrap_or("");
    if status_kind == "model_route" {
        return true;
    }
    payload
        .pointer("/payload/kind")
        .and_then(Value::as_str)
        .is_some_and(|k| k == "tool_route")
}

struct ParsedModelRoute {
    route: Option<String>,
    action: Option<String>,
    from_provider: Option<String>,
    from_model: Option<String>,
    from_effort: Option<String>,
    to_provider: Option<String>,
    to_model: Option<String>,
    effort: Option<String>,
    reason: Option<String>,
    message: Option<String>,
}

fn parse_model_route_status(
    payload: &Value,
    fallback_from_model: Option<&str>,
    fallback_from_provider: Option<&str>,
) -> ParsedModelRoute {
    let clean = |v: Option<&Value>| -> Option<String> {
        v.and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let detail = payload
        .get("payload")
        .filter(|v| v.is_object())
        .unwrap_or(payload);
    let msg = payload
        .get("message")
        .or_else(|| payload.get("text"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let message = (!msg.trim().is_empty()).then(|| cap(msg.trim()));
    let route = clean(detail.get("route"));
    let action = clean(detail.get("action"));
    let from_provider = clean(detail.pointer("/from/provider"))
        .or_else(|| fallback_from_provider.map(str::to_string));
    let from_model = clean(detail.pointer("/from/model"))
        .or_else(|| fallback_from_model.map(str::to_string));
    let from_effort = clean(detail.pointer("/from/reasoning_effort"));
    let to_provider = clean(detail.pointer("/to/provider"));
    let to_model = clean(detail.pointer("/to/model"));
    let effort = clean(detail.pointer("/to/reasoning_effort"))
        .or_else(|| clean(detail.get("effort")))
        .or_else(|| clean(detail.get("reasoning_effort")));
    let reason = clean(detail.get("reason"))
        .map(|s| cap(&s))
        .or_else(|| message.clone());
    ParsedModelRoute {
        route,
        action,
        from_provider,
        from_model,
        from_effort,
        to_provider,
        to_model,
        effort,
        reason,
        message,
    }
}

fn build_model_route_stream_event(
    payload: &Value,
    fallback_from_model: Option<&str>,
    fallback_from_provider: Option<&str>,
) -> Value {
    let parsed = parse_model_route_status(payload, fallback_from_model, fallback_from_provider);
    json!({
        "event": "model.route",
        "route": parsed.route,
        "action": parsed.action,
        "from": {
            "provider": parsed.from_provider,
            "model": parsed.from_model,
            "reasoning_effort": parsed.from_effort,
        },
        "to": {
            "provider": parsed.to_provider,
            "model": parsed.to_model,
            "reasoning_effort": parsed.effort,
        },
        "active_model": parsed.to_model,
        "active_provider": parsed.to_provider,
        "active_effort": parsed.effort,
        "temporary": parsed.action.as_deref() == Some("activated"),
        "reason": parsed.reason,
        "message": parsed.message,
    })
}

/// Translates any of the six Hermes `subagent.*` lifecycle events into a structured payload
/// preserving identity, model, tool activity, token usage, and outcome fields.
pub fn translate_subagent_event(kind: &str, payload: &Value) -> Option<Value> {
    if !matches!(
        kind,
        "subagent.spawn_requested"
            | "subagent.start"
            | "subagent.tool"
            | "subagent.thinking"
            | "subagent.progress"
            | "subagent.complete"
    ) {
        return None;
    }
    let s = |k: &str| payload.get(k).and_then(Value::as_str).filter(|v| !v.is_empty());
    let i = |k: &str| payload.get(k).and_then(Value::as_i64);
    let f = |k: &str| payload.get(k).and_then(Value::as_f64);
    let str_list = |k: &str| -> Option<Value> {
        let items: Vec<Value> = payload
            .get(k)
            .and_then(Value::as_array)?
            .iter()
            .filter_map(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(|v| Value::String(cap(v)))
            .collect();
        (!items.is_empty()).then_some(Value::Array(items))
    };

    let mut data = Map::new();
    data.insert("event".into(), json!(kind));
    for key in [
        "subagent_id",
        "parent_id",
        "child_session_id",
        "delegation_id",
        "model",
        "provider",
        "tool_name",
        "status",
    ] {
        if let Some(val) = s(key) {
            data.insert(key.into(), json!(val));
        }
    }
    if let Some(goal) = s("goal").or_else(|| (kind == "subagent.start").then(|| s("text")).flatten()) {
        data.insert("goal".into(), json!(cap(goal)));
    }
    if let Some(summary) = s("summary").or_else(|| (kind == "subagent.complete").then(|| s("text")).flatten()) {
        data.insert("summary".into(), json!(cap(summary)));
    }
    if let Some(preview) = s("tool_preview") {
        data.insert("tool_preview".into(), json!(cap(preview)));
    }
    if let Some(text) = s("text") {
        data.insert("text".into(), json!(cap(text)));
    }
    for key in [
        "depth",
        "task_count",
        "task_index",
        "tool_count",
        "input_tokens",
        "output_tokens",
        "reasoning_tokens",
        "api_calls",
    ] {
        if let Some(val) = i(key) {
            data.insert(key.into(), json!(val));
        }
    }
    if let Some(dur) = f("duration_seconds") {
        data.insert("duration_seconds".into(), json!(dur));
    }
    for key in ["files_read", "files_written"] {
        if let Some(list) = str_list(key) {
            data.insert(key.into(), list);
        }
    }
    Some(Value::Object(data))
}

/// The native terminal `message.complete` frame of a turn, keeping Hermes's own event name and
/// status while attaching computed per-turn usage and runtime model metadata.
pub fn terminal_frame(
    payload: &Value,
    usage: Option<Value>,
    model: Option<&str>,
    provider: Option<&str>,
) -> Value {
    let text = text_of(payload.get("text"))
        .or_else(|| text_of(payload.get("content")))
        .unwrap_or_default();
    let mut data = Map::new();
    data.insert("event".into(), json!("message.complete"));
    match run_end(payload) {
        RunEnd::Completed => {
            let output = if !text.is_empty() {
                text
            } else {
                text_of(payload.get("warning")).unwrap_or_default()
            };
            data.insert("status".into(), json!("completed"));
            data.insert("output".into(), json!(output));
            if payload.get("persisted_turn").is_some_and(Value::is_object) {
                data.insert("persisted".into(), json!(true));
            }
            if let Some(usage) = usage {
                data.insert("usage".into(), usage);
            }
            if model.is_some() || provider.is_some() {
                data.insert("runtime".into(), json!({ "model": model, "provider": provider }));
            }
        }
        RunEnd::Cancelled => {
            data.insert("status".into(), json!("cancelled"));
        }
        RunEnd::Failed => {
            let error = text_of(payload.get("error"))
                .or_else(|| text_of(payload.pointer("/error_surface/message")))
                .or_else(|| (!text.is_empty()).then_some(text))
                .or_else(|| text_of(payload.get("failure_reason")))
                .unwrap_or_else(|| "The turn failed.".to_string());
            data.insert("status".into(), json!("failed"));
            data.insert("error".into(), json!(error));
        }
    }
    Value::Object(data)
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
    hasher
        .finalize()
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect()
}

// ---------------------------------------------------------------------------------------
// State (shared per host, keyed by (agent_id, session_id))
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
    agent_id: String,
    session_id: String,
    status: RunStatus,
    output: Option<String>,
    error: Option<String>,
    persisted: bool,
    usage: Option<Value>,
    model: Option<String>,
    baseline: Option<Counters>,
    subscribed: bool,
    held: VecDeque<RunStreamPayload>,
    /// How the run was announced, for a client that missed the announcement.
    turn: Option<SessionTurn>,
}

impl RunTrack {
    fn new(agent_id: &str, session_id: &str, status: RunStatus) -> Self {
        Self {
            agent_id: agent_id.to_string(),
            session_id: session_id.to_string(),
            status,
            output: None,
            error: None,
            persisted: false,
            usage: None,
            model: None,
            baseline: None,
            subscribed: false,
            held: VecDeque::new(),
            turn: None,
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
    profile: Option<String>,
    conn: u64,
    replay_epoch: Option<String>,
    last_seq: i64,
    generation: i64,
    revision: i64,
    running: bool,
    model: Option<String>,
    provider: Option<String>,
    effort: Option<String>,
    fast: Option<bool>,
    counters: Option<Counters>,
    provider_seen: Option<String>,
    prompts: HashMap<String, Prompt>,
    active: Option<String>,
    /// When the context compaction under way was first announced.
    compacting_since: Option<Instant>,
    /// Number of `prompt.submit` RPCs currently awaiting a response on this session.
    in_flight: u32,
    /// Admissions already claimed from inbound events while `in_flight > 0` and not yet
    /// reconciled with their returning `prompt.submit` call. The boolean marks admissions
    /// claimed directly from a terminal/error event without a prior `message.start`.
    claimed_events: Vec<(String, bool)>,
}

impl SessionTrack {
    /// Follows a context compaction through the session's events and says what to announce.
    ///
    /// Hermes announces the start, repeats that about once a minute, and announces the end only of
    /// a compaction that succeeded. One that was given up is over when the turn goes on or ends.
    fn compaction_step(&mut self, kind: &str, payload: &Value) -> Option<(CompactionState, Duration)> {
        let status = payload.get("kind").and_then(Value::as_str).unwrap_or("");
        let state = match (kind, status) {
            ("status.update", "compacting") => CompactionState::Running,
            ("status.update", "compacted") => CompactionState::Completed,
            (
                "message.start" | "message.delta" | "message.interim" | "message.complete" | "reasoning.delta"
                | "tool.start" | "error",
                _,
            ) => CompactionState::Ended,
            _ => return None,
        };
        let since = match state {
            CompactionState::Running => *self.compacting_since.get_or_insert_with(Instant::now),
            _ => self.compacting_since.take()?,
        };
        Some((state, since.elapsed()))
    }

    fn expecting_remaining(&self) -> u32 {
        self.in_flight
            .saturating_sub(self.claimed_events.len() as u32)
    }

    fn claim_from_event(&mut self, admission: &str, terminal_direct: bool) {
        if !self.claimed_events.iter().any(|(id, _)| id == admission) {
            self.claimed_events
                .push((admission.to_string(), terminal_direct));
        }
    }

    fn settle_submit_ok(&mut self, admission: &str) {
        self.in_flight = self.in_flight.saturating_sub(1);
        if let Some(pos) = self.claimed_events.iter().position(|(id, _)| id == admission) {
            self.claimed_events.remove(pos);
        }
        if self.in_flight == 0 {
            self.claimed_events.clear();
        }
    }

    fn settle_submit_err(
        &mut self,
        rejected_admission: Option<&str>,
        runs: &HashMap<String, RunTrack>,
    ) {
        self.in_flight = self.in_flight.saturating_sub(1);
        if self.in_flight == 0 {
            self.claimed_events.clear();
            return;
        }
        if let Some(adm) = rejected_admission {
            if let Some(pos) = self.claimed_events.iter().position(|(id, _)| id == adm) {
                self.claimed_events.remove(pos);
                return;
            }
        }
        if let Some(pos) = self.claimed_events.iter().position(|(id, terminal_direct)| {
            *terminal_direct || runs.get(id).is_some_and(|r| r.status == RunStatus::Failed)
        }) {
            self.claimed_events.remove(pos);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SessionKey {
    agent_id: String,
    session_id: String,
}

impl SessionKey {
    fn new(agent_id: &str, session_id: &str) -> Self {
        Self {
            agent_id: agent_id.to_string(),
            session_id: session_id.to_string(),
        }
    }
}

#[derive(Default)]
pub(crate) struct HostState {
    sessions: HashMap<SessionKey, SessionTrack>,
    /// Fast lookup from `session_id` to owning `agent_id` (outbound gateway events omit `profile`).
    session_owners: HashMap<String, String>,
    /// Live frames parked while `session.resume` is in flight for a session (Proof E hold barrier).
    attach_holds: HashMap<SessionKey, Vec<Value>>,
    runs: HashMap<String, RunTrack>,
    run_order: VecDeque<String>,
    watched: VecDeque<(String, Option<String>, String)>,
    pub(crate) unavailable: Option<(Instant, String)>,
    refusal: Option<String>,
    probe_succeeded: bool,
    sources: Vec<String>,
    capabilities: Vec<String>,
    create_parameters: Vec<String>,
    contract_report: Option<ContractReport>,
    /// Whether this gateway's installed contract takes the `voice_aside` mark.
    voice_aside: bool,
    connected: bool,
    connecting: bool,
    connected_at: Option<Instant>,
    recovering: bool,
    reconnect_attempts: u32,
    heartbeat_advertised: bool,
    resumed_handshake: bool,
    process_replay_epoch: Option<String>,
}

impl HostState {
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

    fn working_session_count(&self) -> usize {
        let mut active: HashSet<(&str, &str)> = HashSet::new();
        for run in self.runs.values() {
            if !run.status.is_terminal() {
                active.insert((&run.agent_id, &run.session_id));
            }
        }
        for (key, track) in &self.sessions {
            if track.running {
                active.insert((&key.agent_id, &key.session_id));
            }
        }
        active.len()
    }

    /// Resolves which `agent_id` owns an inbound event on a multiplexed host socket.
    fn resolve_event_agent(
        &self,
        session_id: &str,
        admission: Option<&str>,
        replay_epoch: Option<&str>,
    ) -> Option<String> {
        if let Some(adm) = admission {
            if let Some(run) = self.runs.get(adm) {
                if run.session_id == session_id {
                    return Some(run.agent_id.clone());
                }
            }
        }
        if let Some(epoch) = replay_epoch {
            if let Some((key, _)) = self.sessions.iter().find(|(k, t)| {
                k.session_id == session_id && t.replay_epoch.as_deref() == Some(epoch)
            }) {
                return Some(key.agent_id.clone());
            }
        }
        if let Some(owner) = self.session_owners.get(session_id) {
            let key = SessionKey::new(owner, session_id);
            if self.sessions.contains_key(&key) {
                return Some(owner.clone());
            }
        }
        self.sessions
            .keys()
            .find(|k| k.session_id == session_id)
            .map(|k| k.agent_id.clone())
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
        let frame =
            json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string();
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

    fn pending_count(&self) -> usize {
        self.pending.lock().map(|p| p.len()).unwrap_or(0)
    }

    fn forget(&self, id: u64) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&id);
        }
    }

    fn fail_all(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let _ = self.tx.send(String::new());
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
    pub origin: String,
    pub display_kind: Option<String>,
    pub display_text: Option<String>,
    pub text: Option<String>,
    pub in_progress: bool,
}

/// Active non-terminal session observed on an in-memory native `HostLink`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveLinkSession {
    pub agent_id: String,
    pub host_id: String,
    pub session_id: String,
    pub run_id: Option<String>,
    pub has_approval: bool,
    pub has_clarify: bool,
}

/// Summary returned by attaching a session during post-restart reconciliation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResumeAttachInfo {
    /// True when the gateway already has an active / inflight turn for this session.
    pub has_inflight: bool,
    /// True when the session currently has an open approval prompt.
    pub has_open_approval: bool,
    /// True when the session currently has an open clarify prompt.
    pub has_open_clarify: bool,
    /// Number of `unknown` pending admissions resolved via `prompt.resolve_unknown`.
    pub resolved_unknown: usize,
}

/// A model choice of a session: model, provider and reasoning effort.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ModelPick {
    pub model: String,
    pub provider: Option<String>,
    pub effort: Option<String>,
    pub fast: Option<bool>,
}

impl From<crate::session_models::SessionModelChoice> for ModelPick {
    fn from(choice: crate::session_models::SessionModelChoice) -> Self {
        Self {
            fast: choice.fast(),
            effort: choice.reasoning_effort(),
            model: choice.model,
            provider: choice.provider,
        }
    }
}

/// A picture sent with a message.
pub struct OutgoingImage {
    pub name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

/// What Settings and the frontend read for each agent (with host-connection metadata).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinkStatus {
    pub agent_id: String,
    pub host_id: String,
    /// `session`: conversations run over the host's session connection. `api`: over the HTTP API.
    pub mode: String,
    /// `connected`, `connecting`, `idle` (not opened yet), `refused`, `unavailable`, or `off`.
    pub state: String,
    pub detail: Option<String>,
    /// True when `tickets --probe` succeeded and the gateway refused; Rule 1 forbids fallback to API.
    pub refused: bool,
    /// Named warning when the installed Hermes gateway contract differs from what Iris was built for.
    pub contract_warning: Option<String>,
}

/// Whether a gateway's OpenRPC contract takes the `voice_aside` mark, which says that words were
/// said aloud on a voice call: both `session.steer` and `prompt.submit` must declare it. A gateway
/// refuses a parameter its contract does not declare, so the mark is sent only when this holds.
pub fn schema_takes_voice_aside(openrpc_json: &str) -> bool {
    serde_json::from_str::<Value>(openrpc_json).is_ok_and(|doc| {
        ["session.steer", "prompt.submit"].iter().all(|method| schema_declares(&doc, method, "voice_aside"))
    })
}

/// Whether the parameter schema of `method` in an OpenRPC document declares `property`.
fn schema_declares(doc: &Value, method: &str, property: &str) -> bool {
    let Some(schema) = doc
        .get("methods")
        .and_then(Value::as_array)
        .and_then(|methods| methods.iter().find(|m| m.get("name").and_then(Value::as_str) == Some(method)))
        .and_then(|method| method.pointer("/params/0/schema"))
    else {
        return false;
    };
    let resolved = schema
        .get("$ref")
        .and_then(Value::as_str)
        .and_then(|reference| reference.strip_prefix("#/components/schemas/"))
        .and_then(|name| doc.pointer("/components/schemas")?.get(name))
        .unwrap_or(schema);
    resolved.get("properties").and_then(|properties| properties.get(property)).is_some_and(Value::is_object)
}

/// The `voice_aside` mark of words said on a live voice call: the voice already answered them
/// aloud, so the agent applies them to the task and does not answer them again.
fn live_voice_aside() -> Value {
    json!({ "spoken": true, "mode": "live" })
}

/// What a live voice call adds to the turn it hands off.
#[derive(Debug, Clone, Copy)]
pub struct VoiceTurn<'a> {
    /// The recent spoken exchange, for the model only: the stored message does not carry it.
    pub context: &'a str,
    /// The words corrected a turn that ended before it could take them, and the voice already
    /// answered them aloud.
    pub correction: bool,
}

/// Put one picture on the gateway's host with Hermes's own `image.attach_bytes`, for the
/// session. Iris announces itself as an explicit-attachments client (`runtime.describe`), so the
/// gateway only stores the picture in the profile's image cache and answers with its path and
/// type; nothing is queued for a later prompt.
async fn stage_image(
    conn: &Arc<Conn>,
    profile: Option<&str>,
    session_id: &str,
    image: &OutgoingImage,
) -> Result<(String, String), LinkError> {
    let img_req = ImageAttachBytesParams {
        session_id: session_id.to_string(),
        profile: profile.map(str::to_string),
        content_base64: Some(base64::engine::general_purpose::STANDARD.encode(&image.bytes)),
        filename: Some(image.name.clone()),
        ..Default::default()
    };
    let staged = conn
        .call(
            "image.attach_bytes",
            serde_json::to_value(img_req).unwrap_or_else(|_| json!({})),
            SUBMIT_TIMEOUT,
        )
        .await?;
    let path = staged
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| LinkError::Other(format!("The gateway did not take the picture \"{}\".", image.name)))?;
    let mime = staged.get("mime").and_then(Value::as_str).unwrap_or(image.mime.as_str());
    Ok((path.to_string(), mime.to_string()))
}

/// Reads the text of a `steer_run` command that carries no attachments: the trimmed `input`.
///
/// A steer reaches the agent as text on both transports (`session.steer` takes `text`; `POST
/// /v1/runs/{id}/steer` takes `input`). Attachments are turned into that text first
/// (`attachment_commands::steer_with_attachments`); this reads a steer that has none.
pub fn steer_text_of(body: &Value) -> Result<String, String> {
    let text = body
        .get("input")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if text.is_empty() {
        return Err("There is nothing to send.".to_string());
    }
    Ok(text.to_string())
}

/// Response from a single-use ticketed `native-http` call to the local gateway's `api_origin`.
#[derive(Debug, Clone)]
pub struct NativeHttpResponse {
    pub status: u16,
    pub etag: Option<String>,
    pub body: String,
}

/// A session-scoped sub-agent lifecycle event, announced with `iris://subagent-event`.
/// Emitted whether or not an active parent `admission_id` is present so post-turn background
/// sub-agent progress is never dropped.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSubagentEvent {
    pub agent_id: String,
    pub session_id: String,
    pub seq: Option<i64>,
    pub event: Value,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CompactionState {
    Running,
    /// The gateway reported success.
    Completed,
    /// Over without a report of success.
    Ended,
}

/// A step of a session's context compaction, announced with `iris://session-compaction`. It is
/// session-scoped because a compaction can also run between turns.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionCompaction {
    pub agent_id: String,
    pub session_id: String,
    pub state: CompactionState,
    /// Time since the compaction was announced. A duration, because a phone has its own clock.
    pub elapsed_ms: u64,
}

enum Out {
    Frame(RunStreamPayload),
    Turn(SessionTurn),
    SubagentEvent(SessionSubagentEvent),
    Compaction(SessionCompaction),
    SessionsChanged(Value),
    CronChanged(Value),
}

// ---------------------------------------------------------------------------------------
// HostLink: one ticket process + one multiplexed WebSocket per local host
// ---------------------------------------------------------------------------------------

/// Per-session async mutex table that serializes operations (`session.resume`, `session.mutate`)
/// targeting the same `(agent_id, session_id)` while allowing different sessions to run in
/// parallel over the multiplexed host WebSocket. Entries are pruned automatically when their
/// last holder or waiter drops so inactive sessions never accumulate in memory.
struct SessionOpLocks {
    locks: Mutex<HashMap<SessionKey, Weak<tokio::sync::Mutex<()>>>>,
}

struct SessionOpCleanup<'a> {
    table: &'a SessionOpLocks,
    key: SessionKey,
}

impl Drop for SessionOpCleanup<'_> {
    fn drop(&mut self) {
        let mut map = self
            .table
            .locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if map.get(&self.key).is_some_and(|w| w.strong_count() == 0) {
            map.remove(&self.key);
        }
    }
}

struct SessionOpGuard<'a> {
    // Struct fields drop in declaration order: `_permit` releases the async mutex and drops its
    // `Arc` before `_cleanup` checks `strong_count() == 0` and prunes the map entry.
    _permit: tokio::sync::OwnedMutexGuard<()>,
    _cleanup: SessionOpCleanup<'a>,
}

impl SessionOpLocks {
    fn new() -> Self {
        Self {
            locks: Mutex::new(HashMap::new()),
        }
    }

    async fn lock(&self, key: SessionKey) -> SessionOpGuard<'_> {
        // Declare cleanup before the mutex handle so even if this future is cancelled while
        // awaiting `lock_owned()`, reverse local drop order drops the future's `Arc` first and
        // then prunes the map entry if no other holder or waiter remains.
        let cleanup = SessionOpCleanup {
            table: self,
            key: key.clone(),
        };
        let mutex = {
            let mut map = self
                .locks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
                existing
            } else {
                let created = Arc::new(tokio::sync::Mutex::new(()));
                map.insert(key, Arc::downgrade(&created));
                created
            }
        };
        let permit = mutex.lock_owned().await;
        SessionOpGuard {
            _permit: permit,
            _cleanup: cleanup,
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }
}

/// Transport fingerprint for one native `HostLink`. Any change to a host's transport mode,
/// base URL, credential reference, or Hermes home replaces the cached `HostLink`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostDialSpec {
    pub host_id: String,
    pub transport_mode: HostTransportMode,
    pub base_url: String,
    pub secret_ref: String,
    pub hermes_home: Option<String>,
}

impl HostDialSpec {
    pub fn from_host(host: &HostConfig) -> Self {
        Self {
            host_id: host.id.clone(),
            transport_mode: host.transport_mode(),
            base_url: host.base_url.trim().trim_end_matches('/').to_string(),
            secret_ref: host.secret_ref.clone(),
            hermes_home: host
                .hermes_home
                .clone()
                .filter(|h| !h.trim().is_empty()),
        }
    }
}

pub struct HostLink {
    host_id: String,
    hermes_home: Option<String>,
    dial_spec: Option<HostDialSpec>,
    emitter: EventEmitter,
    dialer: Arc<dyn HostDialer>,
    version: String,
    client_kind: &'static str,
    conn: tokio::sync::Mutex<Option<Arc<Conn>>>,
    ops: SessionOpLocks,
    state: Mutex<HostState>,
    stopped: AtomicBool,
    ids: AtomicU64,
    conn_ids: AtomicU64,
    /// Optional test override for the installed Hermes OpenRPC contract JSON text.
    contract_override: Mutex<Option<Option<String>>>,
    /// Per-query ETag cache for `native-http` GET requests (e.g. `/api/sessions` 304 fast path).
    etag_cache: Mutex<HashMap<String, (String, Value)>>,
    /// Live fallback model switch notices captured from WS `status.update` / `notice` events.
    model_events: Mutex<HashMap<String, Vec<Value>>>,
    model_event_seq: AtomicU64,
}

impl HostLink {
    pub fn new(
        host_id: &str,
        hermes_home: Option<String>,
        emitter: EventEmitter,
        dialer: Arc<dyn HostDialer>,
    ) -> Self {
        Self {
            host_id: host_id.to_string(),
            hermes_home,
            dial_spec: None,
            emitter,
            dialer,
            version: env!("CARGO_PKG_VERSION").to_string(),
            client_kind: if cfg!(feature = "desktop") {
                "desktop"
            } else {
                "webapp"
            },
            conn: tokio::sync::Mutex::new(None),
            ops: SessionOpLocks::new(),
            state: Mutex::new(HostState::default()),
            stopped: AtomicBool::new(false),
            ids: AtomicU64::new(1),
            conn_ids: AtomicU64::new(1),
            contract_override: Mutex::new(None),
            etag_cache: Mutex::new(HashMap::new()),
            model_events: Mutex::new(HashMap::new()),
            model_event_seq: AtomicU64::new(0),
        }
    }

    pub fn with_spec(
        spec: HostDialSpec,
        emitter: EventEmitter,
        dialer: Arc<dyn HostDialer>,
    ) -> Self {
        let mut link = Self::new(&spec.host_id, spec.hermes_home.clone(), emitter, dialer);
        link.dial_spec = Some(spec);
        link
    }

    fn matches_spec(&self, spec: &HostDialSpec) -> bool {
        self.dial_spec.as_ref() == Some(spec)
    }

    /// Clears cached refusal/unavailability backoff (for example after the user saves or replaces
    /// a host's session token in Settings) without tearing down a live connection or active runs.
    pub fn clear_auth_backoff(&self) {
        let mut state = self.lock();
        state.unavailable = None;
        state.refusal = None;
    }

    /// Permanently tears down this host link (e.g. when the host is removed or its address,
    /// transport mode, credential reference, or Hermes home changes) and prevents background
    /// reconnect attempts from respawning.
    pub fn shutdown(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.dialer.invalidate_channel();
        if let Ok(mut slot) = self.conn.try_lock() {
            if let Some(conn) = slot.take() {
                conn.fail_all();
                let _ = conn.tx.send(String::new());
            }
        }
        let mut state = self.lock();
        state.connected = false;
        state.connecting = false;
        state.recovering = false;
        state.unavailable = None;
        state.refusal = None;
    }

    pub(crate) fn lock(&self) -> std::sync::MutexGuard<'_, HostState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[cfg(test)]
    pub(crate) fn set_contract_override(&self, text: Option<String>) {
        if let Ok(mut slot) = self.contract_override.lock() {
            *slot = Some(text);
        }
    }

    fn read_contract_json(&self) -> Option<String> {
        if let Ok(slot) = self.contract_override.lock() {
            if let Some(overridden) = slot.as_ref() {
                return overridden.clone();
            }
        }
        // Remote gateways live on another computer; never read this computer's local Hermes
        // OpenRPC contract file for a remote host.
        if self.dialer.transport_kind() == NativeTransportKind::RemoteHttps {
            return None;
        }
        gateway_contract::read_installed_openrpc(self.hermes_home.as_deref())
    }

    fn frame(agent_id: &str, run_id: &str, seq: Option<i64>, data: Value) -> RunStreamPayload {
        RunStreamPayload {
            agent_id: agent_id.to_string(),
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
                Out::Turn(turn) => {
                    if let Some(admission) = admission_of(&turn.run_id) {
                        if let Some(run) = self.lock().runs.get_mut(admission) {
                            run.turn = Some(turn.clone());
                        }
                    }
                    self.emitter.emit("iris://session-turn", &turn);
                }
                Out::SubagentEvent(ev) => self.emitter.emit("iris://subagent-event", &ev),
                Out::Compaction(step) => self.emitter.emit("iris://session-compaction", &step),
                Out::SessionsChanged(payload) => {
                    self.invalidate_etag_prefix("/api/sessions");
                    self.emitter.emit("iris://sessions-changed", &payload);
                }
                Out::CronChanged(payload) => {
                    self.emitter.emit("iris://cron-changed", &payload);
                }
            }
        }
    }

    pub fn host_id(&self) -> &str {
        &self.host_id
    }

    pub fn is_connected(&self) -> bool {
        self.lock().connected
    }

    pub fn probe_succeeded(&self) -> bool {
        self.dialer.probe_succeeded() || self.lock().probe_succeeded
    }

    pub fn invalidate_etag_prefix(&self, prefix: &str) {
        if let Ok(mut cache) = self.etag_cache.lock() {
            cache.retain(|k, _| !k.starts_with(prefix));
        }
    }

    /// Executes any JSON-RPC method on this host's single shared WS connection.
    /// Attaches `"profile"` when `profile` is `Some(name)` (root/`default` omits it, and
    /// gateway-wide methods never carry `profile`).
    pub async fn rpc_call(
        self: &Arc<Self>,
        profile: Option<&str>,
        method: &str,
        mut params: Value,
        timeout: Duration,
    ) -> Result<Value, LinkError> {
        let conn = self.connection().await?;
        let gateway_wide = matches!(
            method,
            "runtime.describe" | "client.capabilities" | "gateway.ping" | "ping"
        );
        if !gateway_wide {
            if let Some(p) = profile
                .map(str::trim)
                .filter(|p| !p.is_empty() && !p.eq_ignore_ascii_case("default"))
            {
                if let Some(obj) = params.as_object_mut() {
                    obj.entry("profile".to_string())
                        .or_insert_with(|| Value::String(p.to_string()));
                }
            }
        }
        conn.call(method, params, timeout).await
    }

    /// Sends one authenticated `native-http` request to this host's native gateway origin:
    /// - `LocalNative`: loopback `api_origin` with `X-Hermes-Gateway-Ticket` (retries once on 401
    ///   or transport error by refreshing `tickets --serve`).
    /// - `RemoteNative`: remote `https://` base URL with `X-Hermes-Session-Token` (no redirects,
    ///   bounded body/timeout, clean 401/403/404/405/TLS error reporting, never touches `:8642`).
    pub async fn native_http(
        self: &Arc<Self>,
        http: &reqwest::Client,
        method: reqwest::Method,
        path_and_query: &str,
        profile: Option<&str>,
        body: Option<&Value>,
        if_none_match: Option<&str>,
        timeout: Duration,
    ) -> Result<NativeHttpResponse, LinkError> {
        let client = self.dialer.http_client_override().unwrap_or(http);
        for attempt in 0..2 {
            let grant = self.mint_http_ticket(profile).await?;
            let origin = grant.api_origin.trim_end_matches('/');
            let url = format!("{origin}{path_and_query}");
            let mut req = client
                .request(method.clone(), &url)
                .header(grant.auth.header_name(), grant.auth.header_value())
                .timeout(timeout);
            if let Some(etag) = if_none_match {
                req = req.header("If-None-Match", etag);
            }
            if let Some(payload) = body {
                req = req
                    .header(reqwest::header::CONTENT_TYPE, "application/json")
                    .json(payload);
            }
            let resp = match crate::loopback::send(req).await {
                Ok(resp) => resp,
                Err(_) if attempt == 0 && grant.auth.is_retryable_on_401() => {
                    // Transport error (e.g. local gateway restarted on a new ephemeral loopback port):
                    // drop the stale `tickets --serve` channel and re-attach once.
                    self.dialer.invalidate_channel();
                    continue;
                }
                Err(err) if grant.auth.is_session_token() => {
                    return match classify_reqwest_error(&err, path_and_query) {
                        DialError::Refused(reason) => Err(LinkError::Refused {
                            reason,
                            data: json!({ "permanent": true }),
                        }),
                        DialError::Retryable(reason) | DialError::Unsupported(reason) => {
                            Err(LinkError::Other(reason))
                        }
                    };
                }
                Err(_) => {
                    return Err(LinkError::Other(format!(
                        "native gateway request failed ({path_and_query})"
                    )));
                }
            };
            let status = resp.status().as_u16();
            // HTTP 304 Not Modified is the ETag cache hit response, not a redirect.
            if resp.status().is_redirection() && status != 304 {
                return Err(LinkError::Refused {
                    reason: format!(
                        "Gateway returned an unexpected redirect (HTTP {status}) ({path_and_query}). Redirects are not allowed for native gateway requests."
                    ),
                    data: json!({ "status": status, "permanent": true }),
                });
            }
            if status == 401 && attempt == 0 && grant.auth.is_retryable_on_401() {
                self.dialer.invalidate_channel();
                continue;
            }
            if grant.auth.is_session_token() {
                if matches!(status, 401 | 403) {
                    return Err(LinkError::Refused {
                        reason: format!(
                            "Remote gateway rejected the session token (HTTP {status}) ({path_and_query}). Check or update the session token in Settings → Hosts & gateways."
                        ),
                        data: json!({ "status": status, "permanent": true }),
                    });
                }
                let is_core_webapp_route = path_and_query == "/api/status"
                    || path_and_query.starts_with("/api/status?")
                    || path_and_query.starts_with("/api/webapp/");
                if is_core_webapp_route && matches!(status, 404 | 405) {
                    return Err(LinkError::Refused {
                        reason: format!(
                            "Remote gateway does not have the native webapp listener enabled (HTTP {status}) ({path_and_query}). Enable `webapp.enabled: true` on the remote Hermes gateway or switch this host to HTTP API (older mode) in Settings → Hosts & gateways."
                        ),
                        data: json!({ "status": status, "permanent": true }),
                    });
                }
            }
            let etag = resp
                .headers()
                .get(reqwest::header::ETAG)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let body = match read_body(resp, MAX_MESSAGES_BYTES).await {
                Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
                Err(err @ GatewayError::Api { .. }) => {
                    return Err(LinkError::Other(format!("{err} ({path_and_query})")));
                }
                Err(_) => String::new(),
            };
            return Ok(NativeHttpResponse { status, etag, body });
        }
        Err(LinkError::Other(format!(
            "native gateway request unauthorized ({path_and_query})"
        )))
    }

    /// Cached `native-http` GET using `ETag` / `If-None-Match` (`304 Not Modified` returns the
    /// cached parsed JSON immediately with zero payload parsing).
    pub async fn native_http_get_cached(
        self: &Arc<Self>,
        http: &reqwest::Client,
        path_and_query: &str,
        profile: Option<&str>,
        timeout: Duration,
    ) -> Result<Value, LinkError> {
        let cache_key = format!("{path_and_query}|{}", profile.unwrap_or("default"));
        let prev_etag = self
            .etag_cache
            .lock()
            .ok()
            .and_then(|c| c.get(&cache_key).map(|(etag, _)| etag.clone()));
        let resp = self
            .native_http(
                http,
                reqwest::Method::GET,
                path_and_query,
                profile,
                None,
                prev_etag.as_deref(),
                timeout,
            )
            .await?;
        if resp.status == 304 {
            if let Ok(cache) = self.etag_cache.lock() {
                if let Some((_, cached)) = cache.get(&cache_key) {
                    return Ok(cached.clone());
                }
            }
            // Cache evicted between check and 304; fetch uncached once.
            let fresh = self
                .native_http(
                    http,
                    reqwest::Method::GET,
                    path_and_query,
                    profile,
                    None,
                    None,
                    timeout,
                )
                .await?;
            return parse_native_http_json(&fresh, path_and_query);
        }
        let parsed = parse_native_http_json(&resp, path_and_query)?;
        if let Some(etag) = resp.etag {
            if let Ok(mut cache) = self.etag_cache.lock() {
                if cache.len() > 128 {
                    cache.clear();
                }
                cache.insert(cache_key, (etag, parsed.clone()));
            }
        }
        Ok(parsed)
    }

    pub fn model_events_for(&self, session_id: &str) -> Vec<Value> {
        self.model_events
            .lock()
            .ok()
            .and_then(|m| m.get(session_id).cloned())
            .unwrap_or_default()
    }

    fn push_model_event(&self, session_id: &str, event: Value) {
        if let Ok(mut map) = self.model_events.lock() {
            if map.len() > 256 && !map.contains_key(session_id) {
                map.clear();
            }
            let list = map.entry(session_id.to_string()).or_default();
            list.push(event);
            if list.len() > 20 {
                let drop_n = list.len() - 20;
                list.drain(0..drop_n);
            }
        }
    }

    fn record_fallback_notice(&self, session_id: &str, from_model: Option<&str>, from_provider: Option<&str>, to_model: Option<&str>, to_provider: Option<&str>, reason: Option<&str>) {
        let seq = self.model_event_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0);
        let event = json!({
            "seq": seq,
            "at": now,
            "kind": "fallback",
            "from": { "provider": from_provider, "model": from_model },
            "to": { "provider": to_provider, "model": to_model },
            "reason": reason,
        });
        self.push_model_event(session_id, event);
    }

    fn record_route_notice(&self, session_id: &str, parsed: &ParsedModelRoute) {
        let seq = self.model_event_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0);
        let event = json!({
            "seq": seq,
            "at": now,
            "kind": "routed",
            "route": parsed.route,
            "action": parsed.action,
            "from": { "provider": parsed.from_provider, "model": parsed.from_model },
            "to": { "provider": parsed.to_provider, "model": parsed.to_model },
            "effort": parsed.effort,
            "reason": parsed.reason,
        });
        self.push_model_event(session_id, event);
    }

    fn deliver(
        state: &mut HostState,
        admission: &str,
        payload: RunStreamPayload,
        out: &mut Vec<Out>,
    ) {
        let Some(run) = state.runs.get_mut(admission) else {
            return;
        };
        if run.subscribed {
            out.push(Out::Frame(payload));
        } else if run.held.len() < MAX_HELD_FRAMES {
            run.held.push_back(payload);
        }
    }

    /// Mints a fresh single-use `native-http` ticket (for `LocalNative`) or resolves the stored
    /// session token (for `RemoteNative`).
    pub async fn mint_http_ticket(
        &self,
        profile: Option<&str>,
    ) -> Result<HttpTicketGrant, LinkError> {
        self.dialer
            .mint_http(profile.map(str::to_string))
            .await
            .map_err(|err| match err {
                DialError::Unsupported(m) => LinkError::Unavailable(m),
                DialError::Refused(m) => LinkError::Refused {
                    reason: m,
                    data: json!({ "permanent": true }),
                },
                DialError::Retryable(m) => LinkError::Refused {
                    reason: m,
                    data: Value::Null,
                },
            })
    }

    pub async fn ensure_connected(self: &Arc<Self>) -> Result<(), LinkError> {
        self.connection().await.map(|_| ())
    }

    async fn connection(self: &Arc<Self>) -> Result<Arc<Conn>, LinkError> {
        if self.stopped.load(Ordering::SeqCst) {
            return Err(LinkError::Closed);
        }
        let mut slot = self.conn.lock().await;
        if let Some(conn) = slot.as_ref() {
            if conn.alive.load(Ordering::SeqCst) {
                return Ok(Arc::clone(conn));
            }
        }
        {
            let state = self.lock();
            if let Some((until, reason)) = state.unavailable.as_ref() {
                if Instant::now() < *until {
                    return if state.probe_succeeded {
                        Err(LinkError::Refused {
                            reason: reason.clone(),
                            data: Value::Null,
                        })
                    } else {
                        Err(LinkError::Unavailable(reason.clone()))
                    };
                }
            }
        }
        {
            self.lock().connecting = true;
        }
        // Box the TLS WebSocket dial future so callers (such as `web_server::dispatch_command`)
        // do not inline the rustls handshake state machine into their stack frames.
        match Box::pin(self.dial()).await {
            Ok(conn) => {
                if self.stopped.load(Ordering::SeqCst) {
                    conn.fail_all();
                    let _ = conn.tx.send(String::new());
                    let mut state = self.lock();
                    state.connecting = false;
                    state.connected = false;
                    state.connected_at = None;
                    return Err(LinkError::Closed);
                }
                *slot = Some(Arc::clone(&conn));
                let mut state = self.lock();
                state.connecting = false;
                state.unavailable = None;
                state.refusal = None;
                state.connected = true;
                state.connected_at = Some(Instant::now());
                drop(state);
                self.emitter.emit(
                    "iris://host-link-ready",
                    &json!({ "hostId": self.host_id }),
                );
                Ok(conn)
            }
            Err(err) => {
                *slot = None;
                if self.stopped.load(Ordering::SeqCst) {
                    let mut state = self.lock();
                    state.connecting = false;
                    state.connected = false;
                    state.connected_at = None;
                    return Err(LinkError::Closed);
                }
                let probe_ok = self.dialer.probe_succeeded() || self.lock().probe_succeeded;
                let mut state = self.lock();
                state.connecting = false;
                state.connected = false;
                state.connected_at = None;
                if probe_ok {
                    // Rule 1 / RemoteNative isolation: never fall back silently to HTTP API.
                    state.probe_succeeded = true;
                    let (reason, data) = match err {
                        LinkError::Refused { reason, data } => (reason, data),
                        LinkError::Unavailable(reason) => (reason, Value::Null),
                        other => (other.to_string(), Value::Null),
                    };
                    state.refusal = Some(reason.clone());
                    state.unavailable =
                        Some((Instant::now() + REFUSAL_RETRY_AFTER, reason.clone()));
                    Err(LinkError::Refused { reason, data })
                } else {
                    let reason = match &err {
                        LinkError::Unavailable(reason) => reason.clone(),
                        LinkError::Refused { reason, .. } => reason.clone(),
                        other => other.to_string(),
                    };
                    state.unavailable = Some((Instant::now() + RETRY_AFTER, reason.clone()));
                    Err(LinkError::Unavailable(reason))
                }
            }
        }
    }

    async fn dial(self: &Arc<Self>) -> Result<Arc<Conn>, LinkError> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        use tokio_tungstenite::tungstenite::http::HeaderValue;
        use tokio_tungstenite::tungstenite::{Error as WsError, Message};

        let is_remote = self.dialer.transport_kind() == NativeTransportKind::RemoteHttps;
        let grant = self.dialer.dial_ws().await.map_err(|err| match err {
            DialError::Unsupported(m) => LinkError::Unavailable(m),
            DialError::Refused(m) => LinkError::Refused {
                reason: m,
                data: if is_remote {
                    json!({ "permanent": true })
                } else {
                    Value::Null
                },
            },
            DialError::Retryable(m) => LinkError::Refused {
                reason: m,
                data: Value::Null,
            },
        })?;
        if grant.probe_succeeded {
            self.lock().probe_succeeded = true;
        }

        let (stream, connector) = match grant.transport {
            NativeTransportKind::LocalLoopback => {
                let address = loopback_ws_address(&grant.url).ok_or_else(|| {
                    LinkError::Unavailable(
                        "the gateway's session connection is not on this computer".into(),
                    )
                })?;
                let stream = match tokio::time::timeout(
                    Duration::from_secs(8),
                    crate::loopback::connect_loopback(&address),
                )
                .await
                {
                    Ok(Ok(stream)) => stream,
                    Ok(Err(e)) => {
                        // Gateway may have restarted on a new ephemeral port; drop stale ticket channel.
                        self.dialer.invalidate_channel();
                        return Err(LinkError::Unavailable(format!(
                            "the gateway's session connection could not be reached ({e})"
                        )));
                    }
                    Err(_) => {
                        self.dialer.invalidate_channel();
                        return Err(LinkError::Unavailable(
                            "the gateway's session connection did not answer".into(),
                        ));
                    }
                };
                (stream, Some(tokio_tungstenite::Connector::Plain))
            }
            NativeTransportKind::RemoteHttps => {
                let target = remote_wss_connect_target(&grant.url).map_err(|reason| {
                    LinkError::Refused {
                        reason,
                        data: json!({ "permanent": true }),
                    }
                })?;
                let stream = match tokio::time::timeout(
                    Duration::from_secs(8),
                    tokio::net::TcpStream::connect(&target),
                )
                .await
                {
                    Ok(Ok(stream)) => stream,
                    Ok(Err(e)) => {
                        return Err(LinkError::Refused {
                            reason: format!(
                                "Could not connect to remote gateway WebSocket ({e})."
                            ),
                            data: Value::Null,
                        });
                    }
                    Err(_) => {
                        return Err(LinkError::Refused {
                            reason: "Remote gateway WebSocket did not answer in time.".into(),
                            data: Value::Null,
                        });
                    }
                };
                (stream, self.dialer.tls_connector())
            }
        };

        let _ = stream.set_nodelay(true);
        let mut request = grant
            .url
            .as_str()
            .into_client_request()
            .map_err(|_| {
                LinkError::Unavailable("the gateway's session address could not be read".into())
            })?;
        let offered = HeaderValue::from_str(&grant.protocols.join(", ")).map_err(|_| {
            LinkError::Unavailable("the gateway's session ticket could not be used".into())
        })?;
        request
            .headers_mut()
            .insert("Sec-WebSocket-Protocol", offered);

        let (socket, response) = match tokio::time::timeout(
            WS_OPEN_TIMEOUT,
            tokio_tungstenite::client_async_tls_with_config(request, stream, None, connector),
        )
        .await
        {
            Ok(Ok(pair)) => pair,
            Ok(Err(ws_err)) => {
                self.dialer.invalidate_channel();
                if grant.transport == NativeTransportKind::RemoteHttps {
                    return Err(match ws_err {
                        WsError::Http(resp) => {
                            let status = resp.status().as_u16();
                            if resp.status().is_redirection() {
                                LinkError::Refused {
                                    reason: format!(
                                        "Remote gateway returned an unexpected redirect (HTTP {status}) on /api/ws. Redirects are not allowed for remote native connections."
                                    ),
                                    data: json!({ "status": status, "permanent": true }),
                                }
                            } else if matches!(status, 401 | 403) {
                                LinkError::Refused {
                                    reason: format!(
                                        "Remote gateway rejected the WebSocket ticket (HTTP {status}). Check or update the session token in Settings → Hosts & gateways."
                                    ),
                                    data: json!({ "status": status, "permanent": true }),
                                }
                            } else if matches!(status, 404 | 405) {
                                LinkError::Refused {
                                    reason: format!(
                                        "Remote gateway WebSocket endpoint /api/ws is unavailable (HTTP {status}). Enable `webapp.enabled: true` on the remote Hermes gateway or switch this host to HTTP API (older mode) in Settings → Hosts & gateways."
                                    ),
                                    data: json!({ "status": status, "permanent": true }),
                                }
                            } else {
                                LinkError::Refused {
                                    reason: format!(
                                        "Remote gateway refused the WebSocket handshake (HTTP {status})."
                                    ),
                                    data: json!({ "status": status }),
                                }
                            }
                        }
                        WsError::Tls(tls_err) => LinkError::Refused {
                            reason: format!(
                                "TLS verification failed while connecting to remote gateway WebSocket: {tls_err}"
                            ),
                            data: json!({ "permanent": true }),
                        },
                        other => {
                            let msg = other.to_string();
                            if is_tls_error_message(&msg) {
                                LinkError::Refused {
                                    reason: format!(
                                        "TLS verification failed while connecting to remote gateway WebSocket: {msg}"
                                    ),
                                    data: json!({ "permanent": true }),
                                }
                            } else {
                                LinkError::Refused {
                                    reason: format!(
                                        "Remote gateway WebSocket handshake failed ({msg})."
                                    ),
                                    data: Value::Null,
                                }
                            }
                        }
                    });
                }
                return Err(LinkError::Unavailable(
                    "the gateway refused the session connection".into(),
                ));
            }
            Err(_) => {
                self.dialer.invalidate_channel();
                return Err(if grant.transport == NativeTransportKind::RemoteHttps {
                    LinkError::Refused {
                        reason: "Remote gateway did not accept the WebSocket handshake in time."
                            .into(),
                        data: Value::Null,
                    }
                } else {
                    LinkError::Unavailable(
                        "the gateway did not accept the session connection in time".into(),
                    )
                });
            }
        };
        let chosen = response
            .headers()
            .get("Sec-WebSocket-Protocol")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if chosen != PROTOCOL {
            return Err(LinkError::Unavailable(
                "the gateway does not speak the session protocol Iris speaks".into(),
            ));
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
                if text.is_empty() || sink.send(Message::text(text)).await.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });

        let reader_conn = Arc::clone(&conn);
        let reader_host = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(message) = source.next().await {
                if reader_host.stopped.load(Ordering::SeqCst) {
                    break;
                }
                let text = match message {
                    Ok(Message::Text(text)) => text.as_str().to_string(),
                    Ok(Message::Close(_)) | Err(_) => break,
                    Ok(_) => continue,
                };
                if let Ok(mut at) = reader_conn.last_inbound.lock() {
                    *at = Instant::now();
                }
                let Ok(frame) = parse_json::<Value>(text.as_bytes(), MAX_MESSAGES_BYTES) else {
                    continue;
                };
                reader_host.on_frame(&reader_conn, frame);
            }
            reader_conn.fail_all();
            reader_host.on_disconnect(reader_conn.id);
        });

        // Heartbeat + wake-grace + busy-work stall-probe task (Proof E §C).
        let beat_conn = Arc::clone(&conn);
        let beat_host = Arc::clone(self);
        tokio::spawn(async move {
            let mut last_tick = Instant::now();
            let mut last_wall = SystemTime::now();
            let mut prev_tick_late = false;
            let mut grace_probe_sent = false;
            let mut stall_failures: u32 = 0;

            loop {
                tokio::time::sleep(HEARTBEAT_EVERY).await;
                if !beat_conn.alive.load(Ordering::SeqCst) {
                    break;
                }
                let now = Instant::now();
                let wall_now = SystemTime::now();
                let tick_gap = now.saturating_duration_since(last_tick);
                let wall_gap = wall_now.duration_since(last_wall).unwrap_or_default();
                let late = detect_tick_or_wall_wake(tick_gap, wall_gap, LATE_TICK_THRESHOLD);
                let stalled_locally = late && !prev_tick_late;
                last_tick = now;
                last_wall = wall_now;
                prev_tick_late = late;

                let silent = beat_conn
                    .last_inbound
                    .lock()
                    .map(|at| at.elapsed())
                    .unwrap_or_default();

                if silent < HEARTBEAT_EVERY && !stalled_locally {
                    grace_probe_sent = false;
                    stall_failures = 0;
                }

                // On OS sleep/wake (monotonic or wall-clock jump), run an immediate bounded
                // liveness probe so a surviving socket stays open and a dead half-open socket
                // tears down and reconnects in seconds rather than waiting for HEARTBEAT_DEAD.
                if stalled_locally && !grace_probe_sent {
                    let wake_ok = match beat_conn
                        .call("gateway.ping", json!({}), LIVENESS_PROBE_TIMEOUT)
                        .await
                    {
                        Ok(_) | Err(LinkError::Refused { .. }) => true,
                        Err(_) => false,
                    };
                    if wake_ok {
                        grace_probe_sent = false;
                        stall_failures = 0;
                        continue;
                    }
                    stall_failures += 1;
                    let working = beat_host.lock().working_session_count();
                    if decide_liveness_force_close(working, stall_failures) {
                        beat_conn.fail_all();
                        let _ = beat_conn.tx.send(String::new());
                        break;
                    }
                    tokio::time::sleep(LIVENESS_REPROBE_DELAY).await;
                    if !beat_conn.alive.load(Ordering::SeqCst) {
                        break;
                    }
                    let reprobe_ok = match beat_conn
                        .call("gateway.ping", json!({}), LIVENESS_PROBE_TIMEOUT)
                        .await
                    {
                        Ok(_) | Err(LinkError::Refused { .. }) => true,
                        Err(_) => false,
                    };
                    if reprobe_ok {
                        grace_probe_sent = false;
                        stall_failures = 0;
                        continue;
                    }
                    beat_conn.fail_all();
                    let _ = beat_conn.tx.send(String::new());
                    break;
                }

                if silent >= HEARTBEAT_DEAD {
                    if !stalled_locally || grace_probe_sent {
                        beat_conn.fail_all();
                        let _ = beat_conn.tx.send(String::new());
                        break;
                    }
                    grace_probe_sent = true;
                }

                // Stall probe when a request is waiting and silence >= 1 interval.
                let pending = beat_conn.pending_count();
                if pending > 0 && silent >= HEARTBEAT_EVERY {
                    let probe_ok = match beat_conn
                        .call("gateway.ping", json!({}), LIVENESS_PROBE_TIMEOUT)
                        .await
                    {
                        Ok(_) => true,
                        // Older backends return -32601; any answer proves the socket is alive.
                        Err(LinkError::Refused { .. }) => true,
                        Err(_) => false,
                    };
                    if probe_ok {
                        stall_failures = 0;
                        continue;
                    }
                    stall_failures += 1;
                    let working = beat_host.lock().working_session_count();
                    if decide_liveness_force_close(working, stall_failures) {
                        beat_conn.fail_all();
                        let _ = beat_conn.tx.send(String::new());
                        break;
                    }
                    // Deferred: one bounded re-probe after LIVENESS_REPROBE_DELAY.
                    tokio::time::sleep(LIVENESS_REPROBE_DELAY).await;
                    if !beat_conn.alive.load(Ordering::SeqCst) {
                        break;
                    }
                    let reprobe_ok = match beat_conn
                        .call("gateway.ping", json!({}), LIVENESS_PROBE_TIMEOUT)
                        .await
                    {
                        Ok(_) | Err(LinkError::Refused { .. }) => true,
                        Err(_) => false,
                    };
                    if reprobe_ok {
                        stall_failures = 0;
                    } else {
                        stall_failures += 1;
                        let working_now = beat_host.lock().working_session_count();
                        if decide_liveness_force_close(working_now, stall_failures) {
                            beat_conn.fail_all();
                            let _ = beat_conn.tx.send(String::new());
                            break;
                        }
                    }
                    continue;
                }

                // Regular keepalive ping (bypasses the serial control lane on the gateway).
                let ping = Arc::clone(&beat_conn);
                tokio::spawn(async move {
                    let _ = ping
                        .call("gateway.ping", json!({}), Duration::from_secs(20))
                        .await;
                });
            }
        });

        // `runtime.describe` is gateway-wide and must NOT carry `profile` (Phase 0 Proof A).
        let describe = match conn.call("runtime.describe", json!({}), CALL_TIMEOUT).await {
            Ok(value) => value,
            Err(err) => {
                conn.fail_all();
                self.dialer.invalidate_channel();
                return Err(LinkError::Unavailable(format!(
                    "the gateway did not describe its session connection ({err})"
                )));
            }
        };
        let list = |value: Option<&Value>| -> Vec<String> {
            value
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default()
        };
        let sources = list(describe.pointer("/session_create/sources"));
        let parameters = list(describe.pointer("/session_create/parameters"));
        let capabilities = list(describe.get("capabilities"));
        if !sources.iter().any(|s| s == SESSION_SOURCE) {
            conn.fail_all();
            return Err(LinkError::Unavailable(
                "this gateway does not offer sessions to other clients".into(),
            ));
        }

        // Contract drift check against Iris's generated contract (`gateway_contract.rs`).
        let installed_openrpc = self.read_contract_json();
        let contract_report = check_contract(&describe, installed_openrpc.as_deref());
        let voice_aside = installed_openrpc.as_deref().is_some_and(schema_takes_voice_aside);

        // Advertise server->client request handling so the gateway never auto-fails approvals/clarify.
        let caps_req = ClientCapabilitiesParams {
            server_requests: Some(true),
            ..Default::default()
        };
        let _ = conn
            .call(
                "client.capabilities",
                serde_json::to_value(caps_req).unwrap_or_else(|_| json!({ "server_requests": true })),
                Duration::from_secs(10),
            )
            .await;

        if capabilities.iter().any(|c| c == "client-identity-v1") {
            let identity = ClientIdentity {
                name: CLIENT_NAME.to_string(),
                version: Some(self.version.clone()),
                kind: Some(self.client_kind.to_string()),
            };
            let label = ClientCapabilitiesParams {
                client: Some(identity),
                ..Default::default()
            };
            let _ = conn
                .call(
                    "client.capabilities",
                    serde_json::to_value(label).unwrap_or_else(|_| json!({})),
                    Duration::from_secs(10),
                )
                .await;
        }
        {
            let mut state = self.lock();
            state.sources = sources;
            state.create_parameters = parameters;
            state.capabilities = capabilities;
            state.contract_report = Some(contract_report);
            state.voice_aside = voice_aside;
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
                    let out = self.on_event(conn.id, None, params, false);
                    self.send_out(out);
                }
            }
            (Some(_), Some(id)) if !id.is_null() => {
                let refusal = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": "not supported by this client" }
                });
                let _ = conn.tx.send(refusal.to_string());
            }
            _ => {}
        }
    }

    /// Applies one event of the host connection. When `explicit_agent` is `Some`, routes directly
    /// to that agent (replay); otherwise resolves the owning agent from `HostState`.
    fn on_event(
        &self,
        conn_id: u64,
        explicit_agent: Option<&str>,
        params: &Value,
        replay: bool,
    ) -> Vec<Out> {
        let mut out = Vec::new();
        let Some(kind) = params.get("type").and_then(Value::as_str) else {
            return out;
        };
        let null = Value::Null;
        let payload = params.get("payload").unwrap_or(&null);

        if kind == "gateway.ready" {
            let mut state = self.lock();
            if payload.get("heartbeat").and_then(Value::as_bool) == Some(true) {
                state.heartbeat_advertised = true;
            }
            if payload.get("resumed_handshake").and_then(Value::as_bool) == Some(true) {
                state.resumed_handshake = true;
            }
            if let Some(epoch) = payload.get("replay_epoch").and_then(Value::as_str) {
                if !epoch.is_empty() {
                    state.process_replay_epoch = Some(epoch.to_string());
                }
            }
            return out;
        }

        if matches!(kind, "sessions.changed" | "session.title") {
            let sid = params
                .get("session_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    payload
                        .get("session_id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                });
            let title = payload.get("title").and_then(Value::as_str);
            let mut ev = json!({
                "hostId": self.host_id,
                "type": kind,
                "sessionId": sid,
                "title": title,
            });
            if let Some(obj) = ev.as_object_mut() {
                if let Some(changes) = payload.get("changes").filter(|v| v.is_array()) {
                    obj.insert("changes".to_string(), changes.clone());
                }
                if let Some(full) = payload.get("full_refresh").and_then(Value::as_bool) {
                    obj.insert("fullRefresh".to_string(), Value::Bool(full));
                }
            }
            out.push(Out::SessionsChanged(ev));
            return out;
        }
        if kind == "cron.changed" {
            out.push(Out::CronChanged(json!({ "hostId": self.host_id })));
            return out;
        }

        let Some(session_id) = params.get("session_id").and_then(Value::as_str) else {
            return out;
        };
        let seq = params.get("seq").and_then(Value::as_i64);
        let replay_epoch = params.get("replay_epoch").and_then(Value::as_str);
        let admission = params
            .get("admission_id")
            .and_then(Value::as_str)
            .or_else(|| payload.get("admission_id").and_then(Value::as_str))
            .map(str::to_string);

        let mut guard = self.lock();
        let state = &mut *guard;

        let agent_id = match explicit_agent {
            Some(a) => a.to_string(),
            None => match state.resolve_event_agent(session_id, admission.as_deref(), replay_epoch) {
                Some(a) => a,
                None => return out,
            },
        };
        let key = SessionKey::new(&agent_id, session_id);

        // Hold barrier: park live seq-bearing events while `session.resume` is in flight.
        if !replay && seq.is_some() {
            if let Some(parked) = state.attach_holds.get_mut(&key) {
                parked.push(params.clone());
                return out;
            }
        }

        let Some(track) = state.sessions.get_mut(&key) else {
            return out;
        };
        if track.conn != conn_id && !replay {
            return out;
        }
        if !replay {
            if let Some(epoch) = replay_epoch.filter(|e| !e.is_empty()) {
                if track.replay_epoch.as_deref() != Some(epoch) {
                    if track.replay_epoch.is_some() {
                        track.last_seq = 0;
                    }
                    track.replay_epoch = Some(epoch.to_string());
                }
            }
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
        if let Some((step, elapsed)) = track.compaction_step(kind, payload) {
            out.push(Out::Compaction(SessionCompaction {
                agent_id: agent_id.clone(),
                session_id: session_id.to_string(),
                state: step,
                elapsed_ms: elapsed.as_millis() as u64,
            }));
        }
        let mut pending_route_frame: Option<Value> = None;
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
            "status.update" | "notice" => {
                if is_model_route_status(payload) {
                    // Record temporary tool-route transitions separately from fallback events
                    // without mutating `track.model` or `track.provider` (the session's primary model).
                    let parsed = parse_model_route_status(
                        payload,
                        track.model.as_deref(),
                        track.provider.as_deref(),
                    );
                    self.record_route_notice(session_id, &parsed);
                    pending_route_frame = Some(build_model_route_stream_event(
                        payload,
                        track.model.as_deref(),
                        track.provider.as_deref(),
                    ));
                } else {
                    let status_kind = payload.get("kind").and_then(Value::as_str).unwrap_or("");
                    let msg = payload
                        .get("message")
                        .or_else(|| payload.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if status_kind == "fallback" || msg.contains("could not respond (") {
                        // The notice names both models; the session's own model is only the
                        // failed one, never the target (Hermes moves the agent before it
                        // announces the switch).
                        let parsed = parse_fallback_notice(msg).unwrap_or_default();
                        let from_model = parsed.from_model.or_else(|| track.model.clone());
                        let from_provider = parsed.from_provider.or_else(|| track.provider.clone());
                        let to_model = payload
                            .get("model")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or(parsed.to_model);
                        let to_provider = payload
                            .get("provider")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or(parsed.to_provider);
                        let reason = parsed
                            .reason
                            .or_else(|| (!msg.trim().is_empty()).then(|| cap(msg.trim())));
                        self.record_fallback_notice(
                            session_id,
                            from_model.as_deref(),
                            from_provider.as_deref(),
                            to_model.as_deref(),
                            to_provider.as_deref(),
                            reason.as_deref(),
                        );
                    }
                }
            }
            _ => {}
        }

        // Sub-agent lifecycle events are session-scoped: background children continue emitting
        // `subagent.*` with `execution={}` (`admission == None`) after the spawning parent turn
        // finishes, so publish them before gating on an active admission.
        if kind.starts_with("subagent.") {
            if let Some(data) = translate_subagent_event(kind, payload) {
                out.push(Out::SubagentEvent(SessionSubagentEvent {
                    agent_id: agent_id.clone(),
                    session_id: session_id.to_string(),
                    seq,
                    event: data,
                }));
            }
        }

        let admission = match admission {
            Some(admission) => admission,
            None => {
                if let Some(route_frame) = pending_route_frame.take() {
                    if let Some(active) = track.active.clone() {
                        let frame = Self::frame(&agent_id, &run_id_of(&active), seq, route_frame);
                        Self::deliver(state, &active, frame, &mut out);
                    }
                    return out;
                }
                if kind == "error" {
                    if let Some(active) = track.active.take() {
                        track.running = false;
                        let message = text_of(payload.get("message"))
                            .unwrap_or_else(|| "The session reported an error.".into());
                        if let Some(run) = state.runs.get_mut(&active) {
                            if !run.status.is_terminal() {
                                run.status = RunStatus::Failed;
                                run.error = Some(message.clone());
                                let frame = Self::frame(
                                    &agent_id,
                                    &run_id_of(&active),
                                    None,
                                    json!({ "event": "message.complete", "status": "failed", "error": message }),
                                );
                                Self::deliver(state, &active, frame, &mut out);
                            }
                        }
                    }
                }
                return out;
            }
        };
        let run_id = run_id_of(&admission);

        if let Some(route_frame) = pending_route_frame.take() {
            if state.runs.contains_key(&admission) {
                let frame = Self::frame(&agent_id, &run_id, seq, route_frame);
                Self::deliver(state, &admission, frame, &mut out);
            } else if let Some(active) = track.active.clone() {
                let frame = Self::frame(&agent_id, &run_id_of(&active), seq, route_frame);
                Self::deliver(state, &active, frame, &mut out);
            }
            return out;
        }

        if !state.runs.contains_key(&admission) {
            let is_turn_event = matches!(
                kind,
                "message.start"
                    | "message.complete"
                    | "error"
                    | "message.delta"
                    | "message.interim"
                    | "reasoning.delta"
                    | "reasoning.available"
                    | "tool.start"
                    | "tool.complete"
                    | "approval.request"
                    | "clarify.request"
            );
            if !is_turn_event {
                return out;
            }
            let automation = payload.get("display_kind").and_then(Value::as_str).is_some();
            let mut run = RunTrack::new(&agent_id, session_id, RunStatus::Running);
            run.baseline = track.counters;
            if !automation
                && track.expecting_remaining() > 0
                && matches!(kind, "message.start" | "message.complete" | "error")
            {
                track.claim_from_event(&admission, matches!(kind, "message.complete" | "error"));
                state.add_run(&admission, run);
            } else if matches!(kind, "message.complete" | "error") {
                return out;
            } else {
                state.add_run(&admission, run);
                out.push(Out::Turn(SessionTurn {
                    agent_id: agent_id.clone(),
                    session_id: session_id.to_string(),
                    run_id: run_id.clone(),
                    origin: if automation { "automation" } else { "external" }.to_string(),
                    display_kind: payload
                        .get("display_kind")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    display_text: payload
                        .get("display_text")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    text: payload.get("text").and_then(Value::as_str).map(cap),
                    in_progress: kind != "message.start",
                }));
            }
        }
        let Some(track) = state.sessions.get_mut(&key) else {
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
                    track.running = false;
                }
                track
                    .prompts
                    .retain(|_, p| p.admission.as_deref() != Some(admission.as_str()));
                let usage_model = payload
                    .pointer("/usage/model")
                    .and_then(Value::as_str)
                    .map(str::to_string);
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
                let frame = terminal_frame(
                    payload,
                    usage,
                    usage_model.as_deref(),
                    provider.as_deref(),
                );
                run.output = frame
                    .get("output")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                run.error = frame
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                run.persisted = frame
                    .get("persisted")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                Some(frame)
            }
            "error" => {
                if track.active.as_deref() == Some(admission.as_str()) {
                    track.active = None;
                    track.running = false;
                }
                track
                    .prompts
                    .retain(|_, p| p.admission.as_deref() != Some(admission.as_str()));
                let Some(run) = state.runs.get_mut(&admission) else {
                    return out;
                };
                if run.status.is_terminal() {
                    return out;
                }
                let message = text_of(payload.get("message"))
                    .or_else(|| text_of(payload.get("error")))
                    .or_else(|| text_of(payload.get("text")))
                    .unwrap_or_else(|| "The session reported an error.".into());
                run.status = RunStatus::Failed;
                run.error = Some(message.clone());
                Some(json!({ "event": "message.complete", "status": "failed", "error": message }))
            }
            "approval.request" | "clarify.request" => {
                if let Some(prompt_id) = payload.get("prompt_id").and_then(Value::as_str) {
                    track.prompts.insert(
                        prompt_id.to_string(),
                        Prompt {
                            kind: if kind == "approval.request" {
                                "approval"
                            } else {
                                "clarify"
                            }
                            .to_string(),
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
            let frame = Self::frame(&agent_id, &run_id, seq, data);
            Self::deliver(state, &admission, frame, &mut out);
        }
        out
    }

    fn on_disconnect(self: &Arc<Self>, conn_id: u64) {
        // Drop cached ETags on disconnect so a restarted gateway never hits a stale ETag.
        if let Ok(mut cache) = self.etag_cache.lock() {
            cache.clear();
        }
        let needs_recovery = {
            let mut state = self.lock();
            // Stable-open gate (Proof E §D): reset backoff only if the socket stayed up >= 5 s.
            if state
                .connected_at
                .is_some_and(|at| at.elapsed() >= RECONNECT_STABLE_OPEN)
            {
                state.reconnect_attempts = 0;
            }
            state.connected = false;
            state.connected_at = None;
            state.attach_holds.clear();
            for track in state.sessions.values_mut() {
                if track.conn == conn_id {
                    track.conn = 0;
                    track.in_flight = 0;
                    track.claimed_events.clear();
                }
            }
            let busy =
                state.runs.values().any(|r| !r.status.is_terminal()) || !state.watched.is_empty();
            // Any host that passed the native probe also recovers while idle so gateway push
            // events (`sessions.changed`, `cron.changed`) stay alive across gateway restarts.
            if !self.stopped.load(Ordering::SeqCst)
                && (busy || state.probe_succeeded)
                && !state.recovering
            {
                state.recovering = true;
                true
            } else {
                false
            }
        };
        if needs_recovery {
            let host = Arc::clone(self);
            tokio::spawn(async move { host.recover().await });
        }
    }

    /// Reconnects using a fresh ticket (from `tickets --serve` for local hosts or
    /// `POST /api/webapp/socket-ticket?socket=gateway` for remote hosts) with full-jitter
    /// exponential backoff, then re-subscribes watched sessions and reconciles unfinished turns.
    async fn recover(self: Arc<Self>) {
        let mut connected_conn: Option<Arc<Conn>> = None;
        let mut unfinished: Vec<(String, String, Option<String>)> = Vec::new();
        let mut watched: Vec<(String, Option<String>, String)> = Vec::new();
        for _ in 0..RECOVER_ATTEMPTS {
            if self.stopped.load(Ordering::SeqCst) {
                self.lock().recovering = false;
                return;
            }
            let attempt = {
                let mut state = self.lock();
                let current = state.reconnect_attempts;
                state.reconnect_attempts = state.reconnect_attempts.saturating_add(1);
                // Recovery keeps its own backoff pace; clear caller-level retry pause.
                state.unavailable = None;
                current
            };
            let delay_ms = reconnect_backoff_ms(
                attempt,
                RECONNECT_BASE_MS,
                RECONNECT_CAP_MS,
                pseudo_jitter_unit(&self.ids),
            )
            .max(10);
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            if self.stopped.load(Ordering::SeqCst) {
                self.lock().recovering = false;
                return;
            }
            match self.connection().await {
                Ok(conn) => {
                    let mut state = self.lock();
                    if conn.alive.load(Ordering::SeqCst) {
                        state.recovering = false;
                        unfinished = state
                            .runs
                            .iter()
                            .filter(|(_, r)| !r.status.is_terminal())
                            .map(|(admission, r)| {
                                let prof = state
                                    .sessions
                                    .get(&SessionKey::new(&r.agent_id, &r.session_id))
                                    .and_then(|t| t.profile.clone());
                                (admission.clone(), r.agent_id.clone(), prof)
                            })
                            .collect();
                        watched = state.watched.iter().cloned().collect();
                        connected_conn = Some(conn);
                        break;
                    }
                    // Socket dropped between dial() and taking state lock while recovering == true;
                    // on_disconnect skipped spawning a replacement task, so keep retrying in this loop.
                }
                Err(LinkError::Refused { data, .. })
                    if data.get("permanent").and_then(Value::as_bool) == Some(true) =>
                {
                    // Permanent auth/config refusal (e.g. 401/403/404/405/plain http/TLS error):
                    // stop retrying so we don't hammer the remote gateway.
                    break;
                }
                Err(LinkError::Closed) => {
                    self.lock().recovering = false;
                    return;
                }
                Err(_) => {}
            }
        }
        let Some(conn) = connected_conn else {
            let unfinished: Vec<(String, String)> = {
                let mut state = self.lock();
                state.recovering = false;
                state
                    .runs
                    .iter()
                    .filter(|(_, r)| !r.status.is_terminal())
                    .map(|(admission, r)| (admission.clone(), r.agent_id.clone()))
                    .collect()
            };
            let out: Vec<Out> = unfinished
                .iter()
                .map(|(admission, agent_id)| {
                    Out::Frame(RunStreamPayload {
                        agent_id: agent_id.clone(),
                        run_id: run_id_of(admission),
                        kind: "error".to_string(),
                        frame: None,
                        error: Some(
                            "The session connection to the gateway was lost.".to_string(),
                        ),
                    })
                })
                .collect();
            self.send_out(out);
            return;
        };
        if !unfinished.is_empty() {
            let concurrency = unfinished.len().min(RECOVER_CONCURRENCY);
            futures_util::stream::iter(unfinished)
                .map(|(admission, agent_id, profile)| {
                    let host = Arc::clone(&self);
                    let conn = Arc::clone(&conn);
                    async move {
                        if !conn.alive.load(Ordering::SeqCst) {
                            return;
                        }
                        let _ = host
                            .reconcile_on_conn(&conn, &agent_id, profile.as_deref(), &admission)
                            .await;
                    }
                })
                .buffer_unordered(concurrency)
                .collect::<Vec<()>>()
                .await;
        }
        if !conn.alive.load(Ordering::SeqCst) {
            return;
        }
        if !watched.is_empty() {
            let concurrency = watched.len().min(RECOVER_CONCURRENCY);
            futures_util::stream::iter(watched)
                .map(|(agent_id, profile, session_id)| {
                    let host = Arc::clone(&self);
                    let conn = Arc::clone(&conn);
                    async move {
                        if !conn.alive.load(Ordering::SeqCst) {
                            return;
                        }
                        let _ = host
                            .attach_session_on_conn(
                                &conn,
                                &agent_id,
                                profile.as_deref(),
                                &session_id,
                                false,
                            )
                            .await;
                    }
                })
                .buffer_unordered(concurrency)
                .collect::<Vec<()>>()
                .await;
        }
        if !conn.alive.load(Ordering::SeqCst) {
            return;
        }
        // Prompt open views to reconcile session metadata after a gateway restart/update.
        self.send_out(vec![Out::SessionsChanged(json!({
            "hostId": self.host_id,
            "type": "host.reconnected",
        }))]);
    }

    // --- per-session helpers on the shared host connection -----------------------------

    fn apply_snapshot(
        &self,
        conn_id: u64,
        agent_id: &str,
        profile: Option<&str>,
        session_id: &str,
        snapshot: &Value,
    ) -> (Vec<Out>, Option<(String, Option<String>, i64)>) {
        let mut out = Vec::new();
        let mut inflight_replay: Option<(String, Option<String>, i64)> = None;
        let key = SessionKey::new(agent_id, session_id);
        let mut guard = self.lock();
        let state = &mut *guard;
        state
            .session_owners
            .insert(session_id.to_string(), agent_id.to_string());
        let track = state.sessions.entry(key.clone()).or_default();
        track.profile = profile.map(str::to_string);
        let int = |k: &str| snapshot.get(k).and_then(Value::as_i64);
        let info = |k: &str| {
            snapshot
                .pointer(&format!("/info/{k}"))
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        };
        let fresh = track.conn != conn_id;
        let snap_last_seq = int("last_sequence").unwrap_or(0);
        let prev_epoch = track.replay_epoch.clone();
        let next_epoch = snapshot
            .get("replay_epoch")
            .and_then(Value::as_str)
            .filter(|e| !e.is_empty())
            .map(str::to_string);
        let epoch_changed = (prev_epoch.is_some() && next_epoch.is_some() && prev_epoch != next_epoch)
            || (fresh && snap_last_seq < track.last_seq);
        track.conn = conn_id;
        track.replay_epoch = next_epoch;
        if fresh || epoch_changed {
            // Its end may have been announced while the connection was down. One still running is
            // announced again within a minute.
            if let Some(since) = track.compacting_since.take() {
                out.push(Out::Compaction(SessionCompaction {
                    agent_id: agent_id.to_string(),
                    session_id: session_id.to_string(),
                    state: CompactionState::Ended,
                    elapsed_ms: since.elapsed().as_millis() as u64,
                }));
            }
        }
        if epoch_changed {
            // The gateway restarted or rotated its replay stream: old sequence numbers and
            // prompt IDs belong to the dead process, so reset the watermark and stale prompts.
            track.last_seq = 0;
            track.prompts.clear();
            track.active = None;
        }
        track.generation = track.generation.max(int("execution_generation").unwrap_or(0));
        track.revision = track.revision.max(int("revision").unwrap_or(0));
        track.running = snapshot
            .get("running")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        track.model = info("model").or(track.model.take());
        track.provider = info("provider").or(track.provider.take());
        track.effort = info("reasoning_effort").or(track.effort.take());
        track.fast = snapshot.pointer("/info/service_tier").and_then(Value::as_str).and_then(|tier| match tier {
            "priority" => Some(true),
            "normal" => Some(false),
            _ => None,
        });
        if let Some(counters) = snapshot.pointer("/info/usage").and_then(Counters::from_payload) {
            track.counters = Some(counters);
        }

        let pending = snapshot
            .get("pending")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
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
        let inflight = snapshot.get("inflight").filter(|v| v.is_object());
        let mut discovered_new_inflight = false;
        let replay_epoch_for_inflight = track.replay_epoch.clone();
        if let Some(admission) = &started {
            track.active = Some(admission.clone());
        }
        // Release mutable borrow of `state.sessions` before calling `state.add_run`.
        let _ = track;
        if let Some(admission) = &started {
            if !state.runs.contains_key(admission) {
                discovered_new_inflight = true;
                let mut run = RunTrack::new(agent_id, session_id, RunStatus::Running);
                run.baseline = None;
                state.add_run(admission, run);
                let display_kind = inflight
                    .and_then(|inf| inf.get("display_kind"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let display_text = inflight
                    .and_then(|inf| inf.pointer("/display_metadata/display_text"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let user_text = inflight
                    .and_then(|inf| inf.get("user"))
                    .and_then(Value::as_str)
                    .map(cap);
                let origin = if display_kind.is_some() {
                    "automation"
                } else {
                    "external"
                };
                out.push(Out::Turn(SessionTurn {
                    agent_id: agent_id.to_string(),
                    session_id: session_id.to_string(),
                    run_id: run_id_of(admission),
                    origin: origin.to_string(),
                    display_kind,
                    display_text,
                    text: user_text,
                    in_progress: true,
                }));
            }
        }
        if fresh || epoch_changed {
            if let Some(track) = state.sessions.get_mut(&key) {
                if discovered_new_inflight && snap_last_seq > 0 {
                    // Keep `last_seq = 0` so `attach_session` can replay the running turn's event ring
                    // via `session.events.since(last_sequence: 0)` and rebuild accumulated text/tools.
                    track.last_seq = 0;
                    if let Some(admission) = started.clone() {
                        inflight_replay = Some((admission, replay_epoch_for_inflight, snap_last_seq));
                    }
                } else if epoch_changed {
                    track.last_seq = snap_last_seq;
                } else {
                    track.last_seq = track.last_seq.max(snap_last_seq);
                }
            }
        }
        let mut prompts = snapshot
            .get("prompts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(open_reqs) = snapshot.get("open_requests").and_then(Value::as_array) {
            for req in open_reqs {
                let kind_name = match req.get("method").and_then(Value::as_str) {
                    Some("approval") => "approval",
                    Some("clarify") => "clarify",
                    _ => continue,
                };
                if let Some(p) = req.get("params").and_then(Value::as_object) {
                    let mut normalized = p.clone();
                    normalized.insert("kind".into(), json!(kind_name));
                    prompts.push(Value::Object(normalized));
                }
            }
        }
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
                    .get(&key)
                    .is_some_and(|t| t.prompts.contains_key(prompt_id));
                if known {
                    continue;
                }
                if let Some(track) = state.sessions.get_mut(&key) {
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
                    let frame = Self::frame(agent_id, &run_id_of(admission), None, data);
                    Self::deliver(state, admission, frame, &mut out);
                }
            }
        }
        (out, inflight_replay)
    }

    async fn attach_session(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        session_id: &str,
    ) -> Result<Option<Value>, LinkError> {
        self.attach_session_detailed(agent_id, profile, session_id, false)
            .await
            .map(|opt| opt.map(|(snap, _)| snap))
    }

    async fn attach_session_detailed(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        session_id: &str,
        force_resume: bool,
    ) -> Result<Option<(Value, usize)>, LinkError> {
        let conn = self.connection().await?;
        self.attach_session_on_conn(&conn, agent_id, profile, session_id, force_resume)
            .await
    }

    async fn attach_session_on_conn(
        &self,
        conn: &Arc<Conn>,
        agent_id: &str,
        profile: Option<&str>,
        session_id: &str,
        force_resume: bool,
    ) -> Result<Option<(Value, usize)>, LinkError> {
        if !conn.alive.load(Ordering::SeqCst) {
            return Err(LinkError::Closed);
        }
        let key = SessionKey::new(agent_id, session_id);
        let _op = self.ops.lock(key.clone()).await;
        if !conn.alive.load(Ordering::SeqCst) {
            return Err(LinkError::Closed);
        }
        if !force_resume
            && self
                .lock()
                .sessions
                .get(&key)
                .is_some_and(|t| t.conn == conn.id)
        {
            return Ok(None);
        }
        // Arm hold barrier before `session.resume` so racing live frames are parked and deduplicated.
        {
            let mut state = self.lock();
            state
                .session_owners
                .insert(session_id.to_string(), agent_id.to_string());
            state.attach_holds.insert(key.clone(), Vec::new());
        }
        let resume_req = SessionResumeParams {
            profile: profile.map(str::to_string),
            session_id: Some(session_id.to_string()),
            omit_messages: Some(true),
            ..Default::default()
        };
        let params = serde_json::to_value(resume_req)
            .unwrap_or_else(|_| json!({ "session_id": session_id, "omit_messages": true }));
        let result = conn.call("session.resume", params, CALL_TIMEOUT).await;
        let snapshot = match result {
            Ok(snap) => snap,
            Err(err) => {
                let _ = self.lock().attach_holds.remove(&key);
                return Err(err);
            }
        };
        let (out, inflight_replay) =
            self.apply_snapshot(conn.id, agent_id, profile, session_id, &snapshot);
        self.send_out(out);

        // If the session already had a turn in progress when opened, rebuild its accumulated text,
        // reasoning, and tool activity from the live event ring before releasing parked live frames.
        if let Some((admission, replay_epoch, snap_last_seq)) = inflight_replay {
            let since_req = SessionEventsSinceParams {
                profile: profile.map(str::to_string),
                session_id: session_id.to_string(),
                last_sequence: Some(0),
                last_seen: Some(0),
                replay_epoch,
                ..Default::default()
            };
            let mut replayed_any_delta = false;
            if let Ok(replay) = conn
                .call(
                    "session.events.since",
                    serde_json::to_value(since_req)
                        .unwrap_or_else(|_| json!({ "session_id": session_id, "last_sequence": 0 })),
                    CALL_TIMEOUT,
                )
                .await
            {
                if let Some(events) = replay.get("events").and_then(Value::as_array) {
                    for ev in events {
                        let ev_adm = ev
                            .get("admission_id")
                            .and_then(Value::as_str)
                            .or_else(|| ev.pointer("/payload/admission_id").and_then(Value::as_str));
                        if ev_adm.is_some() && ev_adm != Some(admission.as_str()) {
                            continue;
                        }
                        if ev.get("type").and_then(Value::as_str) == Some("message.delta") {
                            replayed_any_delta = true;
                        }
                        let flushed = self.on_event(conn.id, Some(agent_id), ev, true);
                        self.send_out(flushed);
                    }
                }
            }
            // If the ring was truncated and did not hold earlier deltas, hydrate accumulated
            // assistant text directly from `snapshot.inflight.assistant`.
            if !replayed_any_delta {
                if let Some(assistant_text) = snapshot
                    .pointer("/inflight/assistant")
                    .and_then(Value::as_str)
                    .filter(|t| !t.is_empty())
                {
                    let mut hydrate_out = Vec::new();
                    {
                        let mut guard = self.lock();
                        let frame = Self::frame(
                            agent_id,
                            &run_id_of(&admission),
                            None,
                            json!({ "event": "message.delta", "delta": assistant_text }),
                        );
                        Self::deliver(&mut guard, &admission, frame, &mut hydrate_out);
                    }
                    self.send_out(hydrate_out);
                }
            }
            // Advance watermark at least to the resume snapshot's sequence so live frames continue cleanly.
            if let Some(track) = self.lock().sessions.get_mut(&key) {
                track.last_seq = track.last_seq.max(snap_last_seq);
            }
        }

        let parked = self
            .lock()
            .attach_holds
            .remove(&key)
            .unwrap_or_default();
        for ev in parked {
            let flushed = self.on_event(conn.id, Some(agent_id), &ev, true);
            self.send_out(flushed);
        }
        let resolved_unknown = self
            .settle_lost_turns(conn, agent_id, profile, session_id, &snapshot)
            .await;
        Ok(Some((snapshot, resolved_unknown)))
    }

    async fn settle_lost_turns(
        &self,
        conn: &Arc<Conn>,
        agent_id: &str,
        profile: Option<&str>,
        session_id: &str,
        snapshot: &Value,
    ) -> usize {
        let pending = snapshot
            .get("pending")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut resolved = 0usize;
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
                        let frame = Self::frame(
                            agent_id,
                            &run_id_of(admission),
                            None,
                            json!({ "event": "message.complete", "status": "interrupted", "error": message }),
                        );
                        Self::deliver(state, admission, frame, &mut out);
                    }
                }
            }
            self.send_out(out);
            let resolve_req = PromptResolveUnknownParams {
                session_id: session_id.to_string(),
                admission_id: admission.to_string(),
                execution_generation: generation,
                profile: profile.map(str::to_string),
            };
            if conn
                .call(
                    "prompt.resolve_unknown",
                    serde_json::to_value(resolve_req).unwrap_or_else(|_| json!({})),
                    CALL_TIMEOUT,
                )
                .await
                .is_ok()
            {
                resolved += 1;
            }
        }
        resolved
    }

    async fn attach_for_resume(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        session_id: &str,
    ) -> Result<ResumeAttachInfo, LinkError> {
        {
            let mut state = self.lock();
            state
                .watched
                .retain(|(a, _, sid)| !(a == agent_id && sid == session_id));
            state.watched.push_back((
                agent_id.to_string(),
                profile.map(str::to_string),
                session_id.to_string(),
            ));
            while state.watched.len() > MAX_WATCHED {
                state.watched.pop_front();
            }
        }
        let attached = self
            .attach_session_detailed(agent_id, profile, session_id, true)
            .await?;
        let key = SessionKey::new(agent_id, session_id);
        let (state_inflight, state_approval, state_clarify) = {
            let state = self.lock();
            let track = state.sessions.get(&key);
            let run_inflight = state.runs.values().any(|r| {
                r.agent_id == agent_id && r.session_id == session_id && !r.status.is_terminal()
            });
            let inflight = track.is_some_and(|t| t.running) || run_inflight;
            let approval =
                track.is_some_and(|t| t.prompts.values().any(|p| p.kind == "approval"));
            let clarify =
                track.is_some_and(|t| t.prompts.values().any(|p| p.kind == "clarify"));
            (inflight, approval, clarify)
        };
        if let Some((snapshot, resolved_unknown)) = attached {
            let snap_running = snapshot
                .get("running")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let snap_inflight_obj = snapshot
                .get("inflight")
                .is_some_and(Value::is_object);
            let snap_pending_active = snapshot
                .get("pending")
                .and_then(Value::as_array)
                .is_some_and(|rows| {
                    rows.iter().any(|row| {
                        matches!(
                            row.get("status").and_then(Value::as_str),
                            Some("started" | "queued")
                        )
                    })
                });
            let snap_has_prompt = |kind: &str| {
                let in_prompts = snapshot
                    .get("prompts")
                    .and_then(Value::as_array)
                    .is_some_and(|items| {
                        items
                            .iter()
                            .any(|p| p.get("kind").and_then(Value::as_str) == Some(kind))
                    });
                let in_open = snapshot
                    .get("open_requests")
                    .and_then(Value::as_array)
                    .is_some_and(|items| {
                        items
                            .iter()
                            .any(|p| p.get("method").and_then(Value::as_str) == Some(kind))
                    });
                in_prompts || in_open
            };
            Ok(ResumeAttachInfo {
                has_inflight: snap_running || snap_inflight_obj || snap_pending_active,
                has_open_approval: state_approval || snap_has_prompt("approval"),
                has_open_clarify: state_clarify || snap_has_prompt("clarify"),
                resolved_unknown,
            })
        } else {
            Ok(ResumeAttachInfo {
                has_inflight: state_inflight,
                has_open_approval: state_approval,
                has_open_clarify: state_clarify,
                resolved_unknown: 0,
            })
        }
    }

    #[cfg(feature = "web")]
    fn announced_turns(&self) -> Vec<SessionTurn> {
        let state = self.lock();
        let unfinished = state.runs.values().filter(|run| !run.status.is_terminal());
        unfinished
            .filter_map(|run| run.turn.clone())
            .map(|turn| SessionTurn { in_progress: true, ..turn })
            .collect()
    }

    /// Snapshot of currently non-terminal or prompt-waiting sessions tracked in memory on this host.
    fn active_non_terminal_sessions(&self) -> Vec<ActiveLinkSession> {
        let state = self.lock();
        let mut by_key: HashMap<(String, String), ActiveLinkSession> = HashMap::new();
        for (admission, run) in &state.runs {
            if run.status.is_terminal() {
                continue;
            }
            let entry = by_key
                .entry((run.agent_id.clone(), run.session_id.clone()))
                .or_insert_with(|| ActiveLinkSession {
                    agent_id: run.agent_id.clone(),
                    host_id: self.host_id.clone(),
                    session_id: run.session_id.clone(),
                    run_id: None,
                    has_approval: false,
                    has_clarify: false,
                });
            entry.run_id = Some(run_id_of(admission));
        }
        for (key, track) in &state.sessions {
            let has_approval = track.prompts.values().any(|p| p.kind == "approval");
            let has_clarify = track.prompts.values().any(|p| p.kind == "clarify");
            if !track.running
                && !has_approval
                && !has_clarify
                && !by_key.contains_key(&(key.agent_id.clone(), key.session_id.clone()))
            {
                continue;
            }
            let entry = by_key
                .entry((key.agent_id.clone(), key.session_id.clone()))
                .or_insert_with(|| ActiveLinkSession {
                    agent_id: key.agent_id.clone(),
                    host_id: self.host_id.clone(),
                    session_id: key.session_id.clone(),
                    run_id: track.active.as_deref().map(run_id_of),
                    has_approval: false,
                    has_clarify: false,
                });
            if entry.run_id.is_none() {
                entry.run_id = track.active.as_deref().map(run_id_of);
            }
            entry.has_approval |= has_approval;
            entry.has_clarify |= has_clarify;
        }
        by_key.into_values().collect()
    }

    async fn watch(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        session_id: Option<&str>,
    ) -> Result<(), LinkError> {
        let Some(session_id) = session_id else {
            self.connection().await?;
            return Ok(());
        };
        {
            let mut state = self.lock();
            state
                .watched
                .retain(|(a, _, sid)| !(a == agent_id && sid == session_id));
            state.watched.push_back((
                agent_id.to_string(),
                profile.map(str::to_string),
                session_id.to_string(),
            ));
            while state.watched.len() > MAX_WATCHED {
                state.watched.pop_front();
            }
        }
        self.attach_session(agent_id, profile, session_id)
            .await
            .map(|_| ())
    }

    async fn create_session(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        cwd: Option<&str>,
        title: Option<&str>,
        pick: Option<&ModelPick>,
    ) -> Result<String, LinkError> {
        let conn = self.connection().await?;
        let offers = |name: &str| self.lock().create_parameters.iter().any(|p| p == name);
        let mut req = SessionCreateParams {
            profile: profile.map(str::to_string),
            request_id: Some(unique_id(&self.ids)),
            source: Some(SESSION_SOURCE.to_string()),
            cwd: cwd
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .map(str::to_string),
            ..Default::default()
        };
        if let Some(title) = title.map(str::trim).filter(|t| !t.is_empty()) {
            if offers("title") {
                req.title = Some(title.to_string());
            }
        }
        if let Some(pick) = pick {
            req.model = Some(pick.model.clone());
            req.provider = pick.provider.clone();
            if let Some(effort) = pick.effort.as_deref() {
                if offers("reasoning") {
                    req.reasoning = Some(effort.to_string());
                }
            }
        }
        if offers("client") {
            req.client = Some(ClientIdentity {
                name: CLIENT_NAME.to_string(),
                version: Some(self.version.clone()),
                kind: None,
            });
        }
        let params = serde_json::to_value(req).unwrap_or_else(|_| json!({}));
        let snapshot = conn.call("session.create", params, CALL_TIMEOUT).await?;
        let session_id = snapshot
            .get("stored_session_id")
            .or_else(|| snapshot.get("session_id"))
            .and_then(Value::as_str)
            .ok_or_else(|| LinkError::Other("The gateway created a session without an id.".into()))?
            .to_string();
        let (out, _) = self.apply_snapshot(conn.id, agent_id, profile, &session_id, &snapshot);
        self.send_out(out);
        Ok(session_id)
    }

    async fn set_model(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        session_id: &str,
        pick: &ModelPick,
    ) -> Result<(), LinkError> {
        self.attach_session(agent_id, profile, session_id).await?;
        let conn = self.connection().await?;
        let key = SessionKey::new(agent_id, session_id);
        let _op = self.ops.lock(key.clone()).await;
        // Session speed is independent of the revision-fenced model mutation.
        let apply_speed = async {
            let Some(fast) = pick.fast else { return Ok(()); };
            let tier = if fast { "priority" } else { "normal" };
            let mut params = json!({ "session_id": session_id, "key": "service_tier", "value": tier });
            if let Some(profile) = profile {
                params["profile"] = json!(profile);
            }
            let ack = conn.call("config.set", params, CALL_TIMEOUT).await?;
            if ack["scope"] != "session" || ack["value"] != tier || ack["key"] != "service_tier" {
                return Err(LinkError::Other("Gateway did not confirm session speed.".into()));
            }
            if let Some(track) = self.lock().sessions.get_mut(&key) {
                track.fast = Some(fast);
            }
            Ok(())
        };
        let speed_only = pick.fast.is_some() && self.lock().sessions.get(&key).is_some_and(|t| {
            t.model.as_ref() == Some(&pick.model) && t.provider == pick.provider
                && (pick.effort.is_none() || t.effort == pick.effort)
        });
        if speed_only {
            return apply_speed.await;
        }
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
            let track = state.sessions.get(&key);
            (
                track.map_or(0, |t| t.revision),
                track.map_or(0, |t| t.generation),
            )
        };
        let mut confirm: Option<String> = None;
        for _ in 0..4 {
            let mut body = payload.clone();
            if let Some(token) = confirm.as_deref() {
                body.insert("confirm".into(), json!(token));
            }
            let req = SessionMutateParams {
                session_id: session_id.to_string(),
                request_id: unique_id(&self.ids),
                expected_revision: revision,
                expected_generation: Some(generation),
                operation: "model".to_string(),
                payload: Value::Object(body),
                profile: profile.map(str::to_string),
            };
            let params = serde_json::to_value(req).unwrap_or_else(|_| json!({}));
            match conn.call("session.mutate", params, CALL_TIMEOUT).await {
                Ok(answer) => {
                    if answer.get("status").and_then(Value::as_str)
                        == Some("confirmation_required")
                    {
                        if let Some(token) = answer.get("confirm").and_then(Value::as_str) {
                            confirm = Some(token.to_string());
                            continue;
                        }
                    }
                    if let Some(track) = self.lock().sessions.get_mut(&key) {
                        if let Some(r) = answer.get("revision").and_then(Value::as_i64) {
                            track.revision = track.revision.max(r);
                        }
                        if let Some(g) = answer.get("execution_generation").and_then(Value::as_i64)
                        {
                            track.generation = track.generation.max(g);
                        }
                        track.model = Some(pick.model.clone());
                        track.provider = pick.provider.clone().or(track.provider.take());
                        track.effort = pick.effort.clone().or(track.effort.take());
                    }
                    return apply_speed.await;
                }
                Err(LinkError::Refused { reason, data })
                    if reason == "revision_conflict"
                        || reason == "generation_conflict"
                        || reason == "stale_generation" =>
                {
                    let current = |k: &str| data.get(k).and_then(Value::as_i64);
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
        Err(LinkError::Other(
            "The gateway kept changing the session while its model was being set.".into(),
        ))
    }

    async fn send_turn(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        session_id: &str,
        text: &str,
        images: Vec<OutgoingImage>,
        pick: Option<&ModelPick>,
        submission_id: &str,
        voice: Option<VoiceTurn<'_>>,
    ) -> Result<(String, String), LinkError> {
        self.attach_session(agent_id, profile, session_id).await?;
        let conn = self.connection().await?;
        let key = SessionKey::new(agent_id, session_id);

        let mut override_pick: Option<ModelPick> = None;
        if let Some(pick) = pick {
            let differs = {
                let state = self.lock();
                state.sessions.get(&key).is_none_or(|t| {
                    t.model.as_deref() != Some(pick.model.as_str())
                        || (pick.provider.is_some() && t.provider != pick.provider)
                        || (pick.effort.is_some() && t.effort != pick.effort)
                        || (pick.fast.is_some() && t.fast != pick.fast)
                })
            };
            if differs {
                if let Err(err) = self.set_model(agent_id, profile, session_id, pick).await {
                    // A one-turn model override cannot carry a speed control.
                    if pick.fast.is_some() { return Err(err); }
                    override_pick = Some(pick.clone());
                }
            }
        }

        let mut attachments: Vec<Value> = Vec::new();
        for image in &images {
            let (path, mime) = stage_image(&conn, profile, session_id, image).await?;
            attachments.push(json!({ "path": path, "mime": mime }));
        }

        if self
            .lock()
            .sessions
            .get(&key)
            .is_some_and(|t| t.counters.is_none())
        {
            let stats_req = SessionStatsParams {
                session_id: session_id.to_string(),
                profile: profile.map(str::to_string),
            };
            if let Ok(stats) = conn
                .call(
                    "session.stats",
                    serde_json::to_value(stats_req).unwrap_or_else(|_| json!({ "session_id": session_id })),
                    Duration::from_secs(5),
                )
                .await
            {
                if let Some(counters) = Counters::from_payload(&stats) {
                    if let Some(track) = self.lock().sessions.get_mut(&key) {
                        track.counters.get_or_insert(counters);
                    }
                }
            }
        }

        let mut submit_req = PromptSubmitParams {
            profile: profile.map(str::to_string),
            session_id: session_id.to_string(),
            text: text.to_string(),
            submission_id: Some(submission_id.to_string()),
            ..Default::default()
        };
        // A request handed off by a live voice call: the gateway routes the turn as spoken and
        // gives the model the recent exchange, which the stored message does not carry.
        if let Some(voice) = voice {
            submit_req.surface = Some("voice-live".to_string());
            submit_req.voice_context = Some(voice.context.to_string());
            if voice.correction && self.lock().voice_aside {
                submit_req.voice_aside = Some(live_voice_aside());
            }
        }
        if !attachments.is_empty() {
            submit_req.attachments = Some(attachments);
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
            submit_req.model_override = Some(Value::Object(chosen));
        }
        let submit_payload = serde_json::to_value(&submit_req).unwrap_or_else(|_| json!({}));
        if let Some(track) = self.lock().sessions.get_mut(&key) {
            track.in_flight += 1;
        }
        let mut answer = conn
            .call("prompt.submit", submit_payload.clone(), SUBMIT_TIMEOUT)
            .await;
        // If a prior gateway restart left an unsettled `unknown` admission blocking the session's
        // FIFO queue, force a fresh resume to settle it and retry the same submission once.
        if matches!(
            &answer,
            Err(LinkError::Refused { reason, data })
                if reason == "unknown_execution"
                    || data.get("reason").and_then(Value::as_str) == Some("unknown_execution")
        ) {
            let _ = self
                .attach_session_detailed(agent_id, profile, session_id, true)
                .await;
            if let Ok(retry_conn) = self.connection().await {
                answer = retry_conn
                    .call("prompt.submit", submit_payload, SUBMIT_TIMEOUT)
                    .await;
            }
        }
        let (admission_id, status_str, needs_reconcile) = {
            let mut guard = self.lock();
            let state = &mut *guard;
            let receipt = match answer {
                Ok(receipt) => receipt,
                Err(err) => {
                    let rejected_adm = match &err {
                        LinkError::Refused { data, .. } => {
                            data.get("admission_id").and_then(Value::as_str)
                        }
                        _ => None,
                    };
                    if let Some(track) = state.sessions.get_mut(&key) {
                        track.settle_submit_err(rejected_adm, &state.runs);
                    }
                    return Err(err);
                }
            };
            let Some(admission) = receipt.get("admission_id").and_then(Value::as_str) else {
                if let Some(track) = state.sessions.get_mut(&key) {
                    track.settle_submit_err(None, &state.runs);
                }
                return Err(LinkError::Other(
                    "The gateway accepted the message without saying which turn it became.".into(),
                ));
            };
            let status = receipt
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("queued");
            if let Some(track) = state.sessions.get_mut(&key) {
                track.settle_submit_ok(admission);
            }
            if !state.runs.contains_key(admission) {
                let started = status == "started";
                state.add_run(
                    admission,
                    RunTrack::new(
                        agent_id,
                        session_id,
                        if started {
                            RunStatus::Running
                        } else {
                            RunStatus::Queued
                        },
                    ),
                );
            }
            let needs_reconcile = status == "terminal"
                && state
                    .runs
                    .get(admission)
                    .is_some_and(|r| !r.status.is_terminal());
            (
                admission.to_string(),
                if status == "started" {
                    "started"
                } else {
                    "queued"
                }
                .to_string(),
                needs_reconcile,
            )
        };
        if needs_reconcile {
            let _ = self.reconcile(agent_id, profile, &admission_id).await;
        }
        Ok((run_id_of(&admission_id), status_str))
    }

    async fn subscribe(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        run_id: &str,
        catch_up: bool,
    ) -> Result<(), LinkError> {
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
            self.reconcile(agent_id, profile, admission).await?;
        }
        Ok(())
    }

    /// The events of a run after number `after`, asked of the gateway once more. Nothing is
    /// emitted and nothing Iris knows of the run changes: the other clients have these events.
    /// The end of the turn is not among them; `get_run` tells it.
    #[cfg(feature = "web")]
    async fn missed_run_events(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        run_id: &str,
        after: i64,
    ) -> Result<crate::missed_events::MissedRunEvents, LinkError> {
        let (admission, session_id) = self.run_session(run_id)?;
        self.attach_session(agent_id, profile, &session_id).await?;
        let conn = self.connection().await?;
        let epoch = self
            .lock()
            .sessions
            .get(&SessionKey::new(agent_id, &session_id))
            .and_then(|t| t.replay_epoch.clone());
        let request = SessionEventsSinceParams {
            profile: profile.map(str::to_string),
            session_id,
            last_sequence: Some(after),
            replay_epoch: epoch,
            ..Default::default()
        };
        let replay = conn
            .call(
                "session.events.since",
                serde_json::to_value(request).unwrap_or_else(|_| json!({})),
                CALL_TIMEOUT,
            )
            .await?;
        let says = |name: &str| replay.get(name).and_then(Value::as_bool) == Some(true);
        let events = replay
            .get("events")
            .and_then(Value::as_array)
            .filter(|_| !says("truncated") && !says("snapshot_required"));
        let mut missed = crate::missed_events::MissedRunEvents {
            complete: events.is_some(),
            followed: true,
            ..Default::default()
        };
        let null = Value::Null;
        for event in events.into_iter().flatten() {
            let payload = event.get("payload").unwrap_or(&null);
            let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
            let seq = event.get("seq").and_then(Value::as_i64);
            let of = event
                .get("admission_id")
                .or_else(|| payload.get("admission_id"))
                .and_then(Value::as_str);
            // A change of model route can come without the turn it belongs to.
            let ours = of.map_or(is_model_route_status(payload), |id| id == admission);
            if !ours || seq.is_none_or(|seq| seq <= after) {
                continue;
            }
            if let Some(data) = translate_event(kind, payload) {
                missed.frames.extend(Self::frame(agent_id, run_id, seq, data).frame);
            }
        }
        Ok(missed)
    }

    async fn reconcile(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        admission: &str,
    ) -> Result<(), LinkError> {
        if !self.lock().runs.contains_key(admission) {
            return Ok(());
        }
        let conn = self.connection().await?;
        self.reconcile_on_conn(&conn, agent_id, profile, admission)
            .await
    }

    async fn reconcile_on_conn(
        &self,
        conn: &Arc<Conn>,
        agent_id: &str,
        profile: Option<&str>,
        admission: &str,
    ) -> Result<(), LinkError> {
        if !conn.alive.load(Ordering::SeqCst) {
            return Err(LinkError::Closed);
        }
        let Some(session_id) = self
            .lock()
            .runs
            .get(admission)
            .map(|r| r.session_id.clone())
        else {
            return Ok(());
        };
        let key = SessionKey::new(agent_id, &session_id);
        let fresh = self
            .attach_session_on_conn(conn, agent_id, profile, &session_id, false)
            .await?
            .map(|(snap, _)| snap);
        if fresh.is_none() {
            let (last, epoch) = {
                let state = self.lock();
                let track = state.sessions.get(&key);
                (
                    track.map_or(0, |t| t.last_seq),
                    track.and_then(|t| t.replay_epoch.clone()),
                )
            };
            let since_req = SessionEventsSinceParams {
                profile: profile.map(str::to_string),
                session_id: session_id.clone(),
                last_sequence: Some(last),
                replay_epoch: epoch,
                ..Default::default()
            };
            if let Ok(replay) = conn
                .call(
                    "session.events.since",
                    serde_json::to_value(since_req).unwrap_or_else(|_| json!({})),
                    CALL_TIMEOUT,
                )
                .await
            {
                for event in replay
                    .get("events")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                {
                    let out = self.on_event(conn.id, Some(agent_id), &event, true);
                    self.send_out(out);
                }
            }
        }
        if self
            .lock()
            .runs
            .get(admission)
            .is_none_or(|r| r.status.is_terminal())
        {
            return Ok(());
        }
        let receipt_req = PromptReceiptParams {
            session_id: session_id.clone(),
            admission_id: admission.to_string(),
            include_result: None,
            profile: profile.map(str::to_string),
        };
        let receipt = conn
            .call(
                "prompt.receipt",
                serde_json::to_value(receipt_req).unwrap_or_else(|_| json!({})),
                CALL_TIMEOUT,
            )
            .await?;
        let receipt_status = receipt.get("status").and_then(Value::as_str).unwrap_or("");
        if receipt_status == "started" {
            let mut out = Vec::new();
            {
                let mut guard = self.lock();
                let state = &mut *guard;
                if let Some(track) = state.sessions.get_mut(&key) {
                    track.active = Some(admission.to_string());
                    track.running = true;
                }
                if let Some(run) = state.runs.get_mut(admission) {
                    if run.status == RunStatus::Queued {
                        run.status = RunStatus::Running;
                        let frame = Self::frame(
                            agent_id,
                            &run_id_of(admission),
                            None,
                            json!({ "event": "message.start" }),
                        );
                        Self::deliver(state, admission, frame, &mut out);
                    }
                }
            }
            self.send_out(out);
            return Ok(());
        }
        if receipt_status == "unknown" {
            let generation = receipt
                .get("execution_generation")
                .and_then(Value::as_i64)
                .unwrap_or_else(|| {
                    self.lock()
                        .sessions
                        .get(&key)
                        .map_or(0, |t| t.generation)
                });
            let mut out = Vec::new();
            {
                let mut guard = self.lock();
                let state = &mut *guard;
                if let Some(track) = state.sessions.get_mut(&key) {
                    if track.active.as_deref() == Some(admission) {
                        track.active = None;
                        track.running = false;
                    }
                }
                if let Some(run) = state.runs.get_mut(admission) {
                    if !run.status.is_terminal() {
                        run.status = RunStatus::Interrupted;
                        let message = "The gateway restarted while this turn was running.";
                        run.error = Some(message.to_string());
                        let frame = Self::frame(
                            agent_id,
                            &run_id_of(admission),
                            None,
                            json!({ "event": "message.complete", "status": "interrupted", "error": message }),
                        );
                        Self::deliver(state, admission, frame, &mut out);
                    }
                }
            }
            self.send_out(out);
            let resolve_req = PromptResolveUnknownParams {
                session_id: session_id.clone(),
                admission_id: admission.to_string(),
                execution_generation: generation,
                profile: profile.map(str::to_string),
            };
            let _ = conn
                .call(
                    "prompt.resolve_unknown",
                    serde_json::to_value(resolve_req).unwrap_or_else(|_| json!({})),
                    CALL_TIMEOUT,
                )
                .await;
            return Ok(());
        }
        if receipt_status != "terminal" {
            return Ok(());
        }
        let detailed_req = PromptReceiptParams {
            session_id: session_id.clone(),
            admission_id: admission.to_string(),
            include_result: Some(true),
            profile: profile.map(str::to_string),
        };
        let detailed = conn
            .call(
                "prompt.receipt",
                serde_json::to_value(detailed_req).unwrap_or_else(|_| json!({})),
                CALL_TIMEOUT,
            )
            .await
            .unwrap_or(receipt);
        let outcome = detailed
            .get("outcome")
            .and_then(Value::as_str)
            .unwrap_or("");
        let failed = detailed
            .pointer("/result/failed")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let text = detailed
            .pointer("/result/final_response")
            .or_else(|| detailed.pointer("/result/text"))
            .or_else(|| detailed.pointer("/result/content"))
            .cloned()
            .unwrap_or(Value::Null);
        let payload = json!({
            "text": text,
            "outcome": if failed && outcome.is_empty() { "failed" } else { outcome },
            "status": if failed { "error" } else { "" },
            "error": detailed.pointer("/result/error").cloned().unwrap_or(Value::Null),
            "error_surface": detailed.pointer("/result/error_surface").cloned().unwrap_or(Value::Null),
            "failure_reason": detailed.pointer("/result/failure_reason").cloned().unwrap_or(Value::Null),
            "warning": detailed.pointer("/result/warning").cloned().unwrap_or(Value::Null),
            "persisted_turn": detailed.pointer("/result/persisted_turn").cloned().unwrap_or(Value::Null),
        });
        let mut out = Vec::new();
        {
            let mut guard = self.lock();
            let state = &mut *guard;
            if let Some(track) = state.sessions.get_mut(&key) {
                if track.active.as_deref() == Some(admission) {
                    track.active = None;
                    track.running = false;
                }
            }
            if let Some(run) = state.runs.get_mut(admission) {
                if !run.status.is_terminal() {
                    run.status = match run_end(&payload) {
                        RunEnd::Completed => RunStatus::Completed,
                        RunEnd::Cancelled => RunStatus::Cancelled,
                        RunEnd::Failed => RunStatus::Failed,
                    };
                    let frame = terminal_frame(&payload, None, None, None);
                    run.output = frame
                        .get("output")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    run.error = frame
                        .get("error")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    run.persisted = frame
                        .get("persisted")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let payload = Self::frame(agent_id, &run_id_of(admission), None, frame);
                    Self::deliver(state, admission, payload, &mut out);
                }
            }
        }
        self.send_out(out);
        Ok(())
    }

    async fn get_run(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        run_id: &str,
    ) -> Result<Value, LinkError> {
        let admission = admission_of(run_id)
            .ok_or_else(|| LinkError::Other("This run is not known.".into()))?;
        let terminal = self
            .lock()
            .runs
            .get(admission)
            .map(|r| r.status.is_terminal());
        match terminal {
            Some(true) => {}
            Some(false) => {
                self.reconcile(agent_id, profile, admission).await?;
            }
            None => return Err(LinkError::Other("This run is not known any more.".into())),
        }
        let state = self.lock();
        let run = state
            .runs
            .get(admission)
            .ok_or_else(|| LinkError::Other("This run is not known any more.".into()))?;
        let key = SessionKey::new(agent_id, &run.session_id);
        let track = state.sessions.get(&key);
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
        answer.insert(
            "execution_generation".into(),
            json!(track.map_or(0, |t| t.generation)),
        );
        if let Some(output) = &run.output {
            answer.insert("output".into(), json!(output));
        }
        if let Some(error) = &run.error {
            answer.insert("error".into(), json!(error));
        }
        if run.persisted {
            answer.insert("persisted".into(), json!(true));
        }
        if let Some(usage) = &run.usage {
            answer.insert("usage".into(), usage.clone());
        }
        if let Some(model) = &run.model {
            answer.insert(
                "runtime".into(),
                json!({ "model": model, "provider": track.and_then(|t| t.provider_seen.clone()) }),
            );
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
        let admission = admission_of(run_id)
            .ok_or_else(|| LinkError::Other("This run is not known.".into()))?;
        let session_id = self
            .lock()
            .runs
            .get(admission)
            .map(|r| r.session_id.clone())
            .ok_or_else(|| LinkError::Other("This run is not known any more.".into()))?;
        Ok((admission.to_string(), session_id))
    }

    async fn respond(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        run_id: &str,
        kind: &str,
        prompt_id: &str,
        generation: Option<i64>,
        answer: &str,
    ) -> Result<Value, LinkError> {
        let (_, session_id) = self.run_session(run_id)?;
        let key = SessionKey::new(agent_id, &session_id);
        let conn = self.connection().await?;
        let generation = generation
            .or_else(|| {
                let state = self.lock();
                let track = state.sessions.get(&key)?;
                Some(
                    track
                        .prompts
                        .get(prompt_id)
                        .map_or(track.generation, |p| p.generation),
                )
            })
            .unwrap_or(0);
        let (method, params, timeout) = if kind == "clarify" {
            let req = ClarifyRespondParams {
                session_id: session_id.clone(),
                execution_generation: generation,
                prompt_id: prompt_id.to_string(),
                answer: answer.to_string(),
                profile: profile.map(str::to_string),
            };
            (
                "clarify.respond",
                serde_json::to_value(req).unwrap_or_else(|_| json!({})),
                CALL_TIMEOUT,
            )
        } else {
            let req = ApprovalRespondParams {
                profile: profile.map(str::to_string),
                session_id: session_id.clone(),
                execution_generation: generation,
                prompt_id: prompt_id.to_string(),
                choice: answer.to_string(),
                include: None,
            };
            (
                "approval.respond",
                serde_json::to_value(req).unwrap_or_else(|_| json!({})),
                APPROVAL_RESPOND_TIMEOUT,
            )
        };
        let result = conn.call(method, params, timeout).await;
        if result.is_ok() {
            if let Some(track) = self.lock().sessions.get_mut(&key) {
                track.prompts.remove(prompt_id);
            }
        }
        result
    }

    /// Put the pictures of a steer on the gateway's host, in the session of the running turn, and
    /// answer with each one's path and type there, in order.
    async fn stage_steer_images(
        self: &Arc<Self>,
        profile: Option<&str>,
        run_id: &str,
        images: &[OutgoingImage],
    ) -> Result<Vec<(String, String)>, LinkError> {
        let (_, session_id) = self.run_session(run_id)?;
        let conn = self.connection().await?;
        let mut staged = Vec::with_capacity(images.len());
        for image in images {
            staged.push(stage_image(&conn, profile, &session_id, image).await?);
        }
        Ok(staged)
    }

    async fn steer(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        run_id: &str,
        text: &str,
        spoken: bool,
    ) -> Result<Value, LinkError> {
        let (_, session_id) = self.run_session(run_id)?;
        let key = SessionKey::new(agent_id, &session_id);
        let conn = self.connection().await?;
        let (generation, voice_aside) = {
            let state = self.lock();
            (state.sessions.get(&key).map_or(0, |t| t.generation), spoken && state.voice_aside)
        };
        let req = SessionSteerParams {
            profile: profile.map(str::to_string),
            session_id,
            execution_generation: generation,
            text: text.to_string(),
            voice_aside: voice_aside.then(live_voice_aside),
            attachments: None,
        };
        let answer = conn
            .call(
                "session.steer",
                serde_json::to_value(req).unwrap_or_else(|_| json!({})),
                CALL_TIMEOUT,
            )
            .await?;
        if answer.get("status").and_then(Value::as_str) == Some("rejected") {
            return Err(LinkError::Other(
                "The turn is not taking a correction right now.".into(),
            ));
        }
        Ok(answer)
    }

    async fn stop(
        self: &Arc<Self>,
        agent_id: &str,
        profile: Option<&str>,
        run_id: &str,
    ) -> Result<Value, LinkError> {
        let (admission, session_id) = self.run_session(run_id)?;
        let key = SessionKey::new(agent_id, &session_id);
        let conn = self.connection().await?;
        let (queued, generation) = {
            let state = self.lock();
            (
                state
                    .runs
                    .get(&admission)
                    .is_some_and(|r| r.status == RunStatus::Queued),
                state.sessions.get(&key).map_or(0, |t| t.generation),
            )
        };
        if queued {
            let req = PromptCancelParams {
                session_id,
                admission_id: Some(admission.clone()),
                profile: profile.map(str::to_string),
                ..Default::default()
            };
            let answer = conn
                .call(
                    "prompt.cancel",
                    serde_json::to_value(req).unwrap_or_else(|_| json!({})),
                    CALL_TIMEOUT,
                )
                .await?;
            let mut out = Vec::new();
            {
                let mut guard = self.lock();
                let state = &mut *guard;
                if let Some(run) = state.runs.get_mut(&admission) {
                    if !run.status.is_terminal()
                        && answer.get("status").and_then(Value::as_str) == Some("terminal")
                    {
                        run.status = RunStatus::Cancelled;
                        let frame = Self::frame(
                    agent_id,
                    run_id,
                    None,
                    json!({ "event": "message.complete", "status": "cancelled" }),
                );
                        Self::deliver(state, &admission, frame, &mut out);
                    }
                }
            }
            self.send_out(out);
            return Ok(answer);
        }
        let req = SessionInterruptParams {
            profile: profile.map(str::to_string),
            session_id,
            execution_generation: generation,
            hold_queue: None,
        };
        conn.call(
            "session.interrupt",
            serde_json::to_value(req).unwrap_or_else(|_| json!({})),
            CALL_TIMEOUT,
        )
        .await
    }

    /// Running sessions for one profile on this host, read only if the host socket is already open.
    async fn running_sessions_for(&self, profile: Option<&str>) -> Vec<String> {
        let conn = {
            let slot = self.conn.lock().await;
            match slot.as_ref() {
                Some(conn) if conn.alive.load(Ordering::SeqCst) => Arc::clone(conn),
                _ => return Vec::new(),
            }
        };
        let req = SessionListParams {
            profile: profile.map(str::to_string),
            scope: Some("live".to_string()),
            limit: Some(200),
            ..Default::default()
        };
        let Ok(answer) = conn
            .call(
                "session.list",
                serde_json::to_value(req).unwrap_or_else(|_| json!({ "scope": "live", "limit": 200 })),
                Duration::from_secs(6),
            )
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

    fn forget_session(&self, agent_id: &str, session_id: &str) {
        let key = SessionKey::new(agent_id, session_id);
        let mut state = self.lock();
        state.sessions.remove(&key);
        state.attach_holds.remove(&key);
        if state.session_owners.get(session_id).map(String::as_str) == Some(agent_id) {
            state.session_owners.remove(session_id);
        }
        state
            .watched
            .retain(|(a, _, sid)| !(a == agent_id && sid == session_id));
    }

    /// Returns `(state_word, detail, refused, contract_warning)`.
    pub(crate) fn host_status(&self) -> (String, Option<String>, bool, Option<String>) {
        let state = self.lock();
        let warning = state
            .contract_report
            .as_ref()
            .and_then(|r| r.summary.clone());
        if state.connected {
            return ("connected".to_string(), None, false, warning);
        }
        if state.connecting {
            return ("connecting".to_string(), None, false, warning);
        }
        if state.probe_succeeded {
            if let Some(refusal) = state.refusal.clone() {
                return ("refused".to_string(), Some(refusal), true, warning);
            }
        }
        match &state.unavailable {
            Some((until, reason)) if Instant::now() < *until => {
                ("unavailable".to_string(), Some(reason.clone()), false, warning)
            }
            _ => ("idle".to_string(), None, false, warning),
        }
    }
}

// ---------------------------------------------------------------------------------------
// AgentLink: lightweight per-agent view over its host's single shared HostLink
// ---------------------------------------------------------------------------------------

pub struct AgentLink {
    agent_id: String,
    profile: Option<String>,
    host: Arc<HostLink>,
}

impl AgentLink {
    /// Creates an isolated single-agent link backed by a legacy `AttachFn` (used by #122 tests).
    pub fn new(
        agent_id: &str,
        target: AttachTarget,
        emitter: EventEmitter,
        attach: AttachFn,
    ) -> Self {
        let profile = target.profile.clone();
        let hermes_home = target.hermes_home.clone();
        let dialer = Arc::new(LegacyAttachDialer::new(attach, target));
        let host = Arc::new(HostLink::new(agent_id, hermes_home, emitter, dialer));
        Self {
            agent_id: agent_id.to_string(),
            profile,
            host,
        }
    }

    fn over_host(
        agent_id: &str,
        profile: Option<String>,
        host: Arc<HostLink>,
    ) -> Self {
        Self {
            agent_id: agent_id.to_string(),
            profile,
            host,
        }
    }

    #[cfg(test)]
    pub(crate) fn lock(&self) -> std::sync::MutexGuard<'_, HostState> {
        self.host.lock()
    }

    pub async fn watch(self: &Arc<Self>, session_id: Option<&str>) -> Result<(), LinkError> {
        self.host
            .watch(&self.agent_id, self.profile.as_deref(), session_id)
            .await
    }

    pub async fn attach_for_resume(
        self: &Arc<Self>,
        session_id: &str,
    ) -> Result<ResumeAttachInfo, LinkError> {
        self.host
            .attach_for_resume(&self.agent_id, self.profile.as_deref(), session_id)
            .await
    }

    pub async fn create_session(
        self: &Arc<Self>,
        cwd: Option<&str>,
        title: Option<&str>,
        pick: Option<&ModelPick>,
    ) -> Result<String, LinkError> {
        self.host
            .create_session(&self.agent_id, self.profile.as_deref(), cwd, title, pick)
            .await
    }

    pub async fn set_model(
        self: &Arc<Self>,
        session_id: &str,
        pick: &ModelPick,
    ) -> Result<(), LinkError> {
        self.host
            .set_model(&self.agent_id, self.profile.as_deref(), session_id, pick)
            .await
    }

    pub async fn send_turn(
        self: &Arc<Self>,
        session_id: &str,
        text: &str,
        images: Vec<OutgoingImage>,
        pick: Option<&ModelPick>,
        submission_id: &str,
    ) -> Result<(String, String), LinkError> {
        self.host
            .send_turn(
                &self.agent_id,
                self.profile.as_deref(),
                session_id,
                text,
                images,
                pick,
                submission_id,
                None,
            )
            .await
    }

    /// Send what the user said on a live voice call as a turn.
    pub async fn send_voice_turn(
        self: &Arc<Self>,
        session_id: &str,
        text: &str,
        pick: Option<&ModelPick>,
        submission_id: &str,
        voice: VoiceTurn<'_>,
    ) -> Result<(String, String), LinkError> {
        self.host
            .send_turn(
                &self.agent_id,
                self.profile.as_deref(),
                session_id,
                text,
                Vec::new(),
                pick,
                submission_id,
                Some(voice),
            )
            .await
    }

    pub async fn subscribe(
        self: &Arc<Self>,
        run_id: &str,
        catch_up: bool,
    ) -> Result<(), LinkError> {
        self.host
            .subscribe(&self.agent_id, self.profile.as_deref(), run_id, catch_up)
            .await
    }

    #[cfg(feature = "web")]
    pub async fn missed_run_events(
        self: &Arc<Self>,
        run_id: &str,
        after: i64,
    ) -> Result<crate::missed_events::MissedRunEvents, LinkError> {
        self.host
            .missed_run_events(&self.agent_id, self.profile.as_deref(), run_id, after)
            .await
    }

    pub async fn get_run(self: &Arc<Self>, run_id: &str) -> Result<Value, LinkError> {
        self.host
            .get_run(&self.agent_id, self.profile.as_deref(), run_id)
            .await
    }

    pub async fn respond(
        self: &Arc<Self>,
        run_id: &str,
        kind: &str,
        prompt_id: &str,
        generation: Option<i64>,
        answer: &str,
    ) -> Result<Value, LinkError> {
        self.host
            .respond(
                &self.agent_id,
                self.profile.as_deref(),
                run_id,
                kind,
                prompt_id,
                generation,
                answer,
            )
            .await
    }

    /// Put the pictures of a steer on the gateway's host: `(path, mime)` of each, in order.
    pub async fn stage_steer_images(
        self: &Arc<Self>,
        run_id: &str,
        images: &[OutgoingImage],
    ) -> Result<Vec<(String, String)>, LinkError> {
        self.host.stage_steer_images(self.profile.as_deref(), run_id, images).await
    }

    /// Add text to a running turn. `spoken`: it was said aloud on a live voice call.
    pub async fn steer(self: &Arc<Self>, run_id: &str, text: &str, spoken: bool) -> Result<Value, LinkError> {
        self.host
            .steer(&self.agent_id, self.profile.as_deref(), run_id, text, spoken)
            .await
    }

    pub async fn stop(self: &Arc<Self>, run_id: &str) -> Result<Value, LinkError> {
        self.host
            .stop(&self.agent_id, self.profile.as_deref(), run_id)
            .await
    }

    pub async fn running_sessions(self: &Arc<Self>) -> Vec<String> {
        self.host
            .running_sessions_for(self.profile.as_deref())
            .await
    }

    pub fn status(&self) -> (String, Option<String>) {
        let (st, detail, _, _) = self.host.host_status();
        (st, detail)
    }
}

// ---------------------------------------------------------------------------------------
// SessionLinks: registry of ONE HostLink per native host (LocalNative or RemoteNative)
// ---------------------------------------------------------------------------------------

pub type HostDialerFactory = Arc<dyn Fn(&str, Option<String>) -> Arc<dyn HostDialer> + Send + Sync>;
pub type HostSpecDialerFactory = Arc<dyn Fn(&HostDialSpec) -> Arc<dyn HostDialer> + Send + Sync>;

pub struct SessionLinks {
    emitter: EventEmitter,
    dialer_factory: HostSpecDialerFactory,
    /// One shared `HostLink` per native `host_id` (`LocalNative` or `RemoteNative`).
    hosts: Mutex<HashMap<String, Arc<HostLink>>>,
    /// Known `(agent_id -> (host_id, profile))` registered via `link()` for running-session checks.
    agents: Mutex<HashMap<String, (String, Option<String>)>>,
    /// `<agentId>:<sessionId>` -> whether the session is run over the session connection.
    routes: Mutex<HashMap<String, bool>>,
}

impl SessionLinks {
    pub fn new(emitter: EventEmitter) -> Self {
        Self::with_secrets(emitter, Arc::new(MemorySecretStore::new()))
    }

    pub fn with_secrets(emitter: EventEmitter, secrets: Arc<dyn SecretStore>) -> Self {
        let factory: HostSpecDialerFactory = Arc::new(move |spec: &HostDialSpec| {
            let dialer = match spec.transport_mode {
                HostTransportMode::RemoteNative => NativeHostDialer::Remote(
                    RemoteNativeDialer::new(
                        spec.base_url.clone(),
                        spec.secret_ref.clone(),
                        Arc::clone(&secrets),
                    ),
                ),
                HostTransportMode::LocalNative | HostTransportMode::LegacyHttpApi => {
                    NativeHostDialer::Local(CliHostDialer::new(spec.hermes_home.clone()))
                }
            };
            Arc::new(dialer)
        });
        Self::with_spec_dialer_factory(emitter, factory)
    }

    pub fn with_spec_dialer_factory(
        emitter: EventEmitter,
        dialer_factory: HostSpecDialerFactory,
    ) -> Self {
        Self {
            emitter,
            dialer_factory,
            hosts: Mutex::new(HashMap::new()),
            agents: Mutex::new(HashMap::new()),
            routes: Mutex::new(HashMap::new()),
        }
    }

    pub fn with_dialer_factory(emitter: EventEmitter, dialer_factory: HostDialerFactory) -> Self {
        let spec_factory: HostSpecDialerFactory = Arc::new(move |spec: &HostDialSpec| {
            (dialer_factory)(&spec.host_id, spec.hermes_home.clone())
        });
        Self::with_spec_dialer_factory(emitter, spec_factory)
    }

    pub fn with_attach(emitter: EventEmitter, attach: AttachFn) -> Self {
        let factory: HostDialerFactory = Arc::new(move |_host_id, hermes_home| {
            Arc::new(LegacyAttachDialer::new(
                Arc::clone(&attach),
                AttachTarget {
                    profile: None,
                    hermes_home,
                },
            ))
        });
        Self::with_dialer_factory(emitter, factory)
    }

    /// Tears down and removes any cached `HostLink` for `host_id` (for example when the host is
    /// removed from Iris).
    pub fn invalidate_host(&self, host_id: &str) {
        let removed = self
            .hosts
            .lock()
            .ok()
            .and_then(|mut hosts| hosts.remove(host_id));
        if let Some(link) = removed {
            link.shutdown();
        }
    }

    /// Reconciles a host's cached `HostLink` after a settings edit. Drops and shuts down the
    /// link only if the host switched to legacy HTTP API or its `HostDialSpec` (transport mode,
    /// address, credential reference, or Hermes home) changed. Non-transport edits such as
    /// renaming a host keep the live connection and its active runs intact.
    pub fn reconcile_host(&self, host: &HostConfig) {
        if host.uses_legacy_http_api() {
            self.invalidate_host(&host.id);
            return;
        }
        let spec = HostDialSpec::from_host(host);
        let stale = self.hosts.lock().ok().and_then(|mut hosts| {
            if hosts
                .get(&host.id)
                .is_some_and(|link| !link.matches_spec(&spec))
            {
                hosts.remove(&host.id)
            } else {
                None
            }
        });
        if let Some(link) = stale {
            link.shutdown();
        }
    }

    /// Clears cached auth refusal/unavailability backoff for `host_id` without disconnecting a
    /// live socket or dropping tracked runs (used when saving or clearing a host token).
    pub fn clear_host_auth_backoff(&self, host_id: &str) {
        let existing = self
            .hosts
            .lock()
            .ok()
            .and_then(|hosts| hosts.get(host_id).cloned());
        if let Some(link) = existing {
            link.clear_auth_backoff();
        }
    }

    /// The agent's attach target when its conversations run over a native session connection
    /// (`LocalNative` or `RemoteNative`). Returns `None` for `LegacyHttpApi` hosts.
    pub fn target(cfg: &IrisConfig, agent_id: &str) -> Option<AttachTarget> {
        let (agent, host) = cfg.host_for_agent(agent_id)?;
        if host.uses_legacy_http_api() {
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

    fn host_link_for_host(&self, host: &HostConfig) -> Arc<HostLink> {
        let spec = HostDialSpec::from_host(host);
        let mut hosts = self.hosts.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = hosts.get(&host.id) {
            if existing.matches_spec(&spec) {
                return Arc::clone(existing);
            }
            existing.shutdown();
        }
        let dialer = (self.dialer_factory)(&spec);
        let host_link = Arc::new(HostLink::with_spec(spec, self.emitter.clone(), dialer));
        hosts.insert(host.id.clone(), Arc::clone(&host_link));
        host_link
    }

    /// Returns the shared `HostLink` for a native host (`LocalNative` or `RemoteNative`),
    /// creating it if needed. Returns `None` for `LegacyHttpApi` hosts.
    pub fn host_link(&self, cfg: &IrisConfig, host_id: &str) -> Option<Arc<HostLink>> {
        let host = cfg.hosts.iter().find(|h| h.id == host_id)?;
        if host.uses_legacy_http_api() {
            return None;
        }
        Some(self.host_link_for_host(host))
    }

    /// Starts warming each native host's single shared connection in the background immediately at
    /// Iris startup so the first message does not wait for initial connection setup.
    /// Each host runs in its own task so a failure on one host never stalls another.
    pub fn warm_local_hosts(self: &Arc<Self>, cfg: &IrisConfig) {
        let mut seen_hosts: HashSet<String> = HashSet::new();
        for agent in &cfg.agents {
            let Some(target) = Self::target(cfg, &agent.id) else {
                continue;
            };
            let Some((_, host_cfg)) = cfg.host_for_agent(&agent.id) else {
                continue;
            };
            if let Ok(mut reg) = self.agents.lock() {
                reg.insert(
                    agent.id.clone(),
                    (agent.host_id.clone(), target.profile.clone()),
                );
            }
            if !seen_hosts.insert(agent.host_id.clone()) {
                continue;
            }
            let host = self.host_link_for_host(host_cfg);
            tokio::spawn(async move {
                let _ = host.ensure_connected().await;
            });
        }
    }

    /// The agent's link (a lightweight handle over its host's shared `HostLink`), or `None` when
    /// its conversations run over the HTTP API.
    pub fn link(&self, cfg: &IrisConfig, agent_id: &str) -> Option<Arc<AgentLink>> {
        let target = Self::target(cfg, agent_id)?;
        let (agent, host) = cfg.host_for_agent(agent_id)?;
        let host_link = self.host_link_for_host(host);
        if let Ok(mut reg) = self.agents.lock() {
            reg.insert(
                agent.id.clone(),
                (host.id.clone(), target.profile.clone()),
            );
        }
        Some(Arc::new(AgentLink::over_host(
            agent_id,
            target.profile,
            host_link,
        )))
    }

    /// The link a run id belongs to: only runs of the session connection have one.
    pub fn link_of_run(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        run_id: &str,
    ) -> Option<Arc<AgentLink>> {
        admission_of(run_id)?;
        self.link(cfg, agent_id)
    }

    fn route_key(agent_id: &str, session_id: &str) -> String {
        format!("{agent_id}:{session_id}")
    }

    /// Remembers which connection runs a session, from the `source` the gateway reports.
    pub fn note_source(&self, agent_id: &str, session_id: &str, source: Option<&str>) {
        if session_id.len() > MAX_SESSION_ID_BYTES {
            return;
        }
        if let Ok(mut routes) = self.routes.lock() {
            if routes.len() > 20_000 {
                routes.clear();
            }
            routes.insert(
                Self::route_key(agent_id, session_id),
                is_link_source(source),
            );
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
        let host_id = self
            .agents
            .lock()
            .ok()
            .and_then(|reg| reg.get(agent_id).map(|(h, _)| h.clone()));
        if let Some(host_id) = host_id {
            let host = self
                .hosts
                .lock()
                .ok()
                .and_then(|hosts| hosts.get(&host_id).cloned());
            if let Some(host) = host {
                host.forget_session(agent_id, session_id);
            }
        }
    }

    /// Session keys (`<agentId>:<sessionId>`) with a turn in progress on an open host connection.
    pub async fn running_session_keys(&self) -> Vec<String> {
        let entries: Vec<(String, Option<String>, Arc<HostLink>)> = {
            let reg = self.agents.lock().unwrap_or_else(|p| p.into_inner());
            let hosts = self.hosts.lock().unwrap_or_else(|p| p.into_inner());
            reg.iter()
                .filter_map(|(agent_id, (host_id, profile))| {
                    hosts
                        .get(host_id)
                        .map(|h| (agent_id.clone(), profile.clone(), Arc::clone(h)))
                })
                .collect()
        };
        let mut keys = Vec::new();
        for (agent_id, profile, host) in entries {
            for id in host.running_sessions_for(profile.as_deref()).await {
                keys.push(format!("{agent_id}:{id}"));
            }
        }
        keys
    }

    /// Snapshot of active non-terminal runs and open-prompt sessions tracked in memory across
    /// all local host links.
    pub fn active_non_terminal_sessions(&self) -> Vec<ActiveLinkSession> {
        let hosts: Vec<Arc<HostLink>> = self
            .hosts
            .lock()
            .map(|h| h.values().cloned().collect())
            .unwrap_or_default();
        let mut out = Vec::new();
        for host in hosts {
            out.extend(host.active_non_terminal_sessions());
        }
        out
    }

    /// The unfinished turns announced with `iris://session-turn`, as turns already under way.
    #[cfg(feature = "web")]
    pub fn announced_turns(&self) -> Vec<SessionTurn> {
        let hosts: Vec<Arc<HostLink>> = self
            .hosts
            .lock()
            .map(|h| h.values().cloned().collect())
            .unwrap_or_default();
        hosts.iter().flat_map(|host| host.announced_turns()).collect()
    }

    /// Returns the shared `HostLink` and optional named profile for a native agent.
    pub fn host_link_for_agent(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
    ) -> Option<(Arc<HostLink>, Option<String>)> {
        let target = Self::target(cfg, agent_id)?;
        let (agent, host) = cfg.host_for_agent(agent_id)?;
        let host_link = self.host_link_for_host(host);
        if let Ok(mut reg) = self.agents.lock() {
            reg.insert(
                agent.id.clone(),
                (host.id.clone(), target.profile.clone()),
            );
        }
        Some((host_link, target.profile))
    }

    /// One status record per configured agent (reflecting its host's single shared connection).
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
                        host_id: agent.host_id.clone(),
                        mode: "api".to_string(),
                        state: "off".to_string(),
                        detail: (!local).then(|| "The gateway is on another computer.".to_string()),
                        refused: false,
                        contract_warning: None,
                    };
                }
                let existing = self
                    .hosts
                    .lock()
                    .ok()
                    .and_then(|hosts| hosts.get(&agent.host_id).cloned());
                let (state, detail, refused, contract_warning) = existing
                    .map_or(("idle".to_string(), None, false, None), |host| {
                        host.host_status()
                    });
                LinkStatus {
                    agent_id: agent.id.clone(),
                    host_id: agent.host_id.clone(),
                    // Phase 5: native hosts never silently flip to HTTP API mode; the user
                    // switches explicitly to HTTP API (older mode) in Settings when needed.
                    mode: "session".to_string(),
                    state,
                    detail,
                    refused,
                    contract_warning,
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
    crate::session_models::SessionModelChoice::from_request_body(body).map(ModelPick::from)
}

/// Parses a `NativeHttpResponse` body as JSON or returns an informative `LinkError` (never
/// echoing tickets).
pub(crate) fn parse_native_http_json(
    resp: &NativeHttpResponse,
    path_and_query: &str,
) -> Result<Value, LinkError> {
    if !(200..300).contains(&resp.status) {
        let detail = parse_json::<Value>(resp.body.as_bytes(), MAX_MESSAGES_BYTES)
            .ok()
            .and_then(|v| {
                v.get("detail")
                    .or_else(|| v.pointer("/error/message"))
                    .or_else(|| v.get("message"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_else(|| format!("HTTP {}", resp.status));
        return Err(LinkError::Refused {
            reason: format!("{detail} ({path_and_query})"),
            data: json!({ "status": resp.status }),
        });
    }
    parse_json(resp.body.as_bytes(), MAX_MESSAGES_BYTES).map_err(|err| match err {
        GatewayError::Api { .. } => LinkError::Other(format!("{err} ({path_and_query})")),
        _ => LinkError::Other(format!("invalid JSON from native gateway ({path_and_query})")),
    })
}

/// Formats an actionable error when a host in native gateway mode cannot open its native
/// connection, without ever silently falling back to the older `:8642` HTTP API.
pub(crate) fn format_native_unavailable_error(reason: &str) -> String {
    let detail = reason.trim();
    if detail.is_empty() {
        "Native gateway connection unavailable. To use an older gateway without native ticket support, switch this host to HTTP API (older mode) in Settings → Gateways.".to_string()
    } else {
        format!(
            "Native gateway connection unavailable ({detail}). To use an older gateway without native ticket support, switch this host to HTTP API (older mode) in Settings → Gateways."
        )
    }
}

/// Whether an agent's host uses the native gateway connection.
///
/// A host uses EITHER the native connection OR the explicit legacy HTTP API mode — never both
/// and never silently falling back from native to HTTP API.
pub fn session_uses_link(cfg: &IrisConfig, agent_id: &str) -> bool {
    !cfg.agent_uses_legacy_http_api(agent_id)
}

/// Creates a session over the native gateway connection.
///
/// Returns `Ok(None)` ONLY when the agent's host is explicitly in `LegacyHttpApi` mode (a remote
/// host or a local host switched to HTTP API — older mode in Settings). A host in `Native` mode
/// never silently falls back to `:8642`.
pub async fn create_session(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    request: &CreateSessionRequest,
) -> Result<Option<NormalizedSession>, String> {
    if cfg.agent_uses_legacy_http_api(agent_id) {
        return Ok(None);
    }
    let Some(link) = state.links.link(cfg, agent_id) else {
        return Ok(None);
    };
    let Some((agent, _)) = cfg.host_for_agent(agent_id) else {
        return Ok(None);
    };
    let cwd = resolve_create_session_cwd(request.cwd.as_deref(), agent);
    let choice = json!({ "model": request.model, "provider": request.provider });
    let pick = pick_from_body(&choice);
    match link
        .create_session(cwd.as_deref(), request.title.as_deref(), pick.as_ref())
        .await
    {
        Ok(session_id) => {
            state
                .links
                .note_source(agent_id, &session_id, Some(LOCAL_SOURCE));
            if let Some(ref c) = cwd {
                state
                    .gateway
                    .remember_session_cwd_for_native(agent_id, &session_id, c);
            }
            if pick.is_some() {
                state
                    .gateway
                    .remember_session_model(agent_id, &session_id, &choice);
            }
            // Read back through native-http on `api_origin` (never port `:8642`).
            if let Ok(Some(session)) =
                crate::native_gateway::get_session_native(state, cfg, agent_id, &session_id).await
            {
                return Ok(Some(session));
            }
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs_f64())
                .unwrap_or(0.0);
            let fallback = json!({
                "id": session_id,
                "source": LOCAL_SOURCE,
                "title": request.title,
                "model": request.model,
                "cwd": cwd,
                "started_at": now,
                "last_active": now,
                "last_activity_at": now,
                "message_count": 0,
                "pinned": false,
                "archived": false,
            });
            state
                .gateway
                .normalize_native_session(cfg, agent_id, fallback)
                .map(Some)
                .map_err(|e| e.to_string())
        }
        Err(LinkError::Unavailable(reason)) => Err(format_native_unavailable_error(&reason)),
        Err(err) => Err(err.to_string()),
    }
}

/// Follows the session the user has in view (or, without a session, opens the host's shared
/// connection ahead of a first message).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn watch_session(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: Option<String>,
) -> Result<bool, String> {
    let cfg = state.snapshot_config()?;
    if !session_uses_link(&cfg, &agent_id) {
        return Ok(false);
    }
    let Some(link) = state.links.link(&cfg, &agent_id) else {
        return Ok(false);
    };
    let session_id = session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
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
    link.respond(
        &run_id,
        "clarify",
        &request_id,
        execution_generation,
        &answer,
    )
    .await
    .map_err(|e| e.to_string())
}

/// How each agent's conversations are run (reflecting its host's single shared connection),
/// for Settings and for deciding whether a session can be written to directly.
#[cfg_attr(feature = "desktop", tauri::command)]
pub fn get_session_links(state: State<'_, AppState>) -> Result<Vec<LinkStatus>, String> {
    let cfg = state.snapshot_config()?;
    Ok(state.links.statuses(&cfg))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod remote_tests;
