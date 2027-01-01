//! Live voice: the gateway's `/api/audio/voice-live/*` routes, reached over the same
//! ticket-authenticated loopback request as every other native route.
//!
//! The gateway owns the vendor credentials (subscription sign-ins and API keys) and answers a
//! session request with what one call needs: a WebRTC answer, or a short-lived single-use grant.
//! That answer is the only voice credential the webview ever holds. The gateway ticket and
//! bearer token stay here.
//!
//! `configure` stores one of the profile's `voice` settings through the gateway's own
//! `PUT /api/config`, which merges the one key into the profile's configuration.

use crate::config::HostTransportMode;
use crate::gateway_answers::{parse_json, MAX_ANSWER_BYTES};
use crate::native_gateway::{map_native_err, profile_query};
use crate::AppState;
use crate::IrisState as State;
use reqwest::Method;
use serde_json::{json, Value};
use std::time::Duration;

const ROUTE_PREFIX: &str = "/api/audio/voice-live";
/// Above the gateway's whole call-start budget (40 s, credential fallbacks included), so a
/// session it opens is never answered after this wait gave up.
const SESSION_TIMEOUT: Duration = Duration::from_secs(45);
const TIMEOUT: Duration = Duration::from_secs(25);

/// What the gateway said when it refused: FastAPI's `detail`, a sentence or an object with one.
fn refusal(status: u16, body: &str) -> String {
    let detail = parse_json::<Value>(body.as_bytes(), MAX_ANSWER_BYTES)
        .ok()
        .and_then(|v| v.get("detail").cloned())
        .unwrap_or(Value::Null);
    detail
        .as_str()
        .or_else(|| detail.get("message").and_then(Value::as_str))
        .map(str::to_string)
        .unwrap_or_else(|| match status {
            404 => "This gateway has no live voice. Update Hermes on the host.".to_string(),
            _ => format!("The gateway refused the voice request (HTTP {status})."),
        })
}

/// The body of `PUT /api/config` for one `voice` setting: `{ key, value }` from the webview becomes
/// the nested key alone, which the gateway merges over the profile's file. Only the engine, an
/// engine's voice, an engine's credential preference and the Gemini Live model can be set, each to a
/// value Hermes knows. An empty Gemini Live model is Hermes's own choice, now and after its updates.
fn config_update(request: Option<&Value>) -> Result<Value, String> {
    let field = |name| request.and_then(|r| r.get(name)).and_then(Value::as_str).unwrap_or("");
    let (key, value) = (field("key"), field("value"));
    let accepted = match key {
        "voice.voice_chat_mode" => {
            ["auto", "chained", "gpt-live", "grok-live", "gemini-live", "elevenlabs-live"].contains(&value)
        }
        "voice.gpt_live.auth" => ["auto", "subscription", "api_key", "nous"].contains(&value),
        "voice.grok_live.auth" => ["auto", "subscription", "api_key"].contains(&value),
        "voice.gpt_live.voice" | "voice.grok_live.voice" | "voice.gemini_live.voice" => {
            (1..=64).contains(&value.len())
                && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        }
        "voice.gemini_live.model" => {
            value.len() <= 80
                && value.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.')
        }
        _ => false,
    };
    if !accepted {
        return Err("Iris cannot store this voice setting.".to_string());
    }
    let config = key.rsplit('.').fold(json!(value), |inner, part| json!({ part: inner }));
    Ok(json!({ "config": config }))
}

/// One live-voice request for an agent's profile. `action` is `status`, `session`, `release`,
/// `configure` or `gemini-models` (the Live models Google offers the profile's key).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn voice_live(
    state: State<'_, AppState>,
    agent_id: String,
    action: String,
    body: Option<Value>,
) -> Result<Value, String> {
    voice_live_inner(&state, &agent_id, &action, body).await
}

pub(crate) async fn voice_live_inner(
    state: &AppState,
    agent_id: &str,
    action: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let (method, route, body, timeout) = match action {
        "status" => (Method::GET, format!("{ROUTE_PREFIX}/status"), body, TIMEOUT),
        "gemini-models" => (Method::GET, format!("{ROUTE_PREFIX}/gemini/models"), None, TIMEOUT),
        "session" => (Method::POST, format!("{ROUTE_PREFIX}/session"), body, SESSION_TIMEOUT),
        "release" => (Method::POST, format!("{ROUTE_PREFIX}/release"), body, TIMEOUT),
        "configure" => (Method::PUT, "/api/config".to_string(), Some(config_update(body.as_ref())?), TIMEOUT),
        _ => return Err("Unknown voice request.".to_string()),
    };
    let cfg = state.snapshot_config()?;
    if let Some((_, host)) = cfg.host_for_agent(agent_id) {
        if host.transport_mode() == HostTransportMode::RemoteNative {
            return Err(
                "Live voice calls are not yet supported on remote native gateways. Use a gateway on this computer for live voice."
                    .to_string(),
            );
        }
    }
    let (host_link, profile) = state.links.host_link_for_agent(&cfg, agent_id).ok_or_else(|| {
        "Live voice needs a gateway on this computer that Iris reaches over its session connection."
            .to_string()
    })?;
    let query = profile_query(profile.as_deref());
    let separator = if query.is_empty() { "" } else { "?" };
    let path = format!("{route}{separator}{query}");
    let resp = host_link
        .native_http(
            state.gateway.http_client(),
            method,
            &path,
            profile.as_deref(),
            body.as_ref(),
            None,
            timeout,
        )
        .await
        .map_err(map_native_err)?;
    if !(200..300).contains(&resp.status) {
        return Err(refusal(resp.status, &resp.body));
    }
    parse_json(resp.body.as_bytes(), MAX_ANSWER_BYTES).map_err(|_| "The gateway's voice answer was not valid.".to_string())
}

#[cfg(test)]
mod tests {
    use super::{config_update, refusal};
    use serde_json::json;

    #[test]
    fn a_voice_setting_becomes_the_one_nested_key() {
        assert_eq!(
            config_update(Some(&json!({ "key": "voice.grok_live.voice", "value": "eve" }))).unwrap(),
            json!({ "config": { "voice": { "grok_live": { "voice": "eve" } } } })
        );
        assert_eq!(
            config_update(Some(&json!({ "key": "voice.voice_chat_mode", "value": "gpt-live" }))).unwrap(),
            json!({ "config": { "voice": { "voice_chat_mode": "gpt-live" } } })
        );
        for model in ["gemini-4.0-live", ""] {
            assert_eq!(
                config_update(Some(&json!({ "key": "voice.gemini_live.model", "value": model }))).unwrap(),
                json!({ "config": { "voice": { "gemini_live": { "model": model } } } })
            );
        }
    }

    #[test]
    fn other_keys_and_unknown_values_are_refused() {
        for (key, value) in [
            ("voice.gpt_live.api_key", "secret"),
            ("model.default", "demo"),
            ("voice.voice_chat_mode", "loud"),
            ("voice.grok_live.auth", "nous"),
            ("voice.gemini_live.auth", "auto"),
            ("voice.gpt_live.voice", ""),
            ("voice.gpt_live.voice", "two words"),
            ("voice.gemini_live.model", "models/Other"),
            ("voice.grok_live.model", "grok-voice-latest"),
        ] {
            assert!(config_update(Some(&json!({ "key": key, "value": value }))).is_err(), "{key}={value}");
        }
        assert!(config_update(None).is_err());
    }

    #[test]
    fn refusal_reads_a_sentence_or_a_structured_detail() {
        assert_eq!(refusal(503, r#"{"detail":"no ChatGPT sign-in"}"#), "no ChatGPT sign-in");
        assert_eq!(
            refusal(502, r#"{"detail":{"kind":"api_key_rejected","message":"The key was rejected.","key":"OPENAI_API_KEY"}}"#),
            "The key was rejected."
        );
    }

    #[test]
    fn refusal_without_a_detail_names_the_likely_cause() {
        assert!(refusal(404, "Not Found").contains("Update Hermes"));
        assert!(refusal(500, "").contains("HTTP 500"));
    }
}
