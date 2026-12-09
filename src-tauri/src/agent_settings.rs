//! The Agents section of Settings: saving the default and fallback model settings, and reading
//! and setting a gateway's own fallback model.
//!
//! Hermes keeps a fallback chain per profile and switches to it inside a turn; Iris reads and
//! sets its first entry through the optional `iris-gateway-bridge` route `/api/iris/fallback`.
//! A gateway without the plugin answers 404, which is reported as `bridge_available: false`
//! rather than as an error. The answer is rebuilt from an allow-list (provider and model ids
//! only). The bearer token is attached in `GatewayClient` and never returned.

use crate::config::{save_config, AgentSettings, IrisConfig, ModelChoice};
use crate::gateway::{GatewayClient, GatewayError};
use crate::provider_auth::is_bridge_absent;
use crate::AppState;
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

const ROUTE: &str = "/api/iris/fallback";
const MAX_CHAIN: usize = 20;
const MAX_ID_LENGTH: usize = 200;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FallbackEntry {
    pub provider: String,
    pub model: String,
    /// The entry has its own address on the gateway (never sent to Iris).
    pub custom_route: bool,
}

/// A gateway profile's own fallback chain, as far as Iris may see it.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentFallbackState {
    /// False when the gateway does not have the bridge plugin's fallback route.
    pub bridge_available: bool,
    /// The plugin can store a fallback model on this Hermes version.
    pub can_write: bool,
    /// The gateway's configuration is owned by its installer and cannot be changed.
    pub managed: bool,
    /// Models tried in order when a turn's model cannot answer; the first is the fallback.
    pub chain: Vec<FallbackEntry>,
}

fn id(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= MAX_ID_LENGTH && !s.chars().any(char::is_control))
        .map(str::to_string)
}

pub fn parse_fallback_state(raw: &Value) -> AgentFallbackState {
    let chain = raw
        .get("chain")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    Some(FallbackEntry {
                        provider: id(row.get("provider"))?,
                        model: id(row.get("model"))?,
                        custom_route: row
                            .get("custom_route")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                    })
                })
                .take(MAX_CHAIN)
                .collect()
        })
        .unwrap_or_default();
    AgentFallbackState {
        bridge_available: true,
        can_write: raw
            .pointer("/bridge/write")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        managed: raw.get("managed").and_then(Value::as_bool).unwrap_or(false),
        chain,
    }
}

/// The request body for a choice: a model, or `{"none": true}`.
pub fn choice_body(choice: ModelChoice) -> Result<Value, String> {
    let Some(choice) = choice.normalized() else {
        return Err("Choose a model, or no fallback.".to_string());
    };
    if choice.none {
        return Ok(json!({ "none": true }));
    }
    let (Some(provider), Some(model)) = (
        id(choice.provider.as_ref().map(|p| json!(p)).as_ref()),
        id(choice.model.as_ref().map(|m| json!(m)).as_ref()),
    ) else {
        return Err("That model cannot be used as a fallback.".to_string());
    };
    Ok(json!({ "provider": provider, "model": model }))
}

pub async fn fetch_fallback(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<AgentFallbackState, GatewayError> {
    match gateway
        .agent_json(cfg, agent_id, Method::GET, ROUTE, None)
        .await
    {
        Ok(raw) => Ok(parse_fallback_state(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(AgentFallbackState::default()),
        Err(err) => Err(err),
    }
}

fn write_error(err: GatewayError) -> String {
    match &err {
        GatewayError::Api { status: 404 | 405, .. } => "This gateway cannot store a fallback model. Install or update the iris-gateway-bridge plugin on the host, or set it there with `hermes fallback`.".to_string(),
        GatewayError::Api { status: 501, .. } => "This Hermes version cannot store a fallback model from Iris. Set it on the host with `hermes fallback`.".to_string(),
        GatewayError::Api { status: 409, .. } => "This gateway's configuration is managed by its installer and cannot be changed from Iris.".to_string(),
        _ => err.to_string(),
    }
}

/// Save the Agents section. Nothing here is a secret and nothing is sent to a gateway.
#[tauri::command]
pub fn save_agent_settings(
    state: State<'_, AppState>,
    settings: AgentSettings,
) -> Result<AgentSettings, String> {
    let mut cfg = state.snapshot_config()?;
    let settings = settings.normalized();
    cfg.agent_settings = Some(settings.clone());
    save_config(&state.config_path, &cfg).map_err(|e| e.to_string())?;
    if let Ok(mut guard) = state.config.write() {
        *guard = cfg;
    }
    Ok(settings)
}

#[tauri::command]
pub async fn get_agent_fallback(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<AgentFallbackState, String> {
    let cfg = state.snapshot_config()?;
    fetch_fallback(&state.gateway, &cfg, &agent_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_agent_fallback(
    state: State<'_, AppState>,
    agent_id: String,
    choice: ModelChoice,
) -> Result<AgentFallbackState, String> {
    let body = choice_body(choice)?;
    let cfg = state.snapshot_config()?;
    state
        .gateway
        .agent_json(&cfg, &agent_id, Method::PUT, ROUTE, Some(&body))
        .await
        .map(|raw| parse_fallback_state(&raw))
        .map_err(write_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_chain_and_what_the_bridge_can_do() {
        let state = parse_fallback_state(&json!({
            "bridge": { "version": 1, "write": true },
            "managed": false,
            "chain": [
                { "provider": "provider-alpha", "model": "alpha-large", "custom_route": false },
                { "provider": " provider-beta ", "model": "beta-one", "custom_route": true }
            ]
        }));
        assert!(state.bridge_available);
        assert!(state.can_write);
        assert!(!state.managed);
        assert_eq!(state.chain.len(), 2);
        assert_eq!(state.chain[1].provider, "provider-beta");
        assert!(state.chain[1].custom_route);
    }

    #[test]
    fn unknown_fields_never_reach_the_webview() {
        let state = parse_fallback_state(&json!({
            "bridge": { "write": true },
            "chain": [{
                "provider": "provider-alpha", "model": "alpha-large",
                "api_key": "never forwarded", "base_url": "https://alpha.example/v1"
            }],
            "config": { "secret": "never forwarded" }
        }));
        let serialized = serde_json::to_string(&state).expect("serialize");
        assert!(!serialized.contains("never forwarded"));
        assert!(!serialized.contains("alpha.example"));
        assert!(serialized.contains("\"bridgeAvailable\":true"));
        assert!(serialized.contains("\"customRoute\":false"));
    }

    #[test]
    fn malformed_rows_are_dropped_and_the_chain_is_capped() {
        let mut rows = vec![
            json!("junk"),
            json!({ "provider": "provider-alpha" }),
            json!({ "provider": "provider-alpha", "model": "  " }),
            json!({ "provider": "provider-alpha", "model": "alpha\nlarge" }),
        ];
        rows.extend((0..40).map(|i| json!({ "provider": "provider-alpha", "model": format!("m{i}") })));
        let state = parse_fallback_state(&json!({ "chain": rows }));
        assert_eq!(state.chain.len(), MAX_CHAIN);
        assert_eq!(state.chain[0].model, "m0");
        assert!(!state.can_write, "write is off unless the bridge says so");
    }

    #[test]
    fn a_gateway_without_the_plugin_has_no_state() {
        let absent = AgentFallbackState::default();
        assert!(!absent.bridge_available);
        assert!(!absent.can_write);
        assert!(absent.chain.is_empty());
    }

    #[test]
    fn a_choice_becomes_a_model_or_none() {
        assert_eq!(
            choice_body(ModelChoice::model(" provider-alpha ", "alpha-large")).expect("model"),
            json!({ "provider": "provider-alpha", "model": "alpha-large" })
        );
        let none = ModelChoice { none: true, ..ModelChoice::default() };
        assert_eq!(choice_body(none).expect("none"), json!({ "none": true }));
        assert!(choice_body(ModelChoice::default()).is_err());
        assert!(choice_body(ModelChoice::model("provider-alpha", "alpha\nlarge")).is_err());
    }

    #[test]
    fn write_errors_say_what_to_do() {
        let absent = write_error(GatewayError::Api { status: 404, message: "Not Found".into() });
        assert!(absent.contains("iris-gateway-bridge"));
        let managed = write_error(GatewayError::Api { status: 409, message: "managed".into() });
        assert!(managed.contains("managed"));
        let other = write_error(GatewayError::Http("connection refused".into()));
        assert!(other.contains("connection refused"));
    }
}
