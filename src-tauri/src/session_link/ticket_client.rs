//! Native Hermes gateway client bootstrap and ticket/session-token dialers.
//!
//! Supports two isolated native transports behind `HostDialer` / `NativeHostDialer`:
//! - **Local loopback (`CliHostDialer`):** implements the six client rules from Hermes's
//!   `gateway-ssh-clients.md` contract (`tickets --probe`, `attach [--start]`, one long-lived
//!   `tickets --serve --json` process, loopback-only WebSocket + `X-Hermes-Gateway-Ticket`).
//! - **Remote HTTPS (`RemoteNativeDialer`):** authenticates against a remote Hermes gateway's
//!   unified HTTPS webapp listener (`webapp.enabled: true`) using the stored OS-keyring session
//!   token (`X-Hermes-Session-Token`), mints single-use 30 s gateway tickets via
//!   `POST <base_url>/api/webapp/socket-ticket?socket=gateway`, and dials `wss://<host>/api/ws`
//!   with `Sec-WebSocket-Protocol: hermes-gateway-v1, hermes-gateway-ticket.<ticket>`.
//!   Never follows redirects, refuses plain `http://`, and never silently falls back to `:8642`.

use super::{hermes_candidates, loopback_ws_address, AttachFn, AttachTarget, PROTOCOL};
use crate::gateway_answers::read_body;
use crate::secrets::SecretStore;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::future::Future;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::pin::Pin;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const TICKETS_PROTOCOL: u64 = 1;
pub const REQUIRED_PURPOSES: [&str; 2] = ["native-http", "interactive"];
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(75);
pub const PROBE_ATTEMPTS: usize = 2;
pub const ATTACH_TIMEOUT: Duration = Duration::from_secs(90);
pub const HELLO_TIMEOUT: Duration = Duration::from_secs(20);
pub const TICKET_MINT_TIMEOUT: Duration = Duration::from_secs(10);
pub const REMOTE_CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
pub const OWNER_RECOVERY_LIMIT: usize = 3;
pub const OWNER_RECOVERY_WINDOW: Duration = Duration::from_secs(60);
pub const MAX_TICKET_LINE_BYTES: usize = 64 * 1024;

pub const GATEWAY_TICKET_HEADER: &str = "X-Hermes-Gateway-Ticket";
pub const SESSION_TOKEN_HEADER: &str = "X-Hermes-Session-Token";
pub const REMOTE_SOCKET_TICKET_PATH: &str = "/api/webapp/socket-ticket?socket=gateway";

pub const SERVICE_SESSION_NOT_RUNNING: &str =
    "Hermes gateway is not running on this machine. Start Hermes from a normal (non-administrator) window on this machine's desktop.";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Parsed answer of `hermes gateway tickets --probe --json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TicketsProbe {
    pub protocol: u64,
    pub purposes: Vec<String>,
    pub windows_service_session: bool,
}

/// Classification of one probe execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeOutcome {
    Supported(TicketsProbe),
    Unsupported(String),
    Indeterminate(String),
}

/// Validated loopback gateway endpoint from `attach` / `tickets --serve` hello.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayEndpoint {
    pub api_origin: String,
    pub profile_id: String,
    pub instance_id: String,
    pub runtime_protocol: u64,
    pub capabilities: Vec<String>,
    pub code_sha: Option<String>,
}

/// Parsed answer of `hermes gateway attach [--start] --json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachVerdict {
    Ready {
        endpoint: GatewayEndpoint,
        restart_wait: bool,
    },
    Absent {
        reason_code: Option<String>,
        message: String,
    },
    Refused {
        state: String,
        reason_code: Option<String>,
        message: String,
    },
}

/// Transport mechanism for a native gateway WebSocket connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeTransportKind {
    /// Loopback host dialed over a local WebSocket with `hermes gateway tickets --serve`.
    LocalLoopback,
    /// Remote HTTPS host dialed via `wss://` (rustls TLS) with `X-Hermes-Session-Token`
    /// and `POST /api/webapp/socket-ticket?socket=gateway`.
    RemoteHttps,
}

/// Authentication mechanism attached to `native-http` requests on a native host connection.
/// Custom `Debug` omits the credential material.
#[derive(Clone)]
pub enum NativeHttpAuth {
    /// Local loopback single-use ticket (`X-Hermes-Gateway-Ticket`).
    GatewayTicket(String),
    /// Remote HTTPS session token from the OS credential store (`X-Hermes-Session-Token`).
    SessionToken(String),
}

impl NativeHttpAuth {
    pub fn header_name(&self) -> &'static str {
        match self {
            Self::GatewayTicket(_) => GATEWAY_TICKET_HEADER,
            Self::SessionToken(_) => SESSION_TOKEN_HEADER,
        }
    }

    pub fn header_value(&self) -> &str {
        match self {
            Self::GatewayTicket(v) | Self::SessionToken(v) => v,
        }
    }

    /// Single-use local gateway tickets may be refreshed once if the local gateway restarted;
    /// remote session tokens rejected with 401/403 are invalid/expired and are not retried.
    pub fn is_retryable_on_401(&self) -> bool {
        matches!(self, Self::GatewayTicket(_))
    }

    pub fn is_session_token(&self) -> bool {
        matches!(self, Self::SessionToken(_))
    }
}

impl std::fmt::Debug for NativeHttpAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::GatewayTicket(_) => f.write_str("NativeHttpAuth::GatewayTicket([redacted])"),
            Self::SessionToken(_) => f.write_str("NativeHttpAuth::SessionToken([redacted])"),
        }
    }
}

/// One single-use WebSocket dial grant. Custom `Debug` omits the ticket credential.
#[derive(Clone)]
pub struct DialGrant {
    pub url: String,
    pub protocols: Vec<String>,
    pub transport: NativeTransportKind,
    pub api_origin: Option<String>,
    pub instance_id: Option<String>,
    pub code_sha: Option<String>,
    /// True once `tickets --probe` succeeded (or for explicit `RemoteNative` hosts): never fall back to `:8642`.
    pub probe_succeeded: bool,
    /// True when the gateway is serving all host profiles on this one socket.
    pub multiplexed: bool,
}

impl std::fmt::Debug for DialGrant {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DialGrant")
            .field("url", &self.url)
            .field("transport", &self.transport)
            .field("api_origin", &self.api_origin)
            .field("instance_id", &self.instance_id)
            .field("probe_succeeded", &self.probe_succeeded)
            .field("multiplexed", &self.multiplexed)
            .finish_non_exhaustive()
    }
}

/// Authentication grant for one `native-http` call to `api_origin`. Custom `Debug` omits credentials.
#[derive(Clone)]
pub struct HttpTicketGrant {
    pub api_origin: String,
    pub auth: NativeHttpAuth,
    pub expires_in: u64,
}

impl HttpTicketGrant {
    pub fn gateway_ticket(api_origin: String, ticket: String, expires_in: u64) -> Self {
        Self {
            api_origin,
            auth: NativeHttpAuth::GatewayTicket(ticket),
            expires_in,
        }
    }

    pub fn session_token(api_origin: String, token: String) -> Self {
        Self {
            api_origin,
            auth: NativeHttpAuth::SessionToken(token),
            expires_in: 0,
        }
    }
}

impl std::fmt::Debug for HttpTicketGrant {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HttpTicketGrant")
            .field("api_origin", &self.api_origin)
            .field("auth", &self.auth)
            .field("expires_in", &self.expires_in)
            .finish()
    }
}

/// Outcome of trying to obtain a WebSocket dial grant or HTTP ticket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DialError {
    /// Host lacks `hermes gateway tickets` (or `hermes` binary not found): may stay on HTTP API.
    Unsupported(String),
    /// Probe succeeded (or gateway explicitly refused): Rule 1 forbids silent fallback to `:8642`.
    Refused(String),
    /// Transient failure while probe already succeeded (gateway restarting, still starting, etc.).
    Retryable(String),
}

impl DialError {
    pub fn message(&self) -> &str {
        match self {
            DialError::Unsupported(m) | DialError::Refused(m) | DialError::Retryable(m) => m,
        }
    }

    pub fn is_unsupported(&self) -> bool {
        matches!(self, DialError::Unsupported(_))
    }
}

impl std::fmt::Display for DialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

/// Validates a bare loopback `http://127.0.0.1:<port>`, `http://[::1]:<port>`, or
/// `http://localhost:<port>` origin (no path, query, fragment, or userinfo).
pub fn validate_loopback_api_origin(origin: &str) -> Option<String> {
    let trimmed = origin.trim().trim_end_matches('/');
    let rest = trimmed.strip_prefix("http://")?;
    if rest.contains('/') || rest.contains('?') || rest.contains('#') || rest.contains('@') {
        return None;
    }
    let (host, port_str) = if let Some(bracketed) = rest.strip_prefix('[') {
        let (host, tail) = bracketed.split_once(']')?;
        (host, tail.strip_prefix(':')?)
    } else {
        rest.rsplit_once(':')?
    };
    if !matches!(host, "127.0.0.1" | "localhost" | "::1") {
        return None;
    }
    let port: u16 = port_str.parse().ok()?;
    if port == 0 {
        return None;
    }
    Some(if host == "::1" {
        format!("http://[::1]:{port}")
    } else {
        format!("http://{host}:{port}")
    })
}

/// Converts a validated loopback `http://...` origin to its `ws://.../api/ws` address.
pub fn ws_url_from_api_origin(api_origin: &str) -> Option<String> {
    let clean = validate_loopback_api_origin(api_origin)?;
    let ws = format!("ws://{}/api/ws", clean.strip_prefix("http://")?);
    loopback_ws_address(&ws)?;
    Some(ws)
}

/// Validates a remote native gateway base URL.
///
/// Strictly requires `https://` (refuses plain `http://` so remote session tokens are never
/// transmitted in cleartext), requires a non-empty host, forbids embedded userinfo, query
/// strings, and fragments, and trims trailing slashes.
pub fn validate_remote_native_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Remote native gateway address is empty.".to_string());
    }
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| "Remote native gateway address is not a valid URL.".to_string())?;
    if parsed.scheme() != "https" {
        return Err(
            "Remote native gateway connections require an https:// address. Use HTTPS or switch this host to HTTP API (older mode) in Settings → Hosts & gateways."
                .to_string(),
        );
    }
    if parsed.host_str().map(str::is_empty).unwrap_or(true) {
        return Err("Remote native gateway address is missing a host name.".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(
            "Do not put credentials in the gateway URL. Store the session token in the credential store instead."
                .to_string(),
        );
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(
            "Remote native gateway address cannot contain a query string or fragment.".to_string(),
        );
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

/// Converts a validated remote `https://` base URL into its `wss://.../api/ws` address.
pub fn remote_ws_url_from_base_url(base_url: &str) -> Result<String, String> {
    let clean = validate_remote_native_base_url(base_url)?;
    let rest = clean.strip_prefix("https://").ok_or_else(|| {
        "Remote native gateway connections require an https:// address.".to_string()
    })?;
    Ok(format!("wss://{rest}/api/ws"))
}

/// Validates a remote `wss://` WebSocket URL and returns its TCP `host:port` target
/// (preserving bracketed IPv6 literals and defaulting the port to 443).
pub fn remote_wss_connect_target(ws_url: &str) -> Result<String, String> {
    let parsed = reqwest::Url::parse(ws_url.trim())
        .map_err(|_| "Remote gateway WebSocket URL could not be parsed.".to_string())?;
    if parsed.scheme() != "wss" {
        return Err(
            "Remote native gateway WebSocket connections require a wss:// address.".to_string(),
        );
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Remote gateway WebSocket URL must not contain credentials.".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(
            "Remote gateway WebSocket URL must not contain a query string or fragment.".to_string(),
        );
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| "Remote gateway WebSocket URL is missing a host name.".to_string())?;
    let port = parsed.port_or_known_default().unwrap_or(443);
    Ok(format!("{host}:{port}"))
}

/// Parses the JSON body of `POST /api/webapp/socket-ticket?socket=gateway`.
/// Never repeats the ticket or raw response body in errors.
pub fn parse_remote_socket_ticket(body: &[u8]) -> Result<(String, u64), String> {
    let value: Value = serde_json::from_slice(body)
        .map_err(|_| "Remote gateway returned an unreadable socket ticket response.".to_string())?;
    let ticket = value
        .get("ticket")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| "Remote gateway returned an empty socket ticket.".to_string())?;
    if !ticket
        .bytes()
        .all(|b| (0x21..=0x7E).contains(&b) && b != b',' && b != b';')
    {
        return Err(
            "Remote gateway returned a malformed socket ticket that cannot be sent in Sec-WebSocket-Protocol."
                .to_string(),
        );
    }
    let expires_in = value
        .get("expires_in")
        .and_then(Value::as_u64)
        .unwrap_or(30);
    Ok((ticket.to_string(), expires_in))
}

/// Detects TLS certificate/handshake failures in an error chain string.
pub(crate) fn is_tls_error_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("tls")
        || lower.contains("certificate")
        || lower.contains("unknownissuer")
        || lower.contains("invalidcertificate")
        || lower.contains("self-signed")
        || lower.contains("handshake")
        || lower.contains("rustls")
        || lower.contains("ssl")
}

/// Classifies a `reqwest` error on a remote native request into a clean `DialError`
/// without exposing credentials.
pub(crate) fn classify_reqwest_error(err: &reqwest::Error, context: &str) -> DialError {
    let mut chain = err.to_string();
    let mut cur: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(err);
    let mut leaf: Option<String> = None;
    while let Some(src) = cur {
        let s = src.to_string();
        if !chain.contains(&s) {
            chain.push_str(": ");
            chain.push_str(&s);
        }
        leaf = Some(s);
        cur = src.source();
    }
    if err.is_timeout() {
        return DialError::Retryable(format!(
            "Remote gateway timed out ({context})."
        ));
    }
    if is_tls_error_message(&chain) {
        let detail = leaf.unwrap_or_else(|| "TLS handshake failed".to_string());
        return DialError::Refused(format!(
            "TLS verification failed for remote gateway ({context}): {detail}"
        ));
    }
    if err.is_connect() {
        let detail = leaf.unwrap_or_else(|| "connection failed".to_string());
        return DialError::Retryable(format!(
            "Could not connect to remote gateway ({context}): {detail}"
        ));
    }
    let detail = leaf.unwrap_or_else(|| err.to_string());
    DialError::Retryable(format!(
        "Remote gateway request failed ({context}): {detail}"
    ))
}

fn last_json_object(stdout: &str) -> Option<Value> {
    for line in stdout.lines().rev() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if val.is_object() {
                return Some(val);
            }
        }
    }
    // Fallback: single multi-line or prefixed JSON object
    let start = stdout.find('{')?;
    let val = serde_json::from_str::<Value>(stdout[start..].trim()).ok()?;
    val.is_object().then_some(val)
}

/// Parses `hermes gateway tickets --probe --json` output and exit status.
pub fn parse_probe(stdout: &str, exit_code: Option<i32>) -> ProbeOutcome {
    if let Some(val) = last_json_object(stdout) {
        let protocol = val.get("protocol").and_then(Value::as_u64).unwrap_or(0);
        let purposes: Vec<String> = val
            .get("purposes")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let windows_service_session = val
            .get("windows_service_session")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if protocol == TICKETS_PROTOCOL
            && REQUIRED_PURPOSES
                .iter()
                .all(|req| purposes.iter().any(|p| p == req))
        {
            return ProbeOutcome::Supported(TicketsProbe {
                protocol,
                purposes,
                windows_service_session,
            });
        }
        return ProbeOutcome::Unsupported(format!(
            "installed Hermes tickets protocol ({protocol}) does not offer the required purposes"
        ));
    }

    match exit_code {
        None => ProbeOutcome::Indeterminate("the probe reported no exit status".to_string()),
        Some(code) if code >= 128 => {
            ProbeOutcome::Indeterminate(format!("the probe was terminated (exit {code})"))
        }
        Some(0) => ProbeOutcome::Unsupported(
            "the probe printed no JSON protocol description".to_string(),
        ),
        Some(code) => ProbeOutcome::Unsupported(format!(
            "installed Hermes does not support `gateway tickets` (exit {code})"
        )),
    }
}

/// Validates a gateway `endpoint` object returned by `attach` or `tickets --serve` `hello`.
pub fn parse_endpoint(value: &Value) -> Result<GatewayEndpoint, String> {
    let raw_origin = value
        .get("api_origin")
        .and_then(Value::as_str)
        .ok_or_else(|| "gateway endpoint is missing api_origin".to_string())?;
    let api_origin = validate_loopback_api_origin(raw_origin)
        .ok_or_else(|| "the gateway's session connection is not on this computer".to_string())?;
    let runtime_protocol = value
        .get("runtime_protocol")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if runtime_protocol != 1 {
        return Err(format!(
            "unsupported gateway runtime protocol ({runtime_protocol})"
        ));
    }
    let instance_id = value
        .get("instance_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "gateway endpoint is missing instance_id".to_string())?
        .to_string();
    let profile_id = value
        .get("profile_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "gateway endpoint is missing profile_id".to_string())?
        .to_string();
    let capabilities: Vec<String> = value
        .get("capabilities")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if !capabilities.iter().any(|c| c == "session-authority-v1") {
        return Err("the gateway does not advertise session-authority-v1".to_string());
    }
    let code_sha = value
        .get("code_sha")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Ok(GatewayEndpoint {
        api_origin,
        profile_id,
        instance_id,
        runtime_protocol,
        capabilities,
        code_sha,
    })
}

/// Parses `hermes gateway attach [--start] --json`. Never repeats any ticket in an error.
pub fn parse_attach_verdict(stdout: &str) -> Result<AttachVerdict, String> {
    let val = last_json_object(stdout)
        .ok_or_else(|| "the Hermes command printed no attach answer".to_string())?;
    let state = val
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let reason_code = val
        .get("reason_code")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let restart_wait = state == "draining" && reason_code.as_deref() == Some("restart_wait");
    if state == "ready" || restart_wait {
        let ep_val = val
            .get("endpoint")
            .ok_or_else(|| "the attach answer did not include a gateway endpoint".to_string())?;
        let endpoint = parse_endpoint(ep_val)?;
        return Ok(AttachVerdict::Ready {
            endpoint,
            restart_wait,
        });
    }
    let detail = val
        .get("detail")
        .or_else(|| val.get("message"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.lines().next().unwrap_or(s).to_string());
    let summary = match (&reason_code, &detail) {
        (Some(reason), Some(det)) => format!("Gateway {state} ({reason}): {det}"),
        (Some(reason), None) => format!("Gateway {state} ({reason})"),
        (None, Some(det)) => format!("Gateway {state}: {det}"),
        (None, None) => format!(
            "Gateway {}",
            if state.is_empty() { "not ready" } else { &state }
        ),
    };
    if state == "absent" {
        Ok(AttachVerdict::Absent {
            reason_code,
            message: summary,
        })
    } else {
        Ok(AttachVerdict::Refused {
            state,
            reason_code,
            message: summary,
        })
    }
}

/// Outcome of reading the `hello` line from `hermes gateway tickets --serve --json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HelloVerdict {
    Ready(GatewayEndpoint),
    Error {
        code: String,
        reason_code: Option<String>,
        message: String,
    },
}

pub fn parse_serve_hello(line: &str) -> Result<HelloVerdict, String> {
    let val: Value = serde_json::from_str(line.trim())
        .map_err(|_| "tickets --serve printed unreadable hello JSON".to_string())?;
    match val.get("type").and_then(Value::as_str) {
        Some("hello") => {
            let protocol = val.get("protocol").and_then(Value::as_u64).unwrap_or(0);
            if protocol != TICKETS_PROTOCOL {
                return Err(format!("unsupported tickets --serve protocol ({protocol})"));
            }
            let ep = val
                .get("endpoint")
                .ok_or_else(|| "tickets --serve hello is missing endpoint".to_string())?;
            Ok(HelloVerdict::Ready(parse_endpoint(ep)?))
        }
        Some("error") => {
            let err = val.get("error").unwrap_or(&Value::Null);
            let code = err
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("unavailable")
                .to_string();
            let reason_code = err
                .get("reason_code")
                .and_then(Value::as_str)
                .map(str::to_string);
            let message = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("gateway unavailable")
                .to_string();
            Ok(HelloVerdict::Error {
                code,
                reason_code,
                message,
            })
        }
        _ => Err("tickets --serve did not send a hello line".to_string()),
    }
}

/// Reply to one ticket mint request on `tickets --serve`. Never repeats tickets in errors.
pub enum TicketReply {
    Ok { ticket: String, expires_in: u64 },
    Error { code: String, message: String },
}

pub fn parse_ticket_reply(line: &str, expected_id: u64) -> Result<TicketReply, String> {
    let val: Value = serde_json::from_str(line.trim())
        .map_err(|_| "tickets --serve printed unreadable reply".to_string())?;
    if val.get("id").and_then(Value::as_u64) != Some(expected_id) {
        return Err("tickets --serve reply id mismatch".to_string());
    }
    if val.get("ok").and_then(Value::as_bool) == Some(true) {
        let ticket = val
            .get("ticket")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "tickets --serve returned an empty ticket".to_string())?
            .to_string();
        let expires_in = val.get("expires_in").and_then(Value::as_u64).unwrap_or(30);
        return Ok(TicketReply::Ok { ticket, expires_in });
    }
    let err = val.get("error").unwrap_or(&Value::Null);
    let code = err
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("ticket_unavailable")
        .to_string();
    let message = err
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("gateway refused the ticket")
        .to_string();
    Ok(TicketReply::Error { code, message })
}

/// One open `hermes --profile default gateway tickets --serve --json` child process.
struct ServeProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    endpoint: GatewayEndpoint,
    next_id: u64,
}

impl ServeProcess {
    fn spawn(hermes_bin: &PathBuf, hermes_home: Option<&str>) -> Result<Self, DialError> {
        let mut cmd = Command::new(hermes_bin);
        cmd.args(["--profile", "default", "gateway", "tickets", "--serve", "--json"]);
        if let Some(home) = hermes_home.map(str::trim).filter(|h| !h.is_empty()) {
            cmd.env("HERMES_HOME", home);
        }
        cmd.stdin(Stdio::piped());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| DialError::Retryable(format!("could not start Hermes ticket process ({e})")))?;
        let stdin = child.stdin.take();
        let stdout_pipe = child
            .stdout
            .take()
            .ok_or_else(|| DialError::Retryable("Hermes ticket process had no stdout".into()))?;
        let mut stdout = BufReader::new(stdout_pipe);
        let mut hello_line = String::new();
        let read = stdout
            .read_line(&mut hello_line)
            .map_err(|e| DialError::Retryable(format!("could not read tickets --serve hello ({e})")))?;
        if read == 0 {
            let _ = child.kill();
            let _ = child.wait();
            return Err(DialError::Retryable(
                "Hermes ticket process closed before saying hello".into(),
            ));
        }
        let endpoint = match parse_serve_hello(&hello_line) {
            Ok(HelloVerdict::Ready(ep)) => ep,
            Ok(HelloVerdict::Error { code, message, .. }) => {
                let _ = child.kill();
                let _ = child.wait();
                return match code.as_str() {
                    "absent" | "starting" | "draining" => Err(DialError::Retryable(message)),
                    _ => Err(DialError::Refused(message)),
                };
            }
            Err(reason) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(DialError::Retryable(reason));
            }
        };
        Ok(Self {
            child,
            stdin,
            stdout,
            endpoint,
            next_id: 0,
        })
    }

    fn mint(&mut self, purpose: &str, profile: Option<&str>) -> Result<(String, u64), (String, String)> {
        self.next_id += 1;
        let id = self.next_id;
        let mut req = json!({ "id": id, "purpose": purpose });
        if purpose != "interactive" {
            if let Some(p) = profile.map(str::trim).filter(|p| !p.is_empty() && !p.eq_ignore_ascii_case("default")) {
                req["profile"] = json!(p);
            }
        }
        let mut line = req.to_string();
        if line.len() > MAX_TICKET_LINE_BYTES {
            return Err(("invalid_request".into(), "ticket request exceeded line limit".into()));
        }
        line.push('\n');
        let Some(stdin) = self.stdin.as_mut() else {
            return Err(("ticket_unavailable".into(), "ticket process stdin closed".into()));
        };
        if stdin.write_all(line.as_bytes()).is_err() || stdin.flush().is_err() {
            return Err(("ticket_unavailable".into(), "ticket process closed".into()));
        }
        let mut reply_line = String::new();
        match self.stdout.read_line(&mut reply_line) {
            Ok(0) | Err(_) => Err(("ticket_unavailable".into(), "ticket process closed".into())),
            Ok(_) => match parse_ticket_reply(&reply_line, id) {
                Ok(TicketReply::Ok { ticket, expires_in }) => Ok((ticket, expires_in)),
                Ok(TicketReply::Error { code, message }) => Err((code, message)),
                Err(msg) => Err(("ticket_unavailable".into(), msg)),
            },
        }
    }
}

impl Drop for ServeProcess {
    fn drop(&mut self) {
        // Close stdin first so `tickets --serve` exits cleanly with status 0.
        self.stdin.take();
        let deadline = Instant::now() + Duration::from_millis(800);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Sliding-window owner recovery budget (Proof E §D: max 3 `--start` attempts per 60 s).
#[derive(Default)]
pub struct OwnerRecoveryBudget {
    attempts: VecDeque<Instant>,
}

impl OwnerRecoveryBudget {
    pub fn claim(&mut self, now: Instant) -> bool {
        while let Some(&front) = self.attempts.front() {
            if now.saturating_duration_since(front) >= OWNER_RECOVERY_WINDOW {
                self.attempts.pop_front();
            } else {
                break;
            }
        }
        if self.attempts.len() >= OWNER_RECOVERY_LIMIT {
            return false;
        }
        self.attempts.push_back(now);
        true
    }
}

/// Trait abstracting host-level WebSocket and native-http ticket dialing so production uses
/// the 6-rule Hermes CLI and tests can drive every rule deterministically without spawning Python.
pub type DialWsFuture = Pin<Box<dyn Future<Output = Result<DialGrant, DialError>> + Send>>;
pub type MintHttpFuture = Pin<Box<dyn Future<Output = Result<HttpTicketGrant, DialError>> + Send>>;

pub trait HostDialer: Send + Sync {
    fn dial_ws(&self) -> DialWsFuture;
    fn mint_http(&self, profile: Option<String>) -> MintHttpFuture;
    fn probe_succeeded(&self) -> bool;
    fn invalidate_channel(&self);
    fn transport_kind(&self) -> NativeTransportKind {
        NativeTransportKind::LocalLoopback
    }
    /// Optional HTTP client override used by `HostLink::native_http` (for `RemoteNative`,
    /// guarantees `redirect(Policy::none())` and enables test-only TLS roots).
    fn http_client_override(&self) -> Option<&reqwest::Client> {
        None
    }
    /// Optional WebSocket TLS connector override (production returns `None` so
    /// `tokio-tungstenite` uses standard rustls + webpki-roots).
    fn tls_connector(&self) -> Option<tokio_tungstenite::Connector> {
        None
    }
}

#[derive(Default)]
struct CliDialerState {
    hermes_bin: Option<PathBuf>,
    probe: Option<TicketsProbe>,
    probe_unsupported: Option<String>,
    serve: Option<ServeProcess>,
    recovery_budget: OwnerRecoveryBudget,
}

/// Production host dialer obeying all six rules from `gateway-ssh-clients.md`.
pub struct CliHostDialer {
    hermes_home: Option<String>,
    state: Arc<Mutex<CliDialerState>>,
}

impl CliHostDialer {
    pub fn new(hermes_home: Option<String>) -> Self {
        Self {
            hermes_home,
            state: Arc::new(Mutex::new(CliDialerState::default())),
        }
    }

    fn run_cli(
        bin: &PathBuf,
        args: &[&str],
        hermes_home: Option<&str>,
    ) -> Result<(String, Option<i32>), std::io::Error> {
        let mut cmd = Command::new(bin);
        cmd.args(args);
        if let Some(home) = hermes_home.map(str::trim).filter(|h| !h.is_empty()) {
            cmd.env("HERMES_HOME", home);
        }
        cmd.stdin(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let output = cmd.output()?;
        Ok((
            String::from_utf8_lossy(&output.stdout).into_owned(),
            output.status.code(),
        ))
    }

    /// Rule 1: probe first (up to 2 attempts on indeterminate exits).
    fn ensure_probe(
        state: &mut CliDialerState,
        hermes_home: Option<&str>,
    ) -> Result<(PathBuf, TicketsProbe), DialError> {
        if let (Some(bin), Some(probe)) = (state.hermes_bin.clone(), state.probe.clone()) {
            return Ok((bin, probe));
        }
        if let Some(reason) = state.probe_unsupported.clone() {
            return Err(DialError::Unsupported(reason));
        }
        // Try candidates until one executes (handles `hermes` missing from PATH while in LocalAppData)
        let mut found_bin: Option<PathBuf> = None;
        let mut last_err = "the Hermes command was not found on this computer".to_string();
        for candidate in hermes_candidates(hermes_home) {
            if candidate.components().count() > 1 && !candidate.is_file() {
                continue;
            }
            for attempt in 1..=PROBE_ATTEMPTS {
                match Self::run_cli(
                    &candidate,
                    &["gateway", "tickets", "--probe", "--json"],
                    hermes_home,
                ) {
                    Ok((stdout, code)) => {
                        found_bin = Some(candidate.clone());
                        match parse_probe(&stdout, code) {
                            ProbeOutcome::Supported(probe) => {
                                state.hermes_bin = Some(candidate.clone());
                                state.probe = Some(probe.clone());
                                return Ok((candidate, probe));
                            }
                            ProbeOutcome::Unsupported(reason) => {
                                state.probe_unsupported = Some(reason.clone());
                                return Err(DialError::Unsupported(reason));
                            }
                            ProbeOutcome::Indeterminate(reason) => {
                                last_err = reason;
                                if attempt < PROBE_ATTEMPTS {
                                    continue;
                                }
                                return Err(DialError::Retryable(format!(
                                    "Could not probe Hermes gateway tickets ({last_err})."
                                )));
                            }
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => break,
                    Err(err) => {
                        last_err = format!("could not run Hermes probe ({err})");
                        break;
                    }
                }
            }
            if found_bin.is_some() {
                break;
            }
        }
        Err(DialError::Unsupported(last_err))
    }

    /// Fast cold-start path when a concrete `hermes` binary path exists on disk: runs the three
    /// read-only commands (`tickets --probe`, `attach` without `--start`, and `tickets --serve`)
    /// concurrently so steady-state startup pays one Python boot (~5.5 s) instead of three (~16 s),
    /// while strictly enforcing all six Hermes client rules:
    /// - Rule 1: `probe` decides the path before any socket is dialed or any fallback is taken.
    /// - Rule 2: none of the three concurrent commands ever passes `--start`.
    /// - `instance_id` of `tickets --serve` must equal `attach`'s `instance_id` to use the fast hit.
    fn try_parallel_cold_boot(
        state: &mut CliDialerState,
        hermes_home: Option<&str>,
    ) -> Result<bool, DialError> {
        if state.probe.is_some() || state.probe_unsupported.is_some() || state.serve.is_some() {
            return Ok(false);
        }
        let Some(candidate) = hermes_candidates(hermes_home)
            .into_iter()
            .find(|p| p.components().count() > 1 && p.is_file())
        else {
            return Ok(false);
        };

        let (probe_res, attach_res, serve_res) = std::thread::scope(|s| {
            let h_probe = s.spawn(|| {
                Self::run_cli(
                    &candidate,
                    &["gateway", "tickets", "--probe", "--json"],
                    hermes_home,
                )
            });
            let h_attach = s.spawn(|| {
                Self::run_cli(
                    &candidate,
                    &["--profile", "default", "gateway", "attach", "--json"],
                    hermes_home,
                )
            });
            let h_serve = s.spawn(|| ServeProcess::spawn(&candidate, hermes_home));
            (
                h_probe.join().ok(),
                h_attach.join().ok(),
                h_serve.join().ok(),
            )
        });

        let Some(Ok((probe_stdout, probe_code))) = probe_res else {
            drop(serve_res);
            return Ok(false);
        };

        // Rule 1: evaluate the probe first before trusting anything else.
        let probe = match parse_probe(&probe_stdout, probe_code) {
            ProbeOutcome::Supported(p) => {
                state.hermes_bin = Some(candidate.clone());
                state.probe = Some(p.clone());
                p
            }
            ProbeOutcome::Unsupported(reason) => {
                drop(serve_res);
                state.probe_unsupported = Some(reason.clone());
                return Err(DialError::Unsupported(reason));
            }
            ProbeOutcome::Indeterminate(_) => {
                drop(serve_res);
                return Ok(false);
            }
        };

        // Check whether read-only `attach` + `tickets --serve` both succeeded on the same instance.
        if let Some(Ok((attach_stdout, _))) = attach_res {
            match parse_attach_verdict(&attach_stdout) {
                Ok(AttachVerdict::Ready { endpoint, .. }) => {
                    if let Some(Ok(serve)) = serve_res {
                        if serve.endpoint.instance_id == endpoint.instance_id {
                            state.serve = Some(serve);
                            return Ok(true);
                        }
                        drop(serve);
                    }
                    // Gateway was replaced mid-boot or `serve` failed; fall through to normal loop.
                    return Ok(false);
                }
                Ok(AttachVerdict::Absent { .. }) => {
                    drop(serve_res);
                    if probe.windows_service_session {
                        return Err(DialError::Refused(SERVICE_SESSION_NOT_RUNNING.to_string()));
                    }
                    // Fall through to `ensure_serve_open` which will run `attach --start --json`.
                    return Ok(false);
                }
                Ok(AttachVerdict::Refused {
                    state: st, message, ..
                }) => {
                    drop(serve_res);
                    return match st.as_str() {
                        "starting" | "draining" => Err(DialError::Retryable(message)),
                        _ => Err(DialError::Refused(message)),
                    };
                }
                Err(_) => {
                    drop(serve_res);
                    return Ok(false);
                }
            }
        }

        drop(serve_res);
        Ok(false)
    }

    /// Rules 2 & 3: attach (with `--start` unless Windows service session or recovery budget exhausted),
    /// then open ONE `tickets --serve --json` process and verify `instance_id` matches.
    fn ensure_serve_open(
        state: &mut CliDialerState,
        hermes_home: Option<&str>,
    ) -> Result<(), DialError> {
        if state.serve.is_some() {
            return Ok(());
        }
        if Self::try_parallel_cold_boot(state, hermes_home)? {
            return Ok(());
        }
        let (bin, probe) = Self::ensure_probe(state, hermes_home)?;
        if state.serve.is_some() {
            return Ok(());
        }

        for attempt in 0..2 {
            // Rule 2: Windows service session NEVER runs `--start`.
            let allow_start =
                !probe.windows_service_session && state.recovery_budget.claim(Instant::now());
            let args: &[&str] = if allow_start {
                &["--profile", "default", "gateway", "attach", "--start", "--json"]
            } else {
                &["--profile", "default", "gateway", "attach", "--json"]
            };
            let (stdout, _code) = Self::run_cli(&bin, args, hermes_home).map_err(|e| {
                DialError::Retryable(format!("could not run `hermes gateway attach` ({e})"))
            })?;
            let attached = match parse_attach_verdict(&stdout) {
                Ok(AttachVerdict::Ready { endpoint, .. }) => endpoint,
                Ok(AttachVerdict::Absent { message, .. }) => {
                    if probe.windows_service_session {
                        return Err(DialError::Refused(SERVICE_SESSION_NOT_RUNNING.to_string()));
                    }
                    return Err(DialError::Retryable(message));
                }
                Ok(AttachVerdict::Refused {
                    state: st, message, ..
                }) => {
                    return match st.as_str() {
                        "starting" | "draining" => Err(DialError::Retryable(message)),
                        _ => Err(DialError::Refused(message)),
                    };
                }
                Err(reason) => return Err(DialError::Retryable(reason)),
            };

            let serve = ServeProcess::spawn(&bin, hermes_home)?;
            if serve.endpoint.instance_id != attached.instance_id {
                // Gateway was replaced between `attach` and `tickets --serve`: drop and re-attach once.
                drop(serve);
                if attempt == 0 {
                    continue;
                }
                return Err(DialError::Retryable(
                    "Hermes gateway was replaced while opening the ticket channel".into(),
                ));
            }
            state.serve = Some(serve);
            return Ok(());
        }
        Err(DialError::Retryable(
            "could not open Hermes gateway ticket channel".into(),
        ))
    }

    fn mint_blocking(
        state_arc: Arc<Mutex<CliDialerState>>,
        hermes_home: Option<String>,
        purpose: String,
        profile: Option<String>,
    ) -> Result<(GatewayEndpoint, String, u64), DialError> {
        let mut state = state_arc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for attempt in 0..2 {
            Self::ensure_serve_open(&mut state, hermes_home.as_deref())?;
            let Some(serve) = state.serve.as_mut() else {
                return Err(DialError::Retryable("ticket channel unavailable".into()));
            };
            match serve.mint(&purpose, profile.as_deref()) {
                Ok((ticket, expires_in)) => {
                    return Ok((serve.endpoint.clone(), ticket, expires_in));
                }
                Err((code, message)) if code == "ticket_unavailable" => {
                    // Gateway stopped or was replaced: close channel, re-attach once.
                    state.serve = None;
                    if attempt == 0 {
                        continue;
                    }
                    return Err(DialError::Retryable(message));
                }
                Err((code, message)) => {
                    // Profile-level refusal (`unknown_profile`, `profile_not_served`, `unsupported_purpose`):
                    // channel stays open for other agents!
                    return Err(DialError::Refused(format!("{message} ({code})")));
                }
            }
        }
        Err(DialError::Retryable("gateway ticket unavailable".into()))
    }
}

impl HostDialer for CliHostDialer {
    fn dial_ws(&self) -> DialWsFuture {
        let state = Arc::clone(&self.state);
        let hermes_home = self.hermes_home.clone();
        Box::pin(async move {
            let work = tokio::task::spawn_blocking(move || {
                Self::mint_blocking(state, hermes_home, "interactive".to_string(), None)
            });
            let result = tokio::time::timeout(
                PROBE_TIMEOUT + ATTACH_TIMEOUT + HELLO_TIMEOUT + TICKET_MINT_TIMEOUT,
                work,
            )
            .await
            .map_err(|_| DialError::Retryable("Hermes gateway connection timed out".into()))?
            .map_err(|_| DialError::Retryable("Hermes gateway task stopped unexpectedly".into()))??;

            let (endpoint, ticket, _expires_in) = result;
            let url = ws_url_from_api_origin(&endpoint.api_origin)
                .ok_or_else(|| DialError::Refused("the gateway's session connection is not on this computer".into()))?;
            let protocols = vec![
                PROTOCOL.to_string(),
                format!("hermes-gateway-ticket.{ticket}"),
            ];
            Ok(DialGrant {
                url,
                protocols,
                transport: NativeTransportKind::LocalLoopback,
                api_origin: Some(endpoint.api_origin),
                instance_id: Some(endpoint.instance_id),
                code_sha: endpoint.code_sha,
                probe_succeeded: true,
                multiplexed: true,
            })
        })
    }

    fn mint_http(&self, profile: Option<String>) -> MintHttpFuture {
        let state = Arc::clone(&self.state);
        let hermes_home = self.hermes_home.clone();
        Box::pin(async move {
            let work = tokio::task::spawn_blocking(move || {
                Self::mint_blocking(state, hermes_home, "native-http".to_string(), profile)
            });
            let (endpoint, ticket, expires_in) = tokio::time::timeout(
                ATTACH_TIMEOUT + HELLO_TIMEOUT + TICKET_MINT_TIMEOUT,
                work,
            )
            .await
            .map_err(|_| DialError::Retryable("Hermes ticket request timed out".into()))?
            .map_err(|_| DialError::Retryable("Hermes ticket task stopped unexpectedly".into()))??;
            Ok(HttpTicketGrant::gateway_ticket(
                endpoint.api_origin,
                ticket,
                expires_in,
            ))
        })
    }

    fn probe_succeeded(&self) -> bool {
        self.state
            .lock()
            .map(|s| s.probe.is_some())
            .unwrap_or(false)
    }

    fn invalidate_channel(&self) {
        if let Ok(mut s) = self.state.lock() {
            s.serve = None;
        }
    }
}

/// Remote HTTPS native gateway dialer.
///
/// Authenticates against a remote Hermes gateway running the unified Webapp/HTTPS listener
/// (`webapp.enabled: true`):
/// - REST routes (`native-http`) send `X-Hermes-Session-Token: <token>` with no redirects.
/// - Each WebSocket connect mints a fresh single-use 30 s gateway ticket via
///   `POST <base_url>/api/webapp/socket-ticket?socket=gateway` and redeems it via
///   `Sec-WebSocket-Protocol: hermes-gateway-v1, hermes-gateway-ticket.<ticket>` over `wss://`.
/// - Strictly refuses plain `http://` URLs and redirects, and never falls back to `:8642`.
pub struct RemoteNativeDialer {
    base_url: String,
    secret_ref: String,
    secrets: Arc<dyn SecretStore>,
    http: reqwest::Client,
    #[cfg(test)]
    test_tls_connector: Option<tokio_tungstenite::Connector>,
}

impl RemoteNativeDialer {
    pub fn new(base_url: String, secret_ref: String, secrets: Arc<dyn SecretStore>) -> Self {
        let http = crate::loopback::configure_client(reqwest::Client::builder())
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(REMOTE_CONNECT_TIMEOUT)
            .build()
            .expect("remote native reqwest client builds");
        Self {
            base_url,
            secret_ref,
            secrets,
            http,
            #[cfg(test)]
            test_tls_connector: None,
        }
    }

    #[cfg(test)]
    pub fn with_test_tls(
        base_url: String,
        secret_ref: String,
        secrets: Arc<dyn SecretStore>,
        http: reqwest::Client,
        tls_connector: tokio_tungstenite::Connector,
    ) -> Self {
        Self {
            base_url,
            secret_ref,
            secrets,
            http,
            test_tls_connector: Some(tls_connector),
        }
    }

    fn resolve_session_token(
        secrets: &dyn SecretStore,
        secret_ref: &str,
    ) -> Result<String, DialError> {
        let raw = secrets.get_secret(secret_ref).map_err(|e| {
            DialError::Refused(format!(
                "Could not read the remote gateway session token from the credential store ({e})."
            ))
        })?;
        match raw.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
            Some(token) => Ok(token),
            None => Err(DialError::Refused(
                "This remote native gateway needs a session token. Save the gateway's session token in Settings → Hosts & gateways."
                    .to_string(),
            )),
        }
    }
}

impl HostDialer for RemoteNativeDialer {
    fn dial_ws(&self) -> DialWsFuture {
        let base_url = self.base_url.clone();
        let secret_ref = self.secret_ref.clone();
        let secrets = Arc::clone(&self.secrets);
        let http = self.http.clone();
        Box::pin(async move {
            let clean_base =
                validate_remote_native_base_url(&base_url).map_err(DialError::Refused)?;
            let ws_url =
                remote_ws_url_from_base_url(&clean_base).map_err(DialError::Refused)?;
            let token = Self::resolve_session_token(secrets.as_ref(), &secret_ref)?;
            let ticket_url = format!("{clean_base}{REMOTE_SOCKET_TICKET_PATH}");
            let req = http
                .post(&ticket_url)
                .header(SESSION_TOKEN_HEADER, &token)
                .timeout(TICKET_MINT_TIMEOUT);
            let resp = crate::loopback::send(req)
                .await
                .map_err(|err| classify_reqwest_error(&err, "POST /api/webapp/socket-ticket"))?;

            let status = resp.status().as_u16();
            if resp.status().is_redirection() {
                return Err(DialError::Refused(format!(
                    "Remote gateway returned an unexpected redirect (HTTP {status}) when minting a session ticket. Redirects are not allowed for remote native connections; configure the final https:// address directly."
                )));
            }
            if matches!(status, 401 | 403) {
                return Err(DialError::Refused(format!(
                    "Remote gateway rejected the session token (HTTP {status}). Check or update the session token in Settings → Hosts & gateways."
                )));
            }
            if matches!(status, 404 | 405) {
                return Err(DialError::Refused(format!(
                    "Remote gateway does not have the native webapp listener enabled (HTTP {status}). Enable `webapp.enabled: true` on the remote Hermes gateway and point Iris at its HTTPS webapp address, or switch this host to HTTP API (older mode) in Settings → Hosts & gateways."
                )));
            }
            if !(200..300).contains(&status) {
                if status == 429 || status >= 500 {
                    return Err(DialError::Retryable(format!(
                        "Remote gateway is temporarily unavailable while minting a session ticket (HTTP {status})."
                    )));
                }
                return Err(DialError::Refused(format!(
                    "Remote gateway refused the session ticket request (HTTP {status})."
                )));
            }

            let body = read_body(resp, MAX_TICKET_LINE_BYTES)
                .await
                .map_err(|_| {
                    DialError::Refused(
                        "Remote gateway returned an oversized or unreadable socket ticket response."
                            .to_string(),
                    )
                })?;
            let (ticket, _expires_in) =
                parse_remote_socket_ticket(&body).map_err(DialError::Refused)?;

            let protocols = vec![
                PROTOCOL.to_string(),
                format!("hermes-gateway-ticket.{ticket}"),
            ];
            Ok(DialGrant {
                url: ws_url,
                protocols,
                transport: NativeTransportKind::RemoteHttps,
                api_origin: Some(clean_base),
                instance_id: None,
                code_sha: None,
                probe_succeeded: true,
                multiplexed: true,
            })
        })
    }

    fn mint_http(&self, _profile: Option<String>) -> MintHttpFuture {
        let base_url = self.base_url.clone();
        let secret_ref = self.secret_ref.clone();
        let secrets = Arc::clone(&self.secrets);
        Box::pin(async move {
            let clean_base =
                validate_remote_native_base_url(&base_url).map_err(DialError::Refused)?;
            let token = Self::resolve_session_token(secrets.as_ref(), &secret_ref)?;
            Ok(HttpTicketGrant::session_token(clean_base, token))
        })
    }

    fn probe_succeeded(&self) -> bool {
        // Explicit RemoteNative hosts must never silently fall back to :8642 HTTP API.
        true
    }

    fn invalidate_channel(&self) {}

    fn transport_kind(&self) -> NativeTransportKind {
        NativeTransportKind::RemoteHttps
    }

    fn http_client_override(&self) -> Option<&reqwest::Client> {
        Some(&self.http)
    }

    fn tls_connector(&self) -> Option<tokio_tungstenite::Connector> {
        #[cfg(test)]
        {
            self.test_tls_connector.clone()
        }
        #[cfg(not(test))]
        {
            None
        }
    }
}

/// Clean transport enum uniting the two production native gateway dialers (`LocalNative` and
/// `RemoteNative`) so `HostLink` runs the exact same JSON-RPC `/api/ws` loop and `native-http`
/// path for both.
pub enum NativeHostDialer {
    Local(CliHostDialer),
    Remote(RemoteNativeDialer),
}

impl HostDialer for NativeHostDialer {
    fn dial_ws(&self) -> DialWsFuture {
        match self {
            Self::Local(d) => d.dial_ws(),
            Self::Remote(d) => d.dial_ws(),
        }
    }

    fn mint_http(&self, profile: Option<String>) -> MintHttpFuture {
        match self {
            Self::Local(d) => d.mint_http(profile),
            Self::Remote(d) => d.mint_http(profile),
        }
    }

    fn probe_succeeded(&self) -> bool {
        match self {
            Self::Local(d) => d.probe_succeeded(),
            Self::Remote(d) => d.probe_succeeded(),
        }
    }

    fn invalidate_channel(&self) {
        match self {
            Self::Local(d) => d.invalidate_channel(),
            Self::Remote(d) => d.invalidate_channel(),
        }
    }

    fn transport_kind(&self) -> NativeTransportKind {
        match self {
            Self::Local(d) => d.transport_kind(),
            Self::Remote(d) => d.transport_kind(),
        }
    }

    fn http_client_override(&self) -> Option<&reqwest::Client> {
        match self {
            Self::Local(d) => d.http_client_override(),
            Self::Remote(d) => d.http_client_override(),
        }
    }

    fn tls_connector(&self) -> Option<tokio_tungstenite::Connector> {
        match self {
            Self::Local(d) => d.tls_connector(),
            Self::Remote(d) => d.tls_connector(),
        }
    }
}

/// Adapter wrapping a legacy per-agent `AttachFn` (used by unit tests from #122).
pub struct LegacyAttachDialer {
    attach: AttachFn,
    target: AttachTarget,
}

impl LegacyAttachDialer {
    pub fn new(attach: AttachFn, target: AttachTarget) -> Self {
        Self { attach, target }
    }
}

impl HostDialer for LegacyAttachDialer {
    fn dial_ws(&self) -> DialWsFuture {
        let attach = Arc::clone(&self.attach);
        let target = self.target.clone();
        Box::pin(async move {
            let grant = (attach)(target).await.map_err(DialError::Unsupported)?;
            Ok(DialGrant {
                url: grant.url,
                protocols: grant.protocols,
                transport: NativeTransportKind::LocalLoopback,
                api_origin: None,
                instance_id: None,
                code_sha: None,
                probe_succeeded: false,
                multiplexed: true,
            })
        })
    }

    fn mint_http(&self, _profile: Option<String>) -> MintHttpFuture {
        Box::pin(async {
            Err(DialError::Unsupported(
                "native-http tickets are not available on this dialer".into(),
            ))
        })
    }

    fn probe_succeeded(&self) -> bool {
        false
    }

    fn invalidate_channel(&self) {}
}
