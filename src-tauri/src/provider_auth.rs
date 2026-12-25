//! Provider sign-in status and sign-in actions for the "Models & providers" settings section.
//!
//! Everything here talks to the optional `iris-gateway-bridge` routes under
//! `/api/iris/providers`. A gateway without the plugin answers 404, which is reported as
//! `bridge_available: false` rather than as an error, so the section falls back to what the
//! stock `/api/model/options` endpoint says.
//!
//! Secrets: the gateway bearer token is attached in `GatewayClient` and never returned. A
//! provider API key passes through this module once, from the command argument to the request
//! body; it is not logged, stored, or included in any error text.

use crate::config::IrisConfig;
use crate::gateway::{GatewayClient, GatewayError, ModelOptionsResponse};
use crate::AppState;
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use crate::IrisState as State;

const ROUTE_PREFIX: &str = "/api/iris/providers";
const MAX_API_KEY_LEN: usize = 4096;
const MAX_URL_LEN: usize = 2048;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthRow {
    pub id: String,
    pub name: String,
    pub auth_type: Option<String>,
    /// `device_code`, `pkce`, `api_key`, or `external` (sign-in only from a terminal on the host).
    pub flow: String,
    /// True for a sign-in account card that may have no entry in the model catalog.
    pub account_card: bool,
    /// Name of the environment variable that holds the API key (a name, never a value).
    pub key_env: Option<String>,
    pub cli_command: Option<String>,
    pub docs_url: Option<String>,
    pub can_device_login: bool,
    pub can_set_api_key: bool,
    pub logged_in: Option<bool>,
    /// Where the credential comes from (account label, variable name, store path). No secrets.
    pub source_label: Option<String>,
    /// ISO-8601 text or an epoch number, as the gateway reports it.
    pub expires_at: Option<Value>,
    pub has_refresh_token: Option<bool>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAuthSnapshot {
    /// False when the gateway does not serve the bridge routes (plugin absent or outdated).
    pub bridge_available: bool,
    pub device_login: bool,
    pub api_key_write: bool,
    pub providers: Vec<ProviderAuthRow>,
}

impl ProviderAuthSnapshot {
    pub fn bridge_absent() -> Self {
        Self {
            bridge_available: false,
            device_login: false,
            api_key_write: false,
            providers: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLoginStart {
    pub session_id: String,
    pub user_code: String,
    pub verification_url: String,
    pub expires_in: u64,
    pub poll_interval: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLoginStatus {
    /// `pending`, `approved`, `denied`, `expired`, `cancelled`, or `error`.
    pub status: String,
    pub error_message: Option<String>,
    pub account_email: Option<String>,
}

fn text(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(500).collect())
}

fn flag(val: Option<&Value>) -> bool {
    val.and_then(Value::as_bool).unwrap_or(false)
}

/// Rebuild one provider row from an allow-list of fields; anything else the gateway sent is dropped.
fn parse_row(raw: &Value) -> Option<ProviderAuthRow> {
    let id = text(raw.get("id"))?.to_lowercase();
    let status = raw.get("status").unwrap_or(&Value::Null);
    let flow = match text(raw.get("flow")).as_deref() {
        Some("device_code") => "device_code",
        Some("pkce") => "pkce",
        Some("api_key") => "api_key",
        _ => "external",
    }
    .to_string();
    Some(ProviderAuthRow {
        name: text(raw.get("name")).unwrap_or_else(|| id.clone()),
        auth_type: text(raw.get("auth_type")),
        account_card: flag(raw.get("account_card")),
        key_env: text(raw.get("key_env")),
        cli_command: text(raw.get("cli_command")),
        docs_url: text(raw.get("docs_url")).filter(|u| u.starts_with("https://")),
        can_device_login: flag(raw.get("can_device_login")) && flow == "device_code",
        can_set_api_key: flag(raw.get("can_set_api_key")),
        logged_in: status.get("logged_in").and_then(Value::as_bool),
        source_label: text(status.get("source_label")),
        expires_at: status
            .get("expires_at")
            .filter(|v| v.is_string() || v.is_number())
            .cloned(),
        has_refresh_token: status.get("has_refresh_token").and_then(Value::as_bool),
        error: text(status.get("error")),
        flow,
        id,
    })
}

/// Parse Hermes's native `GET /api/providers/oauth` answer into `ProviderAuthSnapshot`.
pub fn parse_snapshot_from_oauth(raw: &Value) -> ProviderAuthSnapshot {
    let providers = raw
        .get("providers")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    let mut obj = row.as_object()?.clone();
                    let flow = obj
                        .get("flow")
                        .and_then(Value::as_str)
                        .unwrap_or("external");
                    if flow == "device_code" && !obj.contains_key("can_device_login") {
                        obj.insert("can_device_login".into(), json!(true));
                    }
                    parse_row(&Value::Object(obj))
                })
                .collect()
        })
        .unwrap_or_default();
    ProviderAuthSnapshot {
        bridge_available: true,
        device_login: true,
        api_key_write: true,
        providers,
    }
}

pub fn parse_snapshot(raw: &Value) -> ProviderAuthSnapshot {
    let bridge = raw.get("bridge").unwrap_or(&Value::Null);
    ProviderAuthSnapshot {
        bridge_available: true,
        device_login: flag(bridge.get("device_login")),
        api_key_write: flag(bridge.get("api_key_write")),
        providers: raw
            .get("providers")
            .and_then(Value::as_array)
            .map(|rows| rows.iter().filter_map(parse_row).collect())
            .unwrap_or_default(),
    }
}

/// True when the error means "this gateway has no bridge routes", not "the gateway is unwell".
pub fn is_bridge_absent(err: &GatewayError) -> bool {
    matches!(err, GatewayError::Api { status, .. } if matches!(status, 404 | 405 | 501))
}

/// Provider and session ids become URL path segments, so only a conservative charset is accepted.
pub fn validate_path_id(kind: &str, value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    let ok = !trimmed.is_empty()
        && trimmed.len() <= 128
        && trimmed != "."
        && trimmed != ".."
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if ok {
        Ok(trimmed.to_string())
    } else {
        Err(format!("Invalid {kind}."))
    }
}

/// An https URL that is safe to hand to the operating system's URL handler.
pub fn validate_external_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    let ok = trimmed.len() <= MAX_URL_LEN
        && trimmed.starts_with("https://")
        && trimmed.len() > "https://".len()
        && !trimmed
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '<' | '>' | '`' | '\\' | '^' | '|'));
    if ok {
        Ok(trimmed.to_string())
    } else {
        Err("Only https links can be opened.".to_string())
    }
}

/// Trimmed key, or an error that never echoes the value.
pub fn validate_api_key(value: &str) -> Result<String, String> {
    let key = value.trim();
    if key.is_empty() {
        return Err("API key cannot be empty.".to_string());
    }
    if key.len() > MAX_API_KEY_LEN {
        return Err("API key is too long.".to_string());
    }
    if key.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("API key cannot contain spaces or line breaks.".to_string());
    }
    Ok(key.to_string())
}

pub fn parse_login_start(raw: &Value) -> Result<DeviceLoginStart, String> {
    let session_id = text(raw.get("session_id"))
        .ok_or_else(|| "The gateway did not return a sign-in session.".to_string())?;
    let session_id = validate_path_id("sign-in session", &session_id)?;
    let user_code = text(raw.get("user_code"))
        .ok_or_else(|| "The gateway did not return a sign-in code.".to_string())?;
    let verification_url = validate_external_url(
        &text(raw.get("verification_url"))
            .ok_or_else(|| "The gateway did not return a verification link.".to_string())?,
    )
    .map_err(|_| "The gateway returned a verification link that is not https.".to_string())?;
    Ok(DeviceLoginStart {
        session_id,
        user_code,
        verification_url,
        expires_in: raw.get("expires_in").and_then(Value::as_u64).unwrap_or(900),
        poll_interval: raw
            .get("poll_interval")
            .and_then(Value::as_u64)
            .unwrap_or(5)
            .clamp(2, 30),
    })
}

pub fn parse_login_status(raw: &Value) -> DeviceLoginStatus {
    let status = match text(raw.get("status")).as_deref() {
        Some("pending") => "pending",
        Some("approved") => "approved",
        Some("denied") => "denied",
        Some("expired") => "expired",
        Some("cancelled") => "cancelled",
        _ => "error",
    };
    DeviceLoginStatus {
        status: status.to_string(),
        error_message: text(raw.get("error_message")),
        account_email: text(raw.get("account_email")),
    }
}

pub async fn fetch_provider_auth(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<ProviderAuthSnapshot, GatewayError> {
    match gateway
        .agent_json(cfg, agent_id, Method::GET, &format!("{ROUTE_PREFIX}/auth"), None)
        .await
    {
        Ok(raw) => Ok(parse_snapshot(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(ProviderAuthSnapshot::bridge_absent()),
        Err(err) => Err(err),
    }
}

fn bridge_action_error(err: GatewayError) -> String {
    if matches!(&err, GatewayError::Api { status: 404 | 405, .. }) {
        "This gateway does not offer that action. Install or update the iris-gateway-bridge plugin on the host, or use the sign-in command shown.".to_string()
    } else {
        err.to_string()
    }
}

pub async fn start_login(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    provider_id: &str,
) -> Result<DeviceLoginStart, String> {
    let provider = validate_path_id("provider", provider_id)?;
    let raw = gateway
        .agent_json(
            cfg,
            agent_id,
            Method::POST,
            &format!("{ROUTE_PREFIX}/{provider}/login"),
            Some(&json!({})),
        )
        .await
        .map_err(bridge_action_error)?;
    parse_login_start(&raw)
}

pub async fn poll_login(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    provider_id: &str,
    session_id: &str,
) -> Result<DeviceLoginStatus, String> {
    let provider = validate_path_id("provider", provider_id)?;
    let session = validate_path_id("sign-in session", session_id)?;
    match gateway
        .agent_json(
            cfg,
            agent_id,
            Method::GET,
            &format!("{ROUTE_PREFIX}/{provider}/login/{session}"),
            None,
        )
        .await
    {
        Ok(raw) => Ok(parse_login_status(&raw)),
        // The gateway forgets a session when it expires or the gateway restarts.
        Err(GatewayError::Api { status: 404, .. }) => Ok(DeviceLoginStatus {
            status: "expired".to_string(),
            error_message: Some(
                "The sign-in session ended on the gateway. Start sign-in again.".to_string(),
            ),
            account_email: None,
        }),
        Err(err) => Err(err.to_string()),
    }
}

pub async fn cancel_login(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    provider_id: &str,
    session_id: &str,
) -> Result<(), String> {
    let provider = validate_path_id("provider", provider_id)?;
    let session = validate_path_id("sign-in session", session_id)?;
    match gateway
        .agent_json(
            cfg,
            agent_id,
            Method::DELETE,
            &format!("{ROUTE_PREFIX}/{provider}/login/{session}"),
            None,
        )
        .await
    {
        Ok(_) | Err(GatewayError::Api { status: 404, .. }) => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

/// Send an API key to the gateway, which stores it in the provider's own environment variable.
/// Returns the variable's name.
pub async fn send_api_key(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    provider_id: &str,
    api_key: &str,
) -> Result<String, String> {
    let provider = validate_path_id("provider", provider_id)?;
    let key = validate_api_key(api_key)?;
    let raw = gateway
        .agent_json(
            cfg,
            agent_id,
            Method::PUT,
            &format!("{ROUTE_PREFIX}/{provider}/api-key"),
            Some(&json!({ "api_key": key })),
        )
        .await
        .map_err(bridge_action_error)?;
    Ok(text(raw.get("key_env")).unwrap_or_default())
}

pub(crate) fn open_in_system_browser(url: &str) -> Result<(), String> {
    use std::process::{Command, Stdio};

    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        // The URL is a single argv entry for the shell URL handler; no command interpreter runs.
        let mut c = Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler").arg(url);
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("open");
        c.arg(url);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let mut c = Command::new("xdg-open");
        c.arg(url);
        c
    };

    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not open the browser: {e}"))
}

// --- Tauri commands ---

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_provider_auth(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<ProviderAuthSnapshot, String> {
    let cfg = state.snapshot_config()?;
    if let Some(snap) =
        crate::native_gateway::get_provider_auth_native(&state, &cfg, &agent_id).await?
    {
        return Ok(snap);
    }
    fetch_provider_auth(&state.gateway, &cfg, &agent_id)
        .await
        .map_err(|e| e.to_string())
}

/// Model catalog with every provider re-probed by the gateway (slower than `get_model_options`).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn refresh_model_options(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<ModelOptionsResponse, String> {
    let cfg = state.snapshot_config()?;
    if let Some(opts) =
        crate::native_gateway::get_model_options_native(&state, &cfg, &agent_id, true).await?
    {
        return Ok(opts);
    }
    state
        .gateway
        .get_model_options_with(&cfg, &agent_id, true)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn start_provider_login(
    state: State<'_, AppState>,
    agent_id: String,
    provider_id: String,
) -> Result<DeviceLoginStart, String> {
    let cfg = state.snapshot_config()?;
    if let Some(started) =
        crate::native_gateway::start_provider_login_native(&state, &cfg, &agent_id, &provider_id)
            .await?
    {
        return Ok(started);
    }
    start_login(&state.gateway, &cfg, &agent_id, &provider_id).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn poll_provider_login(
    state: State<'_, AppState>,
    agent_id: String,
    provider_id: String,
    session_id: String,
) -> Result<DeviceLoginStatus, String> {
    let cfg = state.snapshot_config()?;
    if let Some(st) = crate::native_gateway::poll_provider_login_native(
        &state,
        &cfg,
        &agent_id,
        &provider_id,
        &session_id,
    )
    .await?
    {
        return Ok(st);
    }
    poll_login(&state.gateway, &cfg, &agent_id, &provider_id, &session_id).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cancel_provider_login(
    state: State<'_, AppState>,
    agent_id: String,
    provider_id: String,
    session_id: String,
) -> Result<(), String> {
    let cfg = state.snapshot_config()?;
    if crate::native_gateway::cancel_provider_login_native(&state, &cfg, &agent_id, &session_id)
        .await?
        .is_some()
    {
        return Ok(());
    }
    cancel_login(&state.gateway, &cfg, &agent_id, &provider_id, &session_id).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_provider_api_key(
    state: State<'_, AppState>,
    agent_id: String,
    provider_id: String,
    api_key: String,
) -> Result<String, String> {
    let cfg = state.snapshot_config()?;
    let provider = validate_path_id("provider", &provider_id)?;
    let key = validate_api_key(&api_key)?;
    if let Some(msg) = crate::native_gateway::set_provider_api_key_native(
        &state, &cfg, &agent_id, &provider, &key,
    )
    .await?
    {
        return Ok(msg);
    }
    send_api_key(&state.gateway, &cfg, &agent_id, &provider_id, &api_key).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn open_external_url(url: String) -> Result<(), String> {
    let safe = validate_external_url(&url)?;
    open_in_system_browser(&safe)
}

/// A link of a reply, as the address that goes to the system browser: `http` or `https`, with a
/// site name. Parsing also escapes what a shell or the address bar could read otherwise.
#[cfg(any(feature = "desktop", test))]
fn web_link(url: &str) -> Result<String, String> {
    reqwest::Url::parse(url.trim())
        .ok()
        .filter(|parsed| {
            matches!(parsed.scheme(), "http" | "https")
                && parsed.host_str().is_some_and(|host| !host.is_empty())
                && parsed.as_str().len() <= 8192
        })
        .map(String::from)
        .ok_or_else(|| "Only web links can be opened.".to_string())
}

/// Open a link of a reply in the system browser.
#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn open_web_link(url: String) -> Result<(), String> {
    open_in_system_browser(&web_link(&url)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_of_a_reply_opens_web_pages_only() {
        assert_eq!(web_link(" http://example.org/a?q=1#b ").unwrap(), "http://example.org/a?q=1#b");
        assert_eq!(web_link("https://example.org/a b\"c").unwrap(), "https://example.org/a%20b%22c");
        assert!(web_link("http://localhost:6901/").is_ok());
        for bad in ["", "example.org", "file:///etc/passwd", "javascript:alert(1)", "mailto:a@example.org", "\\\\host\\share", "https://"] {
            assert!(web_link(bad).is_err(), "{bad} should be refused");
        }
        assert!(web_link(&format!("https://example.org/{}", "a".repeat(9000))).is_err());
    }
    use crate::secrets::MemorySecretStore;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const TOKEN: &str = "test-secret-123456";
    const API_KEY: &str = "sk-demo-0123456789";

    /// Minimal gateway: answers by (method, path) and records every request it saw.
    async fn spawn_gateway(with_bridge: bool) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_for_task = Arc::clone(&seen);
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let seen = Arc::clone(&seen_for_task);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 16384];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let first = req.lines().next().unwrap_or("").to_string();
                    let mut parts = first.split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let path = parts.next().unwrap_or("/").to_string();
                    let authed = req
                        .lines()
                        .any(|l| l.to_ascii_lowercase() == format!("authorization: bearer {TOKEN}"));
                    seen.lock().unwrap().push(req.clone());

                    let (status, body) = match (method.as_str(), path.as_str()) {
                        _ if !authed => ("401 Unauthorized", r#"{"error":{"message":"Unauthorized"}}"#.to_string()),
                        _ if !with_bridge => ("404 Not Found", r#"{"error":{"message":"Not found"}}"#.to_string()),
                        ("GET", "/p/worker/api/iris/providers/auth") => (
                            "200 OK",
                            r#"{"bridge":{"version":1,"device_login":true,"api_key_write":true},"providers":[]}"#.to_string(),
                        ),
                        ("GET", "/api/iris/providers/auth") => (
                            "200 OK",
                            r#"{"bridge":{"version":1,"device_login":true,"api_key_write":false},"providers":[
                                {"id":"Provider-Alpha","name":"Provider Alpha","auth_type":"oauth_device_code","flow":"device_code","account_card":true,"cli_command":"hermes auth add provider-alpha","docs_url":"https://example.com/docs","can_device_login":true,"can_set_api_key":false,"status":{"logged_in":true,"source_label":"Demo account","expires_at":"2030-01-01T00:00:00+00:00","has_refresh_token":true,"api_key":"sk-leak","token_preview":"…LEAKED"}},
                                {"id":"provider-beta","name":"Provider Beta","auth_type":"api_key","flow":"api_key","key_env":"PROVIDER_BETA_API_KEY","can_device_login":true,"can_set_api_key":true,"docs_url":"javascript:alert(1)","status":{"logged_in":false,"error":"key rejected","expires_at":{"nested":true}}},
                                {"name":"row without id"}
                            ]}"#.to_string(),
                        ),
                        ("POST", "/api/iris/providers/provider-alpha/login") => (
                            "200 OK",
                            r#"{"session_id":"sess-1","user_code":"ABCD-1234","verification_url":"https://example.com/device","expires_in":600,"poll_interval":1,"device_code":"do-not-forward"}"#.to_string(),
                        ),
                        ("POST", "/api/iris/providers/provider-plain/login") => (
                            "200 OK",
                            r#"{"session_id":"sess-2","user_code":"ABCD-1234","verification_url":"http://example.com/device"}"#.to_string(),
                        ),
                        ("GET", "/api/iris/providers/provider-alpha/login/sess-1") => (
                            "200 OK",
                            r#"{"status":"approved","account_email":"user@example.com"}"#.to_string(),
                        ),
                        ("DELETE", "/api/iris/providers/provider-alpha/login/sess-1") => {
                            ("200 OK", r#"{"ok":true}"#.to_string())
                        }
                        ("PUT", "/api/iris/providers/provider-beta/api-key") => (
                            "200 OK",
                            r#"{"ok":true,"key_env":"PROVIDER_BETA_API_KEY"}"#.to_string(),
                        ),
                        ("PUT", "/api/iris/providers/provider-alpha/api-key") => (
                            "400 Bad Request",
                            r#"{"error":{"message":"provider-alpha does not sign in with an API key."}}"#.to_string(),
                        ),
                        _ => ("404 Not Found", r#"{"error":{"message":"Not found"}}"#.to_string()),
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        (format!("http://{addr}"), seen)
    }

    fn setup(base_url: &str) -> (GatewayClient, IrisConfig) {
        let mut cfg = IrisConfig::default();
        cfg.hosts[0].base_url = base_url.to_string();
        let mut worker = cfg.agents[0].clone();
        worker.id = "agent-worker".to_string();
        worker.profile = Some("worker".to_string());
        cfg.agents.push(worker);
        let secret_ref = cfg.hosts[0].secret_ref.clone();
        let client = GatewayClient::new(Arc::new(MemorySecretStore::new().with_secret(secret_ref, TOKEN)));
        (client, cfg)
    }

    fn root_agent(cfg: &IrisConfig) -> String {
        cfg.agents[0].id.clone()
    }

    #[tokio::test]
    async fn snapshot_is_rebuilt_from_allow_listed_fields() {
        let (base, _seen) = spawn_gateway(true).await;
        let (client, cfg) = setup(&base);
        let snap = fetch_provider_auth(&client, &cfg, &root_agent(&cfg)).await.expect("snapshot");

        assert!(snap.bridge_available && snap.device_login && !snap.api_key_write);
        assert_eq!(snap.providers.len(), 2, "a row without an id is dropped");

        let alpha = &snap.providers[0];
        assert_eq!(alpha.id, "provider-alpha");
        assert_eq!(alpha.logged_in, Some(true));
        assert_eq!(alpha.source_label.as_deref(), Some("Demo account"));
        assert!(alpha.can_device_login && alpha.account_card);
        assert_eq!(alpha.has_refresh_token, Some(true));

        let beta = &snap.providers[1];
        assert_eq!(beta.flow, "api_key");
        assert!(!beta.can_device_login, "device login needs a device_code flow");
        assert!(beta.can_set_api_key);
        assert_eq!(beta.key_env.as_deref(), Some("PROVIDER_BETA_API_KEY"));
        assert_eq!(beta.docs_url, None, "non-https links are dropped");
        assert_eq!(beta.expires_at, None);
        assert_eq!(beta.error.as_deref(), Some("key rejected"));

        let wire = serde_json::to_string(&snap).unwrap();
        assert!(!wire.contains("sk-leak") && !wire.contains("LEAKED"));
        assert!(!wire.contains(TOKEN));
    }

    #[tokio::test]
    async fn named_profile_uses_the_profile_prefix() {
        let (base, seen) = spawn_gateway(true).await;
        let (client, cfg) = setup(&base);
        let snap = fetch_provider_auth(&client, &cfg, "agent-worker").await.expect("snapshot");
        assert!(snap.bridge_available && snap.api_key_write);
        assert!(seen.lock().unwrap()[0].starts_with("GET /p/worker/api/iris/providers/auth "));
    }

    #[tokio::test]
    async fn missing_plugin_degrades_to_bridge_absent() {
        let (base, _seen) = spawn_gateway(false).await;
        let (client, cfg) = setup(&base);
        let agent = root_agent(&cfg);
        let snap = fetch_provider_auth(&client, &cfg, &agent).await.expect("degrades");
        assert_eq!(snap, ProviderAuthSnapshot::bridge_absent());

        let err = start_login(&client, &cfg, &agent, "provider-alpha").await.unwrap_err();
        assert!(err.contains("iris-gateway-bridge"));
        let err = send_api_key(&client, &cfg, &agent, "provider-beta", API_KEY).await.unwrap_err();
        assert!(err.contains("iris-gateway-bridge") && !err.contains(API_KEY));
    }

    #[tokio::test]
    async fn offline_host_and_bad_token_are_errors_not_bridge_absent() {
        let (client, mut cfg) = setup("http://127.0.0.1:1");
        let agent = root_agent(&cfg);
        assert!(fetch_provider_auth(&client, &cfg, &agent).await.is_err());

        let (base, _seen) = spawn_gateway(true).await;
        cfg.hosts[0].base_url = base;
        let wrong = GatewayClient::new(Arc::new(
            MemorySecretStore::new().with_secret(cfg.hosts[0].secret_ref.clone(), "wrong-token"),
        ));
        let err = fetch_provider_auth(&wrong, &cfg, &agent).await.unwrap_err();
        assert!(matches!(err, GatewayError::Api { status: 401, .. }));

        let none = GatewayClient::new(Arc::new(MemorySecretStore::new()));
        assert!(matches!(
            fetch_provider_auth(&none, &cfg, &agent).await.unwrap_err(),
            GatewayError::MissingSecret { .. }
        ));
    }

    #[tokio::test]
    async fn device_login_round_trip() {
        let (base, _seen) = spawn_gateway(true).await;
        let (client, cfg) = setup(&base);
        let agent = root_agent(&cfg);

        let start = start_login(&client, &cfg, &agent, "provider-alpha").await.expect("start");
        assert_eq!(start.user_code, "ABCD-1234");
        assert_eq!(start.verification_url, "https://example.com/device");
        assert_eq!(start.poll_interval, 2, "poll interval is clamped");
        assert!(!serde_json::to_string(&start).unwrap().contains("do-not-forward"));

        let status = poll_login(&client, &cfg, &agent, "provider-alpha", &start.session_id)
            .await
            .expect("poll");
        assert_eq!(status.status, "approved");
        assert_eq!(status.account_email.as_deref(), Some("user@example.com"));

        cancel_login(&client, &cfg, &agent, "provider-alpha", &start.session_id)
            .await
            .expect("cancel");
        // A session the gateway no longer knows is reported as expired, and cancelling it is fine.
        let gone = poll_login(&client, &cfg, &agent, "provider-alpha", "sess-gone").await.unwrap();
        assert_eq!(gone.status, "expired");
        cancel_login(&client, &cfg, &agent, "provider-alpha", "sess-gone").await.expect("idempotent");
    }

    #[tokio::test]
    async fn device_login_rejects_a_non_https_verification_link() {
        let (base, _seen) = spawn_gateway(true).await;
        let (client, cfg) = setup(&base);
        let err = start_login(&client, &cfg, &root_agent(&cfg), "provider-plain").await.unwrap_err();
        assert!(err.contains("not https"));
    }

    #[tokio::test]
    async fn api_key_goes_to_the_gateway_with_the_bearer_token_and_is_not_echoed() {
        let (base, seen) = spawn_gateway(true).await;
        let (client, cfg) = setup(&base);
        let agent = root_agent(&cfg);

        let env = send_api_key(&client, &cfg, &agent, "provider-beta", &format!("  {API_KEY}\n"))
            .await
            .expect("stored");
        assert_eq!(env, "PROVIDER_BETA_API_KEY");
        {
            let reqs = seen.lock().unwrap();
            let req = reqs.last().unwrap();
            assert!(req.starts_with("PUT /api/iris/providers/provider-beta/api-key "));
            assert!(req.contains(&format!("{{\"api_key\":\"{API_KEY}\"}}")));
            assert!(req.to_ascii_lowercase().contains(&format!("authorization: bearer {TOKEN}")));
        }

        let err = send_api_key(&client, &cfg, &agent, "provider-alpha", API_KEY).await.unwrap_err();
        assert!(err.contains("does not sign in with an API key") && !err.contains(API_KEY));

        let before = seen.lock().unwrap().len();
        for bad in ["", "   ", "two words"] {
            let err = send_api_key(&client, &cfg, &agent, "provider-beta", bad).await.unwrap_err();
            assert!(err.starts_with("API key"));
        }
        assert!(send_api_key(&client, &cfg, &agent, "../admin", API_KEY).await.is_err());
        assert_eq!(seen.lock().unwrap().len(), before, "invalid input never reaches the gateway");
    }

    #[test]
    fn path_ids_and_urls_are_validated() {
        assert_eq!(validate_path_id("provider", " provider-alpha ").unwrap(), "provider-alpha");
        assert!(validate_path_id("provider", "router.com").is_ok());
        for bad in ["", "a/b", "..", "a b", "a?b", "a%2Fb", &"x".repeat(129)] {
            assert!(validate_path_id("provider", bad).is_err(), "{bad:?}");
        }

        assert!(validate_external_url("https://example.com/device?code=ABCD-1234").is_ok());
        for bad in [
            "http://example.com",
            "https://",
            "file:///etc/passwd",
            "https://example.com/ a",
            "https://example.com/\"&calc",
            "javascript:alert(1)",
        ] {
            assert!(validate_external_url(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn unknown_login_status_is_an_error_state() {
        assert_eq!(parse_login_status(&json!({"status": "pending"})).status, "pending");
        assert_eq!(parse_login_status(&json!({"status": "weird"})).status, "error");
        assert_eq!(parse_login_status(&json!({})).status, "error");
    }
}
