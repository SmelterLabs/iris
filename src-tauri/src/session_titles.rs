//! Session naming through the optional `iris-gateway-bridge` routes `GET` and `POST
//! /api/iris/titles`.
//!
//! The gateway runs one small model call with its own provider credentials and answers with a
//! title; Iris never talks to a model provider and holds no provider key. The call is not a
//! turn and nothing is written to the session. Iris stores the title through the ordinary
//! rename path (`PATCH /api/sessions/{id}`).
//!
//! Nothing here is an error the user has to see: every failure is reported as an `outcome`
//! the frontend handles quietly. The answer is rebuilt from an allow-list, and the title is
//! bounded again here, so an unexpected field or an oversized string never reaches the webview.

use crate::config::IrisConfig;
use crate::gateway::{GatewayClient, GatewayError};
use crate::provider_auth::is_bridge_absent;
use crate::AppState;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::IrisState as State;

const ROUTE: &str = "/api/iris/titles";
/// What one request may carry; the plugin applies the same limits.
const MAX_MESSAGES: usize = 6;
const MAX_MESSAGE_CHARS: usize = 1200;
const MAX_ATTACHMENTS: usize = 8;
const MAX_ATTACHMENT_NAME_CHARS: usize = 80;
const MAX_ID_CHARS: usize = 200;
/// Longest title accepted from a gateway.
const MAX_TITLE_CHARS: usize = 100;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TitleCapabilities {
    /// False when the gateway does not have the bridge plugin's title routes.
    pub bridge_available: bool,
    /// The gateway can run a title request.
    pub available: bool,
    /// Hermes names sessions itself; `None` when the gateway could not tell.
    pub native_enabled: Option<bool>,
    /// Hermes's own naming uses a model (not only a cut of the first message).
    pub native_model: Option<bool>,
}

impl TitleCapabilities {
    pub fn bridge_absent() -> Self {
        Self {
            bridge_available: false,
            available: false,
            native_enabled: None,
            native_model: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TitleMessage {
    pub role: String,
    pub text: String,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TitleRequest {
    #[serde(default)]
    pub messages: Vec<TitleMessage>,
    /// File names of attachments sent with the first message.
    #[serde(default)]
    pub attachments: Vec<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    /// The current title, when the user asked for a different one.
    #[serde(default)]
    pub avoid: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TitleResult {
    /// `ok` (a title), `no_title` (the model gave nothing usable), `no_bridge` (the gateway
    /// has no title route), `unreachable` (the gateway did not answer) or `failed`.
    pub outcome: String,
    pub title: Option<String>,
    /// Why there is no title, in the plugin's words (`empty`, `refusal`, ...).
    pub reason: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
}

impl TitleResult {
    pub(crate) fn without_title(outcome: &str, reason: Option<String>) -> Self {
        Self {
            outcome: outcome.to_string(),
            title: None,
            reason,
            model: None,
            provider: None,
            input_tokens: None,
            output_tokens: None,
        }
    }
}

fn cut(text: &str, limit: usize) -> String {
    text.trim().chars().take(limit).collect()
}

fn label(val: Option<&Value>, limit: usize) -> Option<String> {
    val.and_then(Value::as_str)
        .map(|s| cut(s, limit))
        .filter(|s| !s.is_empty())
}

fn count(val: Option<&Value>) -> Option<u64> {
    val.and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| n as u64)
}

/// The request body sent to the gateway, bounded and stripped of anything unexpected.
pub fn build_body(request: &TitleRequest) -> Value {
    let messages: Vec<Value> = request
        .messages
        .iter()
        .filter(|m| m.role == "user" || m.role == "assistant")
        .map(|m| (m.role.as_str(), cut(&m.text, MAX_MESSAGE_CHARS)))
        .filter(|(_, text)| !text.is_empty())
        .take(MAX_MESSAGES)
        .map(|(role, text)| json!({ "role": role, "text": text }))
        .collect();
    let attachments: Vec<Value> = request
        .attachments
        .iter()
        .map(|name| cut(name, MAX_ATTACHMENT_NAME_CHARS))
        .filter(|name| !name.is_empty())
        .take(MAX_ATTACHMENTS)
        .map(Value::String)
        .collect();
    let mut body = json!({ "messages": messages, "attachments": attachments });
    let provider = request.provider.as_deref().map(|p| cut(p, MAX_ID_CHARS));
    let model = request.model.as_deref().map(|m| cut(m, MAX_ID_CHARS));
    if let (Some(provider), Some(model)) = (provider, model) {
        if !provider.is_empty() && !model.is_empty() {
            body["provider"] = Value::String(provider);
            body["model"] = Value::String(model);
        }
    }
    if let Some(avoid) = request.avoid.as_deref().map(|a| cut(a, 120)) {
        if !avoid.is_empty() {
            body["avoid"] = Value::String(avoid);
        }
    }
    body
}

/// Whether a request names anything a title could be written from.
pub fn has_user_content(request: &TitleRequest) -> bool {
    request
        .messages
        .iter()
        .any(|m| m.role == "user" && !m.text.trim().is_empty())
        || request.attachments.iter().any(|a| !a.trim().is_empty())
}

pub fn parse_capabilities(raw: &Value) -> TitleCapabilities {
    let native = raw.get("native");
    TitleCapabilities {
        bridge_available: true,
        available: raw.get("available").and_then(Value::as_bool).unwrap_or(false),
        native_enabled: native.and_then(|n| n.get("enabled")).and_then(Value::as_bool),
        native_model: native.and_then(|n| n.get("model")).and_then(Value::as_bool),
    }
}

/// A single line of bounded length, or nothing.
fn bounded_title(val: Option<&Value>) -> Option<String> {
    let text = val.and_then(Value::as_str)?;
    let line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() || line.chars().count() > MAX_TITLE_CHARS {
        return None;
    }
    Some(line)
}

pub fn parse_result(raw: &Value) -> TitleResult {
    let title = bounded_title(raw.get("title"));
    let usage = raw.get("usage");
    TitleResult {
        outcome: if title.is_some() { "ok" } else { "no_title" }.to_string(),
        reason: if title.is_some() {
            None
        } else {
            label(raw.get("reason"), 40).or_else(|| Some("empty".to_string()))
        },
        title,
        model: label(raw.get("model"), MAX_ID_CHARS),
        provider: label(raw.get("provider"), MAX_ID_CHARS),
        input_tokens: count(usage.and_then(|u| u.get("input"))),
        output_tokens: count(usage.and_then(|u| u.get("output"))),
    }
}

/// How a failed title request is reported: never as an error for the user.
pub fn classify_error(err: &GatewayError) -> TitleResult {
    match err {
        _ if is_bridge_absent(err) => TitleResult::without_title("no_bridge", None),
        GatewayError::Http(_) | GatewayError::Stream(_) => {
            TitleResult::without_title("unreachable", None)
        }
        // The gateway is up but busy, or its title route could not get an answer from the
        // model. Iris asks once more at the end of the turn; it is not retried on reconnect,
        // because a title route that keeps failing would then be asked on every list refresh.
        GatewayError::Api { status: 502 | 503 | 504, .. } => {
            TitleResult::without_title("failed", Some("gateway_busy".to_string()))
        }
        GatewayError::Api { status, .. } => {
            TitleResult::without_title("failed", Some(format!("http_{status}")))
        }
        _ => TitleResult::without_title("failed", None),
    }
}

pub async fn fetch_capabilities(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<TitleCapabilities, GatewayError> {
    match gateway
        .agent_json(cfg, agent_id, Method::GET, ROUTE, None)
        .await
    {
        Ok(raw) => Ok(parse_capabilities(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(TitleCapabilities::bridge_absent()),
        Err(err) => Err(err),
    }
}

pub async fn request_title(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    request: &TitleRequest,
) -> TitleResult {
    if !has_user_content(request) {
        return TitleResult::without_title("no_title", Some("nothing_to_title".to_string()));
    }
    let body = build_body(request);
    match gateway
        .agent_json(cfg, agent_id, Method::POST, ROUTE, Some(&body))
        .await
    {
        Ok(raw) => parse_result(&raw),
        Err(err) => classify_error(&err),
    }
}

/// What the agent's gateway can do about session names. An unreachable gateway is an error,
/// which the frontend treats as "not known yet".
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_title_capabilities(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<TitleCapabilities, String> {
    let cfg = state.snapshot_config()?;
    if let Some(caps) =
        crate::native_gateway::get_title_capabilities_native(&state, &cfg, &agent_id).await?
    {
        return Ok(caps);
    }
    fetch_capabilities(&state.gateway, &cfg, &agent_id)
        .await
        .map_err(|e| e.to_string())
}

/// Ask the agent's gateway for a title. Never rejects for a gateway reason: see `outcome`.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn generate_session_title(
    state: State<'_, AppState>,
    agent_id: String,
    request: TitleRequest,
) -> Result<TitleResult, String> {
    let cfg = state.snapshot_config()?;
    if let Some(res) =
        crate::native_gateway::generate_session_title_native(&state, &cfg, &agent_id, &request)
            .await
    {
        return Ok(res);
    }
    Ok(request_title(&state.gateway, &cfg, &agent_id, &request).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(role: &str, text: &str) -> TitleMessage {
        TitleMessage { role: role.to_string(), text: text.to_string() }
    }

    #[test]
    fn body_keeps_only_user_and_assistant_text_within_limits() {
        let request = TitleRequest {
            messages: vec![
                message("user", "  Upgrade the app server  "),
                message("system", "never forwarded"),
                message("assistant", ""),
                message("assistant", &"x".repeat(MAX_MESSAGE_CHARS + 50)),
            ],
            attachments: vec!["notes.txt".to_string(), "  ".to_string()],
            ..TitleRequest::default()
        };
        let body = build_body(&request);
        let messages = body["messages"].as_array().expect("messages");
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["text"], "Upgrade the app server");
        assert_eq!(messages[1]["text"].as_str().unwrap().chars().count(), MAX_MESSAGE_CHARS);
        assert_eq!(body["attachments"], json!(["notes.txt"]));
        assert!(body.get("provider").is_none());
        assert!(!body.to_string().contains("never forwarded"));
    }

    #[test]
    fn a_model_is_sent_only_as_a_complete_pair() {
        let mut request = TitleRequest {
            messages: vec![message("user", "Hello")],
            provider: Some("provider-alpha".to_string()),
            ..TitleRequest::default()
        };
        assert!(build_body(&request).get("model").is_none());
        assert!(build_body(&request).get("provider").is_none());
        request.model = Some("alpha-small".to_string());
        request.avoid = Some("Old name".to_string());
        let body = build_body(&request);
        assert_eq!(body["provider"], "provider-alpha");
        assert_eq!(body["model"], "alpha-small");
        assert_eq!(body["avoid"], "Old name");
    }

    #[test]
    fn nothing_is_requested_for_a_session_without_a_message() {
        assert!(!has_user_content(&TitleRequest::default()));
        assert!(!has_user_content(&TitleRequest {
            messages: vec![message("assistant", "Hi"), message("user", "   ")],
            ..TitleRequest::default()
        }));
        assert!(has_user_content(&TitleRequest {
            attachments: vec!["diagram.png".to_string()],
            ..TitleRequest::default()
        }));
    }

    #[test]
    fn result_is_rebuilt_from_an_allow_list() {
        let result = parse_result(&json!({
            "bridge": { "version": 1 },
            "title": "  Upgrade the app\nserver  ",
            "reason": null,
            "model": "alpha-small",
            "provider": "provider-alpha",
            "usage": { "input": 412, "output": 9, "secret": "never forwarded" },
            "prompt": "never forwarded"
        }));
        assert_eq!(result.outcome, "ok");
        assert_eq!(result.title.as_deref(), Some("Upgrade the app server"));
        assert_eq!(result.input_tokens, Some(412));
        assert_eq!(result.output_tokens, Some(9));
        let serialized = serde_json::to_string(&result).expect("serialize");
        assert!(!serialized.contains("never forwarded"));
        assert!(serialized.contains("\"inputTokens\":412"));
    }

    #[test]
    fn a_missing_or_oversized_title_is_no_title() {
        let refused = parse_result(&json!({ "title": null, "reason": "refusal" }));
        assert_eq!(refused.outcome, "no_title");
        assert_eq!(refused.reason.as_deref(), Some("refusal"));
        let long = parse_result(&json!({ "title": "word ".repeat(60) }));
        assert_eq!(long.outcome, "no_title");
        assert_eq!(long.title, None);
        assert_eq!(parse_result(&json!({ "title": 42 })).outcome, "no_title");
        assert_eq!(parse_result(&json!({ "title": " \n " })).reason.as_deref(), Some("empty"));
    }

    #[test]
    fn capabilities_are_read_defensively() {
        let caps = parse_capabilities(&json!({
            "available": true,
            "native": { "enabled": true, "model": false }
        }));
        assert!(caps.bridge_available && caps.available);
        assert_eq!(caps.native_enabled, Some(true));
        assert_eq!(caps.native_model, Some(false));
        let unknown = parse_capabilities(&json!({ "native": { "enabled": "yes" } }));
        assert!(!unknown.available);
        assert_eq!(unknown.native_enabled, None);
        assert!(!TitleCapabilities::bridge_absent().bridge_available);
    }

    #[test]
    fn failures_are_outcomes_not_errors() {
        let absent = classify_error(&GatewayError::Api { status: 404, message: "Not Found".into() });
        assert_eq!(absent.outcome, "no_bridge");
        let offline = classify_error(&GatewayError::Http("could not connect".into()));
        assert_eq!(offline.outcome, "unreachable");
        let busy = classify_error(&GatewayError::Api { status: 504, message: "slow".into() });
        assert_eq!((busy.outcome.as_str(), busy.reason.as_deref()), ("failed", Some("gateway_busy")));
        let denied = classify_error(&GatewayError::Api { status: 401, message: "denied".into() });
        assert_eq!((denied.outcome.as_str(), denied.reason.as_deref()), ("failed", Some("http_401")));
        assert_eq!(classify_error(&GatewayError::UnknownAgent("x".into())).outcome, "failed");
    }
}
