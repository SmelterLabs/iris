//! Browser sandboxes: the remote browsers a user runs themselves (noVNC, Kasm, a browser in
//! Docker, any self-hosted remote browser) and opens in the Sandbox tab of the right rail.
//!
//! This module holds the address rules, the edits of `config.sandboxes`, and the connection
//! test. The test asks the address for its response headers and works out whether the page
//! may be shown inside another app (an embedded frame) or has to open in a window of its own.
//! The rules are plain functions so they can be tested without a running app; the commands at
//! the bottom only apply, save and announce.

use crate::config::{IrisConfig, SandboxConfig, SandboxDisplayMode};
use crate::workspace_settings::{apply_and_save, unique_id, FieldError, SettingsError};
use crate::AppState;
use crate::IrisState as State;
use reqwest::header::{HeaderMap, CONTENT_SECURITY_POLICY, X_FRAME_OPTIONS};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// Emitted with the complete new sandbox list after every successful change.
pub const SANDBOXES_CHANGED_EVENT: &str = "iris://sandboxes-changed";

const MAX_NAME_CHARS: usize = 60;
const MAX_DESCRIPTION_CHARS: usize = 200;
const MAX_URL_CHARS: usize = 2048;
const MAX_AGENT_TOOLS: usize = 20;
const MAX_AGENT_TOOL_CHARS: usize = 100;
pub const MAX_SANDBOXES: usize = 24;

// --- Address rules --------------------------------------------------------------------------

/// Check a sandbox address and return it in normalized form.
///
/// Only `http://` and `https://` addresses are accepted. Every address that reaches the
/// config file, the connection test, the embedded frame or a sandbox window went through
/// here first.
pub fn validate_sandbox_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter the sandbox address, for example https://sandbox.example.com/.".to_string());
    }
    if trimmed.chars().count() > MAX_URL_CHARS {
        return Err(format!("Use an address of at most {MAX_URL_CHARS} characters."));
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("The address cannot contain spaces.".to_string());
    }
    let needs_scheme = "Enter a full address that starts with http:// or https://.";
    let url = Url::parse(trimmed).map_err(|_| needs_scheme.to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(needs_scheme.to_string());
    }
    if url.host_str().map(str::is_empty).unwrap_or(true) {
        return Err("The address is missing a host name.".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(
            "Do not put a user name or password in the address. Sign in inside the sandbox instead."
                .to_string(),
        );
    }
    let carries_password = url.query_pairs().any(|(key, _)| {
        matches!(key.to_ascii_lowercase().as_str(), "password" | "passwd" | "pwd")
    });
    if carries_password {
        return Err(
            "Do not put a password in the address: it would be saved in the config file. Sign in inside the sandbox instead."
                .to_string(),
        );
    }
    Ok(url.to_string())
}

// --- Editing the list -----------------------------------------------------------------------

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SandboxInput {
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Unset keeps the saved mode when editing, and means `embedded` for a new sandbox.
    #[serde(default)]
    pub display_mode: Option<SandboxDisplayMode>,
    /// Unset keeps the saved list when editing, and means none for a new sandbox.
    #[serde(default)]
    pub agent_tools: Option<Vec<String>>,
    /// Unset keeps the saved list when editing, and means none for a new sandbox.
    #[serde(default)]
    pub release_tools: Option<Vec<String>>,
}

fn push_field(errors: &mut Vec<FieldError>, field: &str, message: impl Into<String>) {
    errors.push(FieldError {
        field: field.to_string(),
        message: message.into(),
    });
}

fn fields_error(fields: Vec<FieldError>) -> SettingsError {
    SettingsError {
        message: fields
            .first()
            .map(|f| f.message.clone())
            .unwrap_or_else(|| "Some values are not valid.".to_string()),
        fields,
    }
}

fn clean_name(
    cfg: &IrisConfig,
    editing_id: Option<&str>,
    raw: &str,
    errors: &mut Vec<FieldError>,
) -> String {
    let name = raw.trim().to_string();
    if name.is_empty() {
        push_field(errors, "name", "Enter a name.");
    } else if name.chars().count() > MAX_NAME_CHARS {
        push_field(
            errors,
            "name",
            format!("Use a name of at most {MAX_NAME_CHARS} characters."),
        );
    } else if cfg
        .sandboxes
        .iter()
        .filter(|s| Some(s.id.as_str()) != editing_id)
        .any(|s| s.name.trim().to_lowercase() == name.to_lowercase())
    {
        push_field(errors, "name", "Another sandbox already uses this name.");
    }
    name
}

/// A list of tool names, trimmed, without blanks or repeats. None when none was sent.
fn clean_tools(
    field: &str,
    raw: Option<&Vec<String>>,
    errors: &mut Vec<FieldError>,
) -> Option<Vec<String>> {
    let mut clean: Vec<String> = Vec::new();
    for tool in raw?.iter().map(|t| t.trim()).filter(|t| !t.is_empty()) {
        if !clean.iter().any(|seen| seen.eq_ignore_ascii_case(tool)) {
            clean.push(tool.to_string());
        }
    }
    if clean.len() > MAX_AGENT_TOOLS {
        push_field(errors, field, format!("List at most {MAX_AGENT_TOOLS} tool names."));
    } else if clean.iter().any(|t| t.chars().count() > MAX_AGENT_TOOL_CHARS) {
        push_field(
            errors,
            field,
            format!("Use tool names of at most {MAX_AGENT_TOOL_CHARS} characters."),
        );
    }
    Some(clean)
}

struct CleanSandbox {
    name: String,
    url: String,
    description: Option<String>,
    agent_tools: Option<Vec<String>>,
    release_tools: Option<Vec<String>>,
}

fn clean_input(
    cfg: &IrisConfig,
    editing_id: Option<&str>,
    input: &SandboxInput,
) -> Result<CleanSandbox, SettingsError> {
    let mut errors = Vec::new();
    let name = clean_name(cfg, editing_id, &input.name, &mut errors);
    let url = match validate_sandbox_url(&input.url) {
        Ok(url) => url,
        Err(message) => {
            push_field(&mut errors, "url", message);
            String::new()
        }
    };
    let description = input
        .description
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(ToString::to_string);
    if description
        .as_deref()
        .is_some_and(|d| d.chars().count() > MAX_DESCRIPTION_CHARS)
    {
        push_field(
            &mut errors,
            "description",
            format!("Use a description of at most {MAX_DESCRIPTION_CHARS} characters."),
        );
    }
    let agent_tools = clean_tools("agentTools", input.agent_tools.as_ref(), &mut errors);
    let release_tools = clean_tools("releaseTools", input.release_tools.as_ref(), &mut errors);
    if !errors.is_empty() {
        return Err(fields_error(errors));
    }
    Ok(CleanSandbox {
        name,
        url,
        description,
        agent_tools,
        release_tools,
    })
}

fn gone() -> SettingsError {
    SettingsError::general("This sandbox no longer exists.")
}

/// Add a sandbox and return its generated id. The id never changes afterwards.
pub fn create_sandbox(cfg: &mut IrisConfig, input: &SandboxInput) -> Result<String, SettingsError> {
    if cfg.sandboxes.len() >= MAX_SANDBOXES {
        return Err(SettingsError::general(format!(
            "Iris keeps at most {MAX_SANDBOXES} sandboxes. Remove one first."
        )));
    }
    let clean = clean_input(cfg, None, input)?;
    let taken: Vec<&str> = cfg.sandboxes.iter().map(|s| s.id.as_str()).collect();
    let id = unique_id(&clean.name, "sandbox", &taken);
    cfg.sandboxes.push(SandboxConfig {
        id: id.clone(),
        name: clean.name,
        url: clean.url,
        description: clean.description,
        display_mode: input.display_mode.unwrap_or_default(),
        agent_tools: clean.agent_tools.unwrap_or_default(),
        release_tools: clean.release_tools.unwrap_or_default(),
    });
    Ok(id)
}

/// Edit a sandbox in place.
pub fn update_sandbox(
    cfg: &mut IrisConfig,
    sandbox_id: &str,
    input: &SandboxInput,
) -> Result<(), SettingsError> {
    if !cfg.sandboxes.iter().any(|s| s.id == sandbox_id) {
        return Err(gone());
    }
    let clean = clean_input(cfg, Some(sandbox_id), input)?;
    let sandbox = cfg
        .sandboxes
        .iter_mut()
        .find(|s| s.id == sandbox_id)
        .expect("sandbox checked above");
    sandbox.name = clean.name;
    sandbox.url = clean.url;
    sandbox.description = clean.description;
    if let Some(mode) = input.display_mode {
        sandbox.display_mode = mode;
    }
    if let Some(tools) = clean.agent_tools {
        sandbox.agent_tools = tools;
    }
    if let Some(tools) = clean.release_tools {
        sandbox.release_tools = tools;
    }
    Ok(())
}

/// Change only the name of a sandbox.
pub fn rename_sandbox(
    cfg: &mut IrisConfig,
    sandbox_id: &str,
    name: &str,
) -> Result<(), SettingsError> {
    if !cfg.sandboxes.iter().any(|s| s.id == sandbox_id) {
        return Err(gone());
    }
    let mut errors = Vec::new();
    let name = clean_name(cfg, Some(sandbox_id), name, &mut errors);
    if !errors.is_empty() {
        return Err(fields_error(errors));
    }
    cfg.sandboxes
        .iter_mut()
        .find(|s| s.id == sandbox_id)
        .expect("sandbox checked above")
        .name = name;
    Ok(())
}

pub fn remove_sandbox(cfg: &mut IrisConfig, sandbox_id: &str) -> Result<SandboxConfig, SettingsError> {
    let index = cfg
        .sandboxes
        .iter()
        .position(|s| s.id == sandbox_id)
        .ok_or_else(gone)?;
    Ok(cfg.sandboxes.remove(index))
}

// --- May the page be shown in a frame? ------------------------------------------------------

/// Why a sandbox is shown embedded or in its own window.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FrameReason {
    /// Neither header restricts framing.
    NoRestriction,
    /// `frame-ancestors` names Iris, a scheme Iris uses, or `*`.
    FrameAncestorsAllows,
    XFrameOptionsDeny,
    XFrameOptionsSameOrigin,
    FrameAncestorsNone,
    FrameAncestorsSelf,
    /// `frame-ancestors` lists other sites, and Iris is not one of them.
    FrameAncestorsOther,
    /// The HTTPS certificate is not trusted by this computer (self-signed, for example).
    UntrustedCertificate,
    /// A plain `http://` page cannot be framed by an app served over HTTPS.
    MixedContent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameVerdict {
    pub mode: SandboxDisplayMode,
    pub reason: FrameReason,
}

impl FrameVerdict {
    fn embedded(reason: FrameReason) -> Self {
        Self {
            mode: SandboxDisplayMode::Embedded,
            reason,
        }
    }

    fn window(reason: FrameReason) -> Self {
        Self {
            mode: SandboxDisplayMode::Window,
            reason,
        }
    }
}

fn default_port(scheme: &str) -> Option<u16> {
    match scheme {
        "http" | "ws" => Some(80),
        "https" | "wss" => Some(443),
        _ => None,
    }
}

struct Origin {
    scheme: String,
    host: String,
    port: Option<u16>,
}

impl Origin {
    fn of(url: &Url) -> Self {
        Self {
            scheme: url.scheme().to_ascii_lowercase(),
            host: url.host_str().unwrap_or("").to_ascii_lowercase(),
            port: url.port().or_else(|| default_port(url.scheme())),
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        Url::parse(raw.trim()).ok().map(|url| Self::of(&url))
    }

    fn same_as(&self, other: &Origin) -> bool {
        self.scheme == other.scheme && self.host == other.host && self.port == other.port
    }
}

/// Whether a scheme named by a policy covers the scheme of the embedding page. A policy that
/// allows `http` also allows the secure variant.
fn scheme_covers(allowed: &str, actual: &str) -> bool {
    allowed == actual || (allowed == "http" && actual == "https")
}

/// Whether one `frame-ancestors` source expression matches the embedding page.
fn source_matches(source: &str, target: &Origin, embedder: Option<&Origin>) -> bool {
    let source = source.trim();
    if source == "*" {
        return true;
    }
    let lower = source.to_ascii_lowercase();
    if lower == "'none'" {
        return false;
    }
    let Some(embedder) = embedder else {
        // Without knowing where Iris is served from, only `*` can be said to allow it.
        return false;
    };
    if lower == "'self'" {
        return embedder.same_as(target);
    }
    if lower.starts_with('\'') {
        return false;
    }
    // `https:` and the like: a scheme on its own.
    if let Some(scheme) = lower.strip_suffix(':') {
        if !scheme.contains('/') && !scheme.contains('.') {
            return scheme_covers(scheme, &embedder.scheme);
        }
    }
    let (scheme, rest) = match lower.split_once("://") {
        Some((scheme, rest)) => (Some(scheme), rest),
        None => (None, lower.as_str()),
    };
    let scheme_ok = match scheme {
        Some(scheme) => scheme_covers(scheme, &embedder.scheme),
        // No scheme in the source: the scheme of the framed page applies.
        None => scheme_covers(&target.scheme, &embedder.scheme),
    };
    if !scheme_ok {
        return false;
    }
    let authority = rest.split('/').next().unwrap_or("");
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if port == "*" || port.chars().all(|c| c.is_ascii_digit()) => {
            (host, Some(port))
        }
        _ => (authority, None),
    };
    let host_ok = match host.strip_prefix("*.") {
        Some(suffix) => embedder.host.ends_with(&format!(".{suffix}")),
        None => !host.is_empty() && host == embedder.host,
    };
    if !host_ok {
        return false;
    }
    match port {
        Some("*") => true,
        Some(port) => port.parse::<u16>().ok() == embedder.port,
        None => embedder.port == default_port(&embedder.scheme),
    }
}

/// The `frame-ancestors` source lists of every policy in the given header values. A header
/// value may hold several policies separated by commas, and every policy has to allow the
/// embedding page. Within one policy only the first `frame-ancestors` directive counts.
fn frame_ancestors_lists(csp_headers: &[String]) -> Vec<Vec<String>> {
    let mut lists = Vec::new();
    for policy in csp_headers.iter().flat_map(|value| value.split(',')) {
        for directive in policy.split(';') {
            let mut tokens = directive.split_whitespace();
            let Some(name) = tokens.next() else { continue };
            if name.eq_ignore_ascii_case("frame-ancestors") {
                lists.push(tokens.map(ToString::to_string).collect());
                break;
            }
        }
    }
    lists
}

fn is_loopback_host(host: &str) -> bool {
    let host = host.trim_matches(|c| c == '[' || c == ']');
    host == "localhost"
        || host.ends_with(".localhost")
        || host == "::1"
        || host.starts_with("127.")
}

/// Decide from the response headers of `target` whether it may be shown in a frame inside a
/// page served from `embedder_origin` (the address the Iris interface itself is loaded from).
///
/// `Content-Security-Policy: frame-ancestors` replaces `X-Frame-Options` when both are sent,
/// as browsers do. `Content-Security-Policy-Report-Only` restricts nothing and is not passed in.
pub fn frame_verdict(
    x_frame_options: &[String],
    csp_headers: &[String],
    target: &Url,
    embedder_origin: Option<&str>,
) -> FrameVerdict {
    let target_origin = Origin::of(target);
    let embedder = embedder_origin.and_then(Origin::parse);

    if let Some(embedder) = &embedder {
        if embedder.scheme == "https"
            && target_origin.scheme == "http"
            && !is_loopback_host(&target_origin.host)
        {
            return FrameVerdict::window(FrameReason::MixedContent);
        }
    }

    let lists = frame_ancestors_lists(csp_headers);
    if !lists.is_empty() {
        for list in &lists {
            if list
                .iter()
                .any(|source| source_matches(source, &target_origin, embedder.as_ref()))
            {
                continue;
            }
            let only = |keyword: &str| {
                !list.is_empty() && list.iter().all(|s| s.eq_ignore_ascii_case(keyword))
            };
            let reason = if list.is_empty() || only("'none'") {
                FrameReason::FrameAncestorsNone
            } else if only("'self'") {
                FrameReason::FrameAncestorsSelf
            } else {
                FrameReason::FrameAncestorsOther
            };
            return FrameVerdict::window(reason);
        }
        return FrameVerdict::embedded(FrameReason::FrameAncestorsAllows);
    }

    let values: Vec<String> = x_frame_options
        .iter()
        .flat_map(|value| value.split(','))
        .map(|value| value.trim().to_ascii_lowercase())
        .collect();
    if values.iter().any(|v| v == "deny") {
        return FrameVerdict::window(FrameReason::XFrameOptionsDeny);
    }
    if values.iter().any(|v| v == "sameorigin") {
        let same = embedder.as_ref().is_some_and(|e| e.same_as(&target_origin));
        if !same {
            return FrameVerdict::window(FrameReason::XFrameOptionsSameOrigin);
        }
    }
    // Anything else (`ALLOW-FROM`, a misspelt value) is ignored by current browsers.
    FrameVerdict::embedded(FrameReason::NoRestriction)
}

/// The sentence shown to the user for a verdict.
pub fn frame_reason_text(reason: FrameReason) -> &'static str {
    match reason {
        FrameReason::NoRestriction => {
            "It does not restrict where it is shown, so Iris will show it inside the rail."
        }
        FrameReason::FrameAncestorsAllows => {
            "Its Content-Security-Policy (frame-ancestors) allows Iris to show it, so Iris will show it inside the rail."
        }
        FrameReason::XFrameOptionsDeny => {
            "It sends the header X-Frame-Options: DENY, which forbids showing it inside another app, so Iris will open it in its own window."
        }
        FrameReason::XFrameOptionsSameOrigin => {
            "It sends the header X-Frame-Options: SAMEORIGIN, which only lets its own pages show it, so Iris will open it in its own window."
        }
        FrameReason::FrameAncestorsNone => {
            "Its Content-Security-Policy says frame-ancestors 'none', which forbids showing it inside another app, so Iris will open it in its own window."
        }
        FrameReason::FrameAncestorsSelf => {
            "Its Content-Security-Policy says frame-ancestors 'self', which only lets its own pages show it, so Iris will open it in its own window."
        }
        FrameReason::FrameAncestorsOther => {
            "Its Content-Security-Policy (frame-ancestors) lists the sites that may show it and Iris is not one of them, so Iris will open it in its own window."
        }
        FrameReason::UntrustedCertificate => {
            "Its HTTPS certificate is not trusted by this computer (a self-signed certificate, for example). A page like that stays blank inside another app, so Iris will open it in its own window, where you can review the certificate warning."
        }
        FrameReason::MixedContent => {
            "It uses plain http:// while Iris is being used over https://, and browsers refuse to show such a page inside a secure one, so Iris will open it in its own window."
        }
    }
}

// --- Connection test ------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SandboxProbeOutcome {
    /// The address answered. `display_mode` and `reason` are set.
    Reachable,
    /// Something answered, but with a server error (HTTP 5xx).
    ServerError,
    Unreachable,
    InvalidUrl,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SandboxProbeResult {
    pub outcome: SandboxProbeOutcome,
    /// Plain-language result, ready to show.
    pub message: String,
    pub display_mode: Option<SandboxDisplayMode>,
    pub reason: Option<FrameReason>,
    pub http_status: Option<u16>,
    pub latency_ms: Option<u64>,
    /// The normalized address that was tested.
    pub url: Option<String>,
}

impl SandboxProbeResult {
    fn failed(outcome: SandboxProbeOutcome, message: impl Into<String>, url: Option<String>) -> Self {
        Self {
            outcome,
            message: message.into(),
            display_mode: None,
            reason: None,
            http_status: None,
            latency_ms: None,
            url,
        }
    }
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
/// Small fixed-length bodies are drained briefly so HTTP/1.1 keep-alive sockets return to the
/// shared pool instead of closing on drop; larger or streamed responses are left unread.
const MAX_KEEPALIVE_DRAIN_BYTES: u64 = 32 * 1024;
const KEEPALIVE_DRAIN_BUDGET: Duration = Duration::from_millis(25);

fn probe_client(accept_invalid_certs: bool) -> &'static Client {
    static STRICT: OnceLock<Client> = OnceLock::new();
    static INSECURE: OnceLock<Client> = OnceLock::new();
    let slot = if accept_invalid_certs {
        &INSECURE
    } else {
        &STRICT
    };
    slot.get_or_init(|| {
        Client::builder()
            .connect_timeout(Duration::from_secs(4))
            .timeout(PROBE_TIMEOUT)
            .pool_idle_timeout(Duration::from_secs(60))
            .danger_accept_invalid_certs(accept_invalid_certs)
            .user_agent("Iris sandbox connection test")
            .build()
            .expect("reqwest client builds")
    })
}

async fn drain_for_keepalive(mut response: reqwest::Response) {
    if response
        .content_length()
        .is_some_and(|len| len > 0 && len <= MAX_KEEPALIVE_DRAIN_BYTES)
    {
        let _ = tokio::time::timeout(KEEPALIVE_DRAIN_BUDGET, async {
            let mut drained: u64 = 0;
            while let Ok(Some(chunk)) = response.chunk().await {
                drained = drained.saturating_add(chunk.len() as u64);
                if drained > MAX_KEEPALIVE_DRAIN_BYTES {
                    break;
                }
            }
        })
        .await;
    }
}

fn header_values(headers: &HeaderMap, name: reqwest::header::HeaderName) -> Vec<String> {
    headers
        .get_all(name)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .map(ToString::to_string)
        .collect()
}

fn describe_unreachable(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        return "Nothing answered at this address in time. Check that the sandbox is running and that this computer can reach it.".to_string();
    }
    let mut cause: Option<String> = None;
    let mut current = std::error::Error::source(err);
    while let Some(src) = current {
        cause = Some(src.to_string());
        current = src.source();
    }
    match cause {
        Some(cause) => format!(
            "Could not connect: {cause}. Check the address and port, and that the sandbox is running."
        ),
        None => "Could not connect. Check the address and port, and that the sandbox is running."
            .to_string(),
    }
}

/// Test a sandbox address without saving anything: is it reachable, and may it be shown in a
/// frame? Redirects are followed and the headers of the final response decide. The response
/// body is ignored (small fixed-length bodies are briefly drained so HTTP/1.1 keep-alive
/// sockets can be reused).
pub async fn probe_sandbox(raw_url: &str, embedder_origin: Option<&str>) -> SandboxProbeResult {
    probe_sandbox_with_timeout(raw_url, embedder_origin, PROBE_TIMEOUT).await
}

async fn probe_sandbox_with_timeout(
    raw_url: &str,
    embedder_origin: Option<&str>,
    request_timeout: Duration,
) -> SandboxProbeResult {
    let url = match validate_sandbox_url(raw_url) {
        Ok(url) => url,
        Err(message) => {
            return SandboxProbeResult::failed(SandboxProbeOutcome::InvalidUrl, message, None)
        }
    };
    let started = Instant::now();
    let mut untrusted_certificate = false;
    let response = match probe_client(false).get(&url).timeout(request_timeout).send().await {
        Ok(response) => response,
        Err(first) => {
            // An HTTPS address that only answers once certificate checks are off has a
            // certificate this computer does not trust. Nothing is sent but the request line.
            let retry = if url.starts_with("https://") && !first.is_timeout() {
                probe_client(true).get(&url).timeout(request_timeout).send().await.ok()
            } else {
                None
            };
            match retry {
                Some(response) => {
                    untrusted_certificate = true;
                    response
                }
                None => {
                    return SandboxProbeResult::failed(
                        SandboxProbeOutcome::Unreachable,
                        describe_unreachable(&first),
                        Some(url),
                    )
                }
            }
        }
    };
    let latency_ms = started.elapsed().as_millis() as u64;
    let status = response.status();
    if status.is_server_error() {
        drain_for_keepalive(response).await;
        let mut result = SandboxProbeResult::failed(
            SandboxProbeOutcome::ServerError,
            format!(
                "Something answered at this address, but with an error (HTTP {}). The sandbox behind it may be stopped or still starting.",
                status.as_u16()
            ),
            Some(url),
        );
        result.http_status = Some(status.as_u16());
        result.latency_ms = Some(latency_ms);
        return result;
    }

    let verdict = if untrusted_certificate {
        FrameVerdict::window(FrameReason::UntrustedCertificate)
    } else {
        frame_verdict(
            &header_values(response.headers(), X_FRAME_OPTIONS),
            &header_values(response.headers(), CONTENT_SECURITY_POLICY),
            response.url(),
            embedder_origin,
        )
    };
    drain_for_keepalive(response).await;
    let mut message = format!("The sandbox answered. {}", frame_reason_text(verdict.reason));
    match status.as_u16() {
        401 | 403 => message.push_str(
            " It asked for a sign-in, which is normal for a protected sandbox: you sign in inside it.",
        ),
        404 => message.push_str(
            " Note: this exact address answered \"not found\" (HTTP 404). Check the path if the sandbox does not appear.",
        ),
        _ => {}
    }
    SandboxProbeResult {
        outcome: SandboxProbeOutcome::Reachable,
        message,
        display_mode: Some(verdict.mode),
        reason: Some(verdict.reason),
        http_status: Some(status.as_u16()),
        latency_ms: Some(latency_ms),
        url: Some(url),
    }
}

// --- Commands -------------------------------------------------------------------------------

fn commit<T>(
    state: &AppState,
    change: impl FnOnce(&mut IrisConfig) -> Result<T, SettingsError>,
) -> Result<Vec<SandboxConfig>, SettingsError> {
    let (_, cfg) = apply_and_save(&state.config_path, &state.config, change)?;
    state.emit_event(SANDBOXES_CHANGED_EVENT, &cfg.sandboxes);
    Ok(cfg.sandboxes)
}

fn current_sandboxes(state: &AppState) -> Result<Vec<SandboxConfig>, SettingsError> {
    state
        .config
        .read()
        .map(|cfg| cfg.sandboxes.clone())
        .map_err(|_| SettingsError::general("config lock poisoned"))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn sandboxes_list(state: State<'_, AppState>) -> Result<Vec<SandboxConfig>, SettingsError> {
    current_sandboxes(&state)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn sandboxes_create(
    state: State<'_, AppState>,
    input: SandboxInput,
) -> Result<Vec<SandboxConfig>, SettingsError> {
    commit(&state, |cfg| create_sandbox(cfg, &input))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn sandboxes_update(
    state: State<'_, AppState>,
    sandbox_id: String,
    input: SandboxInput,
) -> Result<Vec<SandboxConfig>, SettingsError> {
    commit(&state, |cfg| update_sandbox(cfg, &sandbox_id, &input))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn sandboxes_rename(
    state: State<'_, AppState>,
    sandbox_id: String,
    name: String,
) -> Result<Vec<SandboxConfig>, SettingsError> {
    commit(&state, |cfg| rename_sandbox(cfg, &sandbox_id, &name))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn sandboxes_remove(
    state: State<'_, AppState>,
    sandbox_id: String,
) -> Result<Vec<SandboxConfig>, SettingsError> {
    commit(&state, |cfg| remove_sandbox(cfg, &sandbox_id))
}

/// `embedder_origin` is the address the Iris interface is loaded from (the webview's own
/// origin). It is only compared against the sandbox's `frame-ancestors` list.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn sandboxes_test_connection(
    url: String,
    embedder_origin: Option<String>,
) -> Result<SandboxProbeResult, SettingsError> {
    Ok(probe_sandbox(&url, embedder_origin.as_deref()).await)
}

/// The saved, re-checked address of a configured sandbox.
fn configured_url(state: &AppState, sandbox_id: &str) -> Result<(SandboxConfig, Url), SettingsError> {
    let sandbox = current_sandboxes(state)?
        .into_iter()
        .find(|s| s.id == sandbox_id)
        .ok_or_else(gone)?;
    let url = validate_sandbox_url(&sandbox.url)
        .ok()
        .and_then(|url| Url::parse(&url).ok())
        .ok_or_else(|| {
            SettingsError::general("This sandbox has no valid http:// or https:// address.")
        })?;
    Ok((sandbox, url))
}

/// Open a configured sandbox in the system browser. The address comes from the config, never
/// from the webview, and is passed to the system URL handler as one argument.
#[cfg_attr(feature = "desktop", tauri::command)]
pub fn sandboxes_open_external(
    state: State<'_, AppState>,
    sandbox_id: String,
) -> Result<(), SettingsError> {
    let (_, url) = configured_url(&state, &sandbox_id)?;
    crate::provider_auth::open_in_system_browser(url.as_str()).map_err(SettingsError::general)
}

/// Window label of a sandbox's own window. Ids are lower-case slugs, which are valid labels.
#[cfg(feature = "desktop")]
fn sandbox_window_label(sandbox_id: &str) -> String {
    format!("sandbox-{sandbox_id}")
}

/// Open a configured sandbox in a window of its own, or bring that window forward when it is
/// already open. The address comes from the config, never from the webview. The window gets
/// no access to Iris commands: the app's capability is granted to the main window only.
#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn sandboxes_open_window(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    sandbox_id: String,
) -> Result<(), SettingsError> {
    use tauri::Manager;

    let (sandbox, url) = configured_url(&state, &sandbox_id)?;

    let label = sandbox_window_label(&sandbox.id);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::External(url))
        .title(format!("{} — Iris sandbox", sandbox.name))
        .inner_size(1280.0, 800.0)
        .min_inner_size(480.0, 360.0)
        .build()
        .map(|_| ())
        .map_err(|e| SettingsError::general(format!("The sandbox window could not be opened: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const IRIS: Option<&str> = Some("http://tauri.localhost");

    fn input(name: &str, url: &str) -> SandboxInput {
        SandboxInput {
            name: name.to_string(),
            url: url.to_string(),
            description: None,
            display_mode: None,
            agent_tools: None,
            release_tools: None,
        }
    }

    fn verdict(xfo: &[&str], csp: &[&str], target: &str, embedder: Option<&str>) -> FrameVerdict {
        let owned = |values: &[&str]| values.iter().map(|v| v.to_string()).collect::<Vec<_>>();
        frame_verdict(
            &owned(xfo),
            &owned(csp),
            &Url::parse(target).expect("target url"),
            embedder,
        )
    }

    const TARGET: &str = "https://sandbox.example.com/";

    #[test]
    fn only_http_and_https_addresses_are_accepted() {
        assert_eq!(
            validate_sandbox_url("  https://sandbox.example.com ").as_deref(),
            Ok("https://sandbox.example.com/")
        );
        assert_eq!(
            validate_sandbox_url("http://localhost:6901").as_deref(),
            Ok("http://localhost:6901/")
        );
        assert_eq!(
            validate_sandbox_url("https://sandbox.example.com/vnc.html?autoconnect=true&resize=remote")
                .as_deref(),
            Ok("https://sandbox.example.com/vnc.html?autoconnect=true&resize=remote")
        );
        for bad in [
            "",
            "   ",
            "sandbox.example.com",
            "javascript:alert(1)",
            "file:///workspace/demo-app/index.html",
            "data:text/html,<p>hello</p>",
            "ftp://sandbox.example.com/",
            "tauri://localhost/",
            "about:blank",
            "https://",
            "https://sandbox.example.com/a b",
            "https://user:secret@sandbox.example.com/",
            "https://user@sandbox.example.com/",
            "https://sandbox.example.com/vnc.html?password=secret",
            "https://sandbox.example.com/vnc.html?autoconnect=1&Password=secret",
        ] {
            assert!(validate_sandbox_url(bad).is_err(), "{bad:?} must be refused");
        }
        let long = format!("https://sandbox.example.com/{}", "a".repeat(MAX_URL_CHARS));
        assert!(validate_sandbox_url(&long).is_err());
    }

    #[test]
    fn creating_editing_renaming_and_removing_a_sandbox() {
        let mut cfg = IrisConfig::default();
        let id = create_sandbox(
            &mut cfg,
            &SandboxInput {
                name: " Workstation Sandbox ".to_string(),
                url: "https://sandbox.example.com".to_string(),
                description: Some("  Persistent browser with saved logins ".to_string()),
                display_mode: Some(SandboxDisplayMode::Window),
                agent_tools: Some(vec![
                    " remote_browser ".to_string(),
                    String::new(),
                    "Remote_Browser".to_string(),
                    "remote_computer".to_string(),
                ]),
                release_tools: Some(vec![" remote_release ".to_string(), "REMOTE_RELEASE".to_string()]),
            },
        )
        .expect("create");
        // Trimmed, without blanks or repeats.
        assert_eq!(cfg.sandboxes[0].release_tools, vec!["remote_release"]);
        assert_eq!(cfg.sandboxes[0].agent_tools, vec!["remote_browser", "remote_computer"]);
        assert_eq!(id, "workstation-sandbox");
        assert_eq!(cfg.sandboxes[0].name, "Workstation Sandbox");
        assert_eq!(cfg.sandboxes[0].url, "https://sandbox.example.com/");
        assert_eq!(
            cfg.sandboxes[0].description.as_deref(),
            Some("Persistent browser with saved logins")
        );
        assert_eq!(cfg.sandboxes[0].display_mode, SandboxDisplayMode::Window);

        // A second sandbox defaults to embedded and gets its own id.
        let second = create_sandbox(&mut cfg, &input("Local Docker Browser", "http://localhost:6901"))
            .expect("create second");
        assert_eq!(second, "local-docker-browser");
        assert_eq!(cfg.sandboxes[1].display_mode, SandboxDisplayMode::Embedded);
        assert_eq!(cfg.sandboxes[1].description, None);
        assert!(cfg.sandboxes[1].agent_tools.is_empty());
        assert!(cfg.sandboxes[1].release_tools.is_empty());

        // Editing keeps the id, and keeps the display mode when none is sent.
        update_sandbox(&mut cfg, &id, &input("Workstation", "https://sandbox.example.com/desk/"))
            .expect("update");
        assert_eq!(cfg.sandboxes[0].id, "workstation-sandbox");
        assert_eq!(cfg.sandboxes[0].name, "Workstation");
        assert_eq!(cfg.sandboxes[0].url, "https://sandbox.example.com/desk/");
        assert_eq!(cfg.sandboxes[0].description, None);
        assert_eq!(cfg.sandboxes[0].display_mode, SandboxDisplayMode::Window);
        // The agent tools are kept when none are sent, and replaced (or emptied) when they are.
        assert_eq!(cfg.sandboxes[0].agent_tools, vec!["remote_browser", "remote_computer"]);
        let cleared = SandboxInput {
            agent_tools: Some(Vec::new()),
            ..input("Workstation", "https://sandbox.example.com/desk/")
        };
        update_sandbox(&mut cfg, &id, &cleared).expect("clear the agent tools");
        assert!(cfg.sandboxes[0].agent_tools.is_empty());
        // The release tools follow the same rule, each list on its own.
        assert_eq!(cfg.sandboxes[0].release_tools, vec!["remote_release"]);
        let cleared = SandboxInput {
            release_tools: Some(Vec::new()),
            ..input("Workstation", "https://sandbox.example.com/desk/")
        };
        update_sandbox(&mut cfg, &id, &cleared).expect("clear the release tools");
        assert!(cfg.sandboxes[0].release_tools.is_empty());

        rename_sandbox(&mut cfg, &id, "  Main desk ").expect("rename");
        assert_eq!(cfg.sandboxes[0].name, "Main desk");
        assert_eq!(cfg.sandboxes[0].url, "https://sandbox.example.com/desk/");

        let removed = remove_sandbox(&mut cfg, &id).expect("remove");
        assert_eq!(removed.name, "Main desk");
        assert_eq!(cfg.sandboxes.len(), 1);
        assert_eq!(cfg.sandboxes[0].id, "local-docker-browser");
    }

    #[test]
    fn invalid_sandbox_input_is_refused_with_a_message_per_field() {
        let mut cfg = IrisConfig::default();
        create_sandbox(&mut cfg, &input("Workstation Sandbox", TARGET)).expect("create");

        let err = create_sandbox(&mut cfg, &input("  ", "file:///workspace/demo-app")).unwrap_err();
        let fields: Vec<&str> = err.fields.iter().map(|f| f.field.as_str()).collect();
        assert_eq!(fields, vec!["name", "url"]);

        let duplicate = create_sandbox(&mut cfg, &input("workstation sandbox", TARGET)).unwrap_err();
        assert_eq!(duplicate.fields[0].field, "name");

        let long = SandboxInput {
            description: Some("d".repeat(MAX_DESCRIPTION_CHARS + 1)),
            ..input("Second", TARGET)
        };
        assert_eq!(create_sandbox(&mut cfg, &long).unwrap_err().fields[0].field, "description");

        let too_many = SandboxInput {
            agent_tools: Some((0..=MAX_AGENT_TOOLS).map(|n| format!("tool_{n}")).collect()),
            ..input("Second", TARGET)
        };
        assert_eq!(create_sandbox(&mut cfg, &too_many).unwrap_err().fields[0].field, "agentTools");
        let too_long = SandboxInput {
            agent_tools: Some(vec!["t".repeat(MAX_AGENT_TOOL_CHARS + 1)]),
            ..input("Second", TARGET)
        };
        assert_eq!(create_sandbox(&mut cfg, &too_long).unwrap_err().fields[0].field, "agentTools");
        for release_tools in [
            (0..=MAX_AGENT_TOOLS).map(|n| format!("tool_{n}")).collect(),
            vec!["t".repeat(MAX_AGENT_TOOL_CHARS + 1)],
        ] {
            let bad = SandboxInput {
                release_tools: Some(release_tools),
                ..input("Second", TARGET)
            };
            assert_eq!(create_sandbox(&mut cfg, &bad).unwrap_err().fields[0].field, "releaseTools");
        }

        // Its own name is not a duplicate when editing; a script address is refused in Rust
        // whatever the form let through.
        update_sandbox(&mut cfg, "workstation-sandbox", &input("Workstation Sandbox", TARGET))
            .expect("same name on the same sandbox");
        let scripted = update_sandbox(
            &mut cfg,
            "workstation-sandbox",
            &input("Workstation Sandbox", "javascript:alert(1)"),
        )
        .unwrap_err();
        assert_eq!(scripted.fields[0].field, "url");
        assert_eq!(cfg.sandboxes[0].url, TARGET);

        assert!(update_sandbox(&mut cfg, "missing", &input("Other", TARGET)).is_err());
        assert!(rename_sandbox(&mut cfg, "missing", "Other").is_err());
        assert!(rename_sandbox(&mut cfg, "workstation-sandbox", " ").is_err());
        assert!(remove_sandbox(&mut cfg, "missing").is_err());
        assert_eq!(cfg.sandboxes.len(), 1);
    }

    #[test]
    fn no_more_than_the_maximum_number_of_sandboxes_is_kept() {
        let mut cfg = IrisConfig::default();
        for n in 0..MAX_SANDBOXES {
            create_sandbox(&mut cfg, &input(&format!("Sandbox {n}"), TARGET)).expect("create");
        }
        assert!(create_sandbox(&mut cfg, &input("One more", TARGET)).is_err());
    }

    #[test]
    fn a_page_without_framing_headers_is_embedded() {
        let v = verdict(&[], &[], TARGET, IRIS);
        assert_eq!(v.mode, SandboxDisplayMode::Embedded);
        assert_eq!(v.reason, FrameReason::NoRestriction);
        // Other directives do not restrict framing.
        let v = verdict(&[], &["default-src 'self'; img-src *"], TARGET, IRIS);
        assert_eq!(v.reason, FrameReason::NoRestriction);
    }

    #[test]
    fn x_frame_options_sends_the_sandbox_to_its_own_window() {
        let deny = verdict(&["DENY"], &[], TARGET, IRIS);
        assert_eq!(deny.mode, SandboxDisplayMode::Window);
        assert_eq!(deny.reason, FrameReason::XFrameOptionsDeny);

        let same = verdict(&["  sameorigin "], &[], TARGET, IRIS);
        assert_eq!(same.mode, SandboxDisplayMode::Window);
        assert_eq!(same.reason, FrameReason::XFrameOptionsSameOrigin);

        // Several values: the strictest wins.
        assert_eq!(
            verdict(&["SAMEORIGIN, DENY"], &[], TARGET, IRIS).reason,
            FrameReason::XFrameOptionsDeny
        );
        assert_eq!(
            verdict(&["SAMEORIGIN", "DENY"], &[], TARGET, IRIS).reason,
            FrameReason::XFrameOptionsDeny
        );
        // SAMEORIGIN allows a page of the same origin (Iris used in a browser on that origin).
        assert_eq!(
            verdict(&["SAMEORIGIN"], &[], TARGET, Some("https://sandbox.example.com")).mode,
            SandboxDisplayMode::Embedded
        );
        // Values browsers ignore do not block.
        assert_eq!(
            verdict(&["ALLOW-FROM https://portal.example.com"], &[], TARGET, IRIS).mode,
            SandboxDisplayMode::Embedded
        );
        assert_eq!(verdict(&["nonsense"], &[], TARGET, IRIS).mode, SandboxDisplayMode::Embedded);
    }

    #[test]
    fn frame_ancestors_none_self_and_other_sites_send_the_sandbox_to_its_own_window() {
        let none = verdict(&[], &["default-src 'self'; frame-ancestors 'none'"], TARGET, IRIS);
        assert_eq!(none.mode, SandboxDisplayMode::Window);
        assert_eq!(none.reason, FrameReason::FrameAncestorsNone);
        assert_eq!(
            verdict(&[], &["frame-ancestors"], TARGET, IRIS).reason,
            FrameReason::FrameAncestorsNone
        );

        let own = verdict(&[], &["FRAME-ANCESTORS 'self'"], TARGET, IRIS);
        assert_eq!(own.mode, SandboxDisplayMode::Window);
        assert_eq!(own.reason, FrameReason::FrameAncestorsSelf);

        let other = verdict(&[], &["frame-ancestors https://portal.example.com 'self'"], TARGET, IRIS);
        assert_eq!(other.mode, SandboxDisplayMode::Window);
        assert_eq!(other.reason, FrameReason::FrameAncestorsOther);
    }

    #[test]
    fn frame_ancestors_that_names_iris_is_embedded() {
        let allows = |csp: &str, embedder: Option<&str>| verdict(&[], &[csp], TARGET, embedder);
        for (csp, embedder) in [
            ("frame-ancestors *", IRIS),
            ("frame-ancestors *", None),
            ("frame-ancestors http://tauri.localhost", IRIS),
            ("frame-ancestors 'self' http://tauri.localhost", IRIS),
            ("frame-ancestors http:", IRIS),
            ("frame-ancestors http://*.localhost", IRIS),
            ("frame-ancestors http://localhost:1420", Some("http://localhost:1420")),
            ("frame-ancestors http://localhost:*", Some("http://localhost:1420")),
            ("frame-ancestors https://iris.example.com", Some("https://iris.example.com")),
            ("frame-ancestors iris.example.com", Some("https://iris.example.com")),
            ("frame-ancestors https://*.example.com", Some("https://iris.example.com")),
            ("frame-ancestors 'self'", Some("https://sandbox.example.com")),
        ] {
            let v = allows(csp, embedder);
            assert_eq!(v.mode, SandboxDisplayMode::Embedded, "{csp} with {embedder:?}");
            assert_eq!(v.reason, FrameReason::FrameAncestorsAllows);
        }
        for (csp, embedder) in [
            // Wrong port, wrong scheme, wrong host.
            ("frame-ancestors http://localhost:3000", Some("http://localhost:1420")),
            ("frame-ancestors http://localhost", Some("http://localhost:1420")),
            ("frame-ancestors https:", IRIS),
            ("frame-ancestors https://tauri.localhost", IRIS),
            ("frame-ancestors https://*.example.com", Some("https://example.com")),
            // Without knowing where Iris is served from, a list of sites cannot be matched.
            ("frame-ancestors http://tauri.localhost", None),
        ] {
            assert_eq!(
                allows(csp, embedder).mode,
                SandboxDisplayMode::Window,
                "{csp} with {embedder:?}"
            );
        }
    }

    #[test]
    fn frame_ancestors_replaces_x_frame_options_and_every_policy_must_allow() {
        // The policy allows Iris, so the older header is ignored, as browsers do.
        let v = verdict(&["DENY"], &["frame-ancestors *"], TARGET, IRIS);
        assert_eq!(v.mode, SandboxDisplayMode::Embedded);
        // Two policies, in two headers or in one: both have to allow.
        let v = verdict(&[], &["frame-ancestors *", "frame-ancestors 'none'"], TARGET, IRIS);
        assert_eq!(v.reason, FrameReason::FrameAncestorsNone);
        let v = verdict(&[], &["frame-ancestors *, frame-ancestors 'self'"], TARGET, IRIS);
        assert_eq!(v.reason, FrameReason::FrameAncestorsSelf);
        // Only the first directive of a policy counts.
        let v = verdict(&[], &["frame-ancestors 'none'; frame-ancestors *"], TARGET, IRIS);
        assert_eq!(v.reason, FrameReason::FrameAncestorsNone);
    }

    #[test]
    fn a_plain_http_sandbox_cannot_be_framed_by_iris_served_over_https() {
        let v = verdict(&[], &[], "http://sandbox.example.com/", Some("https://iris.example.com"));
        assert_eq!(v.mode, SandboxDisplayMode::Window);
        assert_eq!(v.reason, FrameReason::MixedContent);
        // This computer is exempt, and the desktop app is not served over https.
        assert_eq!(
            verdict(&[], &[], "http://localhost:6901/", Some("https://iris.example.com")).mode,
            SandboxDisplayMode::Embedded
        );
        assert_eq!(
            verdict(&[], &[], "http://sandbox.example.com/", IRIS).mode,
            SandboxDisplayMode::Embedded
        );
    }

    #[test]
    fn every_reason_has_a_sentence_that_says_where_the_sandbox_opens() {
        for reason in [
            FrameReason::NoRestriction,
            FrameReason::FrameAncestorsAllows,
            FrameReason::XFrameOptionsDeny,
            FrameReason::XFrameOptionsSameOrigin,
            FrameReason::FrameAncestorsNone,
            FrameReason::FrameAncestorsSelf,
            FrameReason::FrameAncestorsOther,
            FrameReason::UntrustedCertificate,
            FrameReason::MixedContent,
        ] {
            let text = frame_reason_text(reason);
            assert!(
                text.contains("inside the rail") || text.contains("its own window"),
                "{reason:?}"
            );
        }
    }

    /// A one-response-per-connection server that answers every request with `status` and the
    /// given extra header lines.
    async fn spawn_page(status: &'static str, headers: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let _ = socket.read(&mut buf).await;
                    let body = "<html>sandbox</html>";
                    let response = format!(
                        "HTTP/1.1 {status}\r\ncontent-type: text/html\r\n{headers}content-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        format!("http://{addr}/")
    }

    #[tokio::test]
    async fn the_probe_reads_the_headers_of_a_live_page() {
        let open = spawn_page("200 OK", "").await;
        let result = probe_sandbox(&open, IRIS).await;
        assert_eq!(result.outcome, SandboxProbeOutcome::Reachable);
        assert_eq!(result.display_mode, Some(SandboxDisplayMode::Embedded));
        assert_eq!(result.reason, Some(FrameReason::NoRestriction));
        assert_eq!(result.http_status, Some(200));
        assert!(result.latency_ms.is_some());
        assert_eq!(result.url.as_deref(), Some(open.as_str()));
        assert!(result.message.contains("inside the rail"));

        let denied = spawn_page("200 OK", "X-Frame-Options: DENY\r\n").await;
        let result = probe_sandbox(&denied, IRIS).await;
        assert_eq!(result.outcome, SandboxProbeOutcome::Reachable);
        assert_eq!(result.display_mode, Some(SandboxDisplayMode::Window));
        assert_eq!(result.reason, Some(FrameReason::XFrameOptionsDeny));
        assert!(result.message.contains("X-Frame-Options: DENY"));

        let policy = spawn_page(
            "200 OK",
            "Content-Security-Policy: default-src 'self'; frame-ancestors 'self'\r\n",
        )
        .await;
        let result = probe_sandbox(&policy, IRIS).await;
        assert_eq!(result.display_mode, Some(SandboxDisplayMode::Window));
        assert_eq!(result.reason, Some(FrameReason::FrameAncestorsSelf));

        // A report-only policy restricts nothing.
        let report_only = spawn_page(
            "200 OK",
            "Content-Security-Policy-Report-Only: frame-ancestors 'none'\r\n",
        )
        .await;
        let result = probe_sandbox(&report_only, IRIS).await;
        assert_eq!(result.display_mode, Some(SandboxDisplayMode::Embedded));
    }

    #[tokio::test]
    async fn the_probe_reports_sign_in_server_errors_unreachable_and_invalid_addresses() {
        let protected = spawn_page("401 Unauthorized", "WWW-Authenticate: Basic\r\n").await;
        let result = probe_sandbox(&protected, IRIS).await;
        assert_eq!(result.outcome, SandboxProbeOutcome::Reachable);
        assert_eq!(result.http_status, Some(401));
        assert!(result.message.contains("sign-in"));

        let broken = spawn_page("502 Bad Gateway", "").await;
        let result = probe_sandbox(&broken, IRIS).await;
        assert_eq!(result.outcome, SandboxProbeOutcome::ServerError);
        assert_eq!(result.display_mode, None);
        assert_eq!(result.http_status, Some(502));

        // Bind and drop a listener to get a port with nothing listening on it.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        drop(listener);
        let result = probe_sandbox(&format!("http://{addr}/"), IRIS).await;
        assert_eq!(result.outcome, SandboxProbeOutcome::Unreachable);
        assert_eq!(result.display_mode, None);
        assert!(result.latency_ms.is_none());

        let result = probe_sandbox("file:///workspace/demo-app/index.html", IRIS).await;
        assert_eq!(result.outcome, SandboxProbeOutcome::InvalidUrl);
        assert_eq!(result.url, None);
    }

    #[tokio::test]
    async fn shared_probe_client_reuses_keepalive_connection_and_follows_redirects() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        assert!(!std::ptr::eq(probe_client(false), probe_client(true)));

        // Keep-alive server counting accepted TCP connections.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let accepts = Arc::new(AtomicUsize::new(0));
        let accepts_srv = Arc::clone(&accepts);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                accepts_srv.fetch_add(1, Ordering::Relaxed);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    loop {
                        let mut filled = 0;
                        let ok = loop {
                            match socket.read(&mut buf[filled..]).await {
                                Ok(0) | Err(_) => break false,
                                Ok(n) => {
                                    filled += n;
                                    if buf[..filled].windows(4).any(|w| w == b"\r\n\r\n") || filled == buf.len() {
                                        break true;
                                    }
                                }
                            }
                        };
                        if !ok {
                            break;
                        }
                        let body = "<html>sandbox</html>";
                        let response = format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: {}\r\nconnection: keep-alive\r\n\r\n{body}",
                            body.len()
                        );
                        if socket.write_all(response.as_bytes()).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        let url = format!("http://{addr}/");
        for _ in 0..6 {
            let result = probe_sandbox(&url, IRIS).await;
            assert_eq!(result.outcome, SandboxProbeOutcome::Reachable);
            assert_eq!(result.display_mode, Some(SandboxDisplayMode::Embedded));
        }
        assert_eq!(accepts.load(Ordering::Relaxed), 1, "expected keep-alive TCP connection reuse");
        server.abort();

        // Redirect parity: sandbox probe must continue following redirects and inspect final headers.
        let dest = spawn_page("200 OK", "X-Frame-Options: DENY\r\n").await;
        let redirect_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let redirect_addr = redirect_listener.local_addr().expect("addr");
        let dest_loc = dest.clone();
        let redirect_srv = tokio::spawn(async move {
            if let Ok((mut socket, _)) = redirect_listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nlocation: {dest_loc}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            }
        });
        let redirected = probe_sandbox(&format!("http://{redirect_addr}/"), IRIS).await;
        assert_eq!(redirected.outcome, SandboxProbeOutcome::Reachable);
        assert_eq!(redirected.display_mode, Some(SandboxDisplayMode::Window));
        assert_eq!(redirected.reason, Some(FrameReason::XFrameOptionsDeny));
        redirect_srv.abort();
    }

    #[tokio::test]
    async fn shared_probe_client_recovers_after_server_close_and_enforces_per_request_timeout() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        // Server advertises keep-alive on the first response, then drops the socket immediately.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let accepts = Arc::new(AtomicUsize::new(0));
        let accepts_srv = Arc::clone(&accepts);
        let drop_srv = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                accepts_srv.fetch_add(1, Ordering::Relaxed);
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let body = "<html>ok</html>";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: {}\r\nconnection: keep-alive\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(resp.as_bytes()).await;
                drop(socket);
            }
        });

        let url = format!("http://{addr}/");
        assert_eq!(probe_sandbox(&url, IRIS).await.outcome, SandboxProbeOutcome::Reachable);
        // Give the FIN a moment to arrive before probing again so the pooled socket is closed.
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(probe_sandbox(&url, IRIS).await.outcome, SandboxProbeOutcome::Reachable);
        assert_eq!(accepts.load(Ordering::Relaxed), 2);
        drop_srv.abort();

        // Hung server hits per-request timeout without poisoning sibling probes on the shared pool.
        let hung_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let hung_addr = hung_listener.local_addr().expect("addr");
        let hung_srv = tokio::spawn(async move {
            if let Ok((_socket, _)) = hung_listener.accept().await {
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });
        let started = Instant::now();
        let timed_out = probe_sandbox_with_timeout(
            &format!("http://{hung_addr}/"),
            IRIS,
            Duration::from_millis(120),
        )
        .await;
        assert_eq!(timed_out.outcome, SandboxProbeOutcome::Unreachable);
        assert!(timed_out.message.contains("in time"), "{}", timed_out.message);
        assert!(started.elapsed() < Duration::from_secs(2));
        hung_srv.abort();

        let healthy = spawn_page("200 OK", "").await;
        assert_eq!(probe_sandbox(&healthy, IRIS).await.outcome, SandboxProbeOutcome::Reachable);
    }
}
