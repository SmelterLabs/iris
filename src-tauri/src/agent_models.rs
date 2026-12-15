//! The fallback model chain a gateway profile uses, and the switches it caused in a session.
//!
//! Hermes keeps an ordered fallback chain per profile and walks it itself while a turn is being
//! answered. The stock gateway API neither reads nor writes that chain and does not report a
//! switch, so both come from optional `iris-gateway-bridge` routes:
//!
//! * `GET` / `PUT /api/iris/model/fallback`: the ordered chain of the agent's profile
//! * `GET /api/iris/sessions/{id}/model-events`: the switches recorded for one session
//!
//! A gateway without the plugin answers 404, which is reported as `bridge_available: false`
//! rather than as an error: the Agents settings then say that the host keeps its own fallback
//! configuration. Answers are rebuilt from an allow-list of short labels; anything else the
//! gateway sent (endpoint URLs, key names) is dropped. The bearer token is attached in
//! `GatewayClient` and never returned.

use crate::config::{
    FavoriteModel, IrisConfig, ReasoningEffort, SubagentModelConfig, MAX_FALLBACK_MODELS,
};
use crate::gateway::{GatewayClient, GatewayError};
use crate::provider_auth::{is_bridge_absent, validate_path_id};
use crate::AppState;
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use crate::IrisState as State;

const CHAIN_PATH: &str = "/api/iris/model/fallback";
const DELEGATION_DEFAULTS_PATH: &str = "/api/iris/delegation/defaults";
/// A hand-written host chain can be longer than the chain Iris writes; it is shown, not edited.
const MAX_READ_ENTRIES: usize = 32;
const MAX_EVENTS: usize = 64;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayFallbackChain {
    /// False when the gateway does not have the bridge plugin's chain route.
    pub bridge_available: bool,
    /// False when the plugin can read the chain but this Hermes build cannot store one.
    pub writable: bool,
    pub chain: Vec<FavoriteModel>,
}

impl GatewayFallbackChain {
    pub fn bridge_absent() -> Self {
        Self {
            bridge_available: false,
            writable: false,
            chain: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayDelegationDefaults {
    /// False when the gateway does not have the bridge plugin's delegation defaults route/RPC.
    pub bridge_available: bool,
    /// False when the plugin can read delegation defaults but the host config is read-only.
    pub writable: bool,
    /// True when the host configures a custom endpoint (model or base_url with no provider).
    pub custom_endpoint: bool,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<ReasoningEffort>,
}

impl GatewayDelegationDefaults {
    pub fn bridge_absent() -> Self {
        Self {
            bridge_available: false,
            writable: false,
            custom_endpoint: false,
            provider: None,
            model: None,
            reasoning_effort: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelSwitchEvent {
    pub seq: u64,
    /// Epoch seconds on the gateway's clock.
    pub at: f64,
    pub from: FavoriteModel,
    pub to: FavoriteModel,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionModelEvents {
    pub bridge_available: bool,
    /// The gateway's clock when it answered, to tell how long ago an event happened.
    pub gateway_now: Option<f64>,
    pub events: Vec<ModelSwitchEvent>,
}

impl SessionModelEvents {
    pub fn bridge_absent() -> Self {
        Self {
            bridge_available: false,
            gateway_now: None,
            events: Vec::new(),
        }
    }
}

fn label(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
        .map(|s| s.chars().take(200).collect())
}

fn number(val: Option<&Value>) -> Option<f64> {
    val.and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0)
}

fn parse_model(raw: Option<&Value>) -> Option<FavoriteModel> {
    let raw = raw?;
    Some(FavoriteModel {
        provider: label(raw.get("provider"))?,
        model: label(raw.get("model"))?,
    })
}

fn parse_chain_entries(raw: Option<&Value>) -> Vec<FavoriteModel> {
    let mut chain: Vec<FavoriteModel> = Vec::new();
    for entry in raw.and_then(Value::as_array).into_iter().flatten() {
        let Some(model) = parse_model(Some(entry)) else {
            continue;
        };
        let seen = chain.iter().any(|m| {
            m.provider.eq_ignore_ascii_case(&model.provider)
                && m.model.eq_ignore_ascii_case(&model.model)
        });
        if !seen && chain.len() < MAX_READ_ENTRIES {
            chain.push(model);
        }
    }
    chain
}

pub fn parse_chain(raw: &Value) -> GatewayFallbackChain {
    GatewayFallbackChain {
        bridge_available: true,
        writable: raw
            .get("bridge")
            .and_then(|b| b.get("write"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        chain: parse_chain_entries(raw.get("chain")),
    }
}

pub fn parse_delegation_defaults(raw: &Value) -> GatewayDelegationDefaults {
    let raw_provider = label(raw.get("provider"));
    let raw_model = label(raw.get("model"));
    let custom_endpoint = raw
        .get("custom_endpoint")
        .or_else(|| raw.get("customEndpoint"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || (raw_provider.is_none() && raw_model.is_some());
    let (provider, model) = match (raw_provider, raw_model) {
        (Some(p), Some(m)) => (Some(p), Some(m)),
        _ => (None, None),
    };
    let reasoning_effort = label(raw.get("reasoning_effort"))
        .or_else(|| label(raw.get("reasoningEffort")))
        .and_then(|s| ReasoningEffort::parse(&s));
    let writable = raw
        .get("writable")
        .and_then(Value::as_bool)
        .or_else(|| raw.get("bridge").and_then(|b| b.get("write")).and_then(Value::as_bool))
        .unwrap_or(false);
    GatewayDelegationDefaults {
        bridge_available: true,
        writable,
        custom_endpoint,
        provider,
        model,
        reasoning_effort,
    }
}

/// Validate a sub-agent default model & effort payload before sending it to a gateway.
pub fn clean_requested_delegation_defaults(
    defaults: &SubagentModelConfig,
) -> Result<SubagentModelConfig, String> {
    let bad = |s: &str| s.is_empty() || s.len() > 200 || s.chars().any(char::is_control);
    let model = match &defaults.model {
        None => None,
        Some(entry) => {
            let provider = entry.provider.trim();
            let model = entry.model.trim();
            if bad(provider) || bad(model) {
                return Err("Invalid sub-agent model.".to_string());
            }
            Some(FavoriteModel {
                provider: provider.to_string(),
                model: model.to_string(),
            })
        }
    };
    Ok(SubagentModelConfig {
        model,
        reasoning_effort: defaults.reasoning_effort,
    })
}

pub fn delegation_defaults_wire_body(defaults: &SubagentModelConfig) -> Value {
    json!({
        "provider": defaults.model.as_ref().map(|m| m.provider.as_str()),
        "model": defaults.model.as_ref().map(|m| m.model.as_str()),
        "reasoning_effort": defaults.reasoning_effort.map(|e| e.as_str()),
    })
}

pub fn parse_model_events(raw: &Value) -> SessionModelEvents {
    let mut events: Vec<ModelSwitchEvent> = raw
        .get("events")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            Some(ModelSwitchEvent {
                seq: number(entry.get("seq"))? as u64,
                at: number(entry.get("at"))?,
                from: parse_model(entry.get("from"))?,
                to: parse_model(entry.get("to"))?,
                reason: label(entry.get("reason")),
            })
        })
        .collect();
    events.sort_by_key(|e| e.seq);
    if events.len() > MAX_EVENTS {
        events.drain(..events.len() - MAX_EVENTS);
    }
    SessionModelEvents {
        bridge_available: true,
        gateway_now: number(raw.get("now")),
        events,
    }
}

/// The chain Iris is allowed to write: trimmed, without repeats, and no longer than the settings
/// allow. An empty chain is valid and means "no fallback".
pub fn clean_requested_chain(chain: &[FavoriteModel]) -> Result<Vec<FavoriteModel>, String> {
    let mut clean: Vec<FavoriteModel> = Vec::new();
    for entry in chain {
        let provider = entry.provider.trim();
        let model = entry.model.trim();
        let bad = |s: &str| s.is_empty() || s.len() > 200 || s.chars().any(char::is_control);
        if bad(provider) || bad(model) {
            return Err("Invalid fallback model.".to_string());
        }
        let seen = clean.iter().any(|m| {
            m.provider.eq_ignore_ascii_case(provider) && m.model.eq_ignore_ascii_case(model)
        });
        if !seen {
            clean.push(FavoriteModel {
                provider: provider.to_string(),
                model: model.to_string(),
            });
        }
    }
    if clean.len() > MAX_FALLBACK_MODELS {
        return Err(format!(
            "A fallback list holds at most {MAX_FALLBACK_MODELS} models."
        ));
    }
    Ok(clean)
}

pub async fn fetch_fallback_chain(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<GatewayFallbackChain, GatewayError> {
    match gateway
        .agent_json(cfg, agent_id, Method::GET, CHAIN_PATH, None)
        .await
    {
        Ok(raw) => Ok(parse_chain(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(GatewayFallbackChain::bridge_absent()),
        Err(err) => Err(err),
    }
}

pub async fn store_fallback_chain(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    chain: &[FavoriteModel],
) -> Result<GatewayFallbackChain, GatewayError> {
    let body = json!({
        "chain": chain
            .iter()
            .map(|m| json!({ "provider": m.provider, "model": m.model }))
            .collect::<Vec<_>>(),
    });
    match gateway
        .agent_json(cfg, agent_id, Method::PUT, CHAIN_PATH, Some(&body))
        .await
    {
        Ok(raw) => Ok(parse_chain(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(GatewayFallbackChain::bridge_absent()),
        Err(err) => Err(err),
    }
}

pub async fn fetch_model_events(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
) -> Result<SessionModelEvents, GatewayError> {
    let path = format!("/api/iris/sessions/{session_id}/model-events");
    match gateway
        .agent_json(cfg, agent_id, Method::GET, &path, None)
        .await
    {
        Ok(raw) => Ok(parse_model_events(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(SessionModelEvents::bridge_absent()),
        Err(err) => Err(err),
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_agent_fallback_chain(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<GatewayFallbackChain, String> {
    let cfg = state.snapshot_config()?;
    if let Some(chain) =
        crate::native_gateway::get_fallback_chain_native(&state, &cfg, &agent_id).await?
    {
        return Ok(chain);
    }
    fetch_fallback_chain(&state.gateway, &cfg, &agent_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_agent_fallback_chain(
    state: State<'_, AppState>,
    agent_id: String,
    chain: Vec<FavoriteModel>,
) -> Result<GatewayFallbackChain, String> {
    let chain = clean_requested_chain(&chain)?;
    let cfg = state.snapshot_config()?;
    if let Some(updated) =
        crate::native_gateway::set_fallback_chain_native(&state, &cfg, &agent_id, &chain).await?
    {
        return Ok(updated);
    }
    store_fallback_chain(&state.gateway, &cfg, &agent_id, &chain)
        .await
        .map_err(|e| e.to_string())
}

pub async fn fetch_delegation_defaults(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<GatewayDelegationDefaults, GatewayError> {
    match gateway
        .agent_json(cfg, agent_id, Method::GET, DELEGATION_DEFAULTS_PATH, None)
        .await
    {
        Ok(raw) => Ok(parse_delegation_defaults(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(GatewayDelegationDefaults::bridge_absent()),
        Err(err) => Err(err),
    }
}

pub async fn store_delegation_defaults(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    defaults: &SubagentModelConfig,
) -> Result<GatewayDelegationDefaults, GatewayError> {
    let body = delegation_defaults_wire_body(defaults);
    match gateway
        .agent_json(cfg, agent_id, Method::PUT, DELEGATION_DEFAULTS_PATH, Some(&body))
        .await
    {
        Ok(raw) => Ok(parse_delegation_defaults(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(GatewayDelegationDefaults::bridge_absent()),
        Err(err) => Err(err),
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_agent_delegation_defaults(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<GatewayDelegationDefaults, String> {
    let cfg = state.snapshot_config()?;
    if let Some(defaults) =
        crate::native_gateway::get_delegation_defaults_native(&state, &cfg, &agent_id).await?
    {
        return Ok(defaults);
    }
    fetch_delegation_defaults(&state.gateway, &cfg, &agent_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_agent_delegation_defaults(
    state: State<'_, AppState>,
    agent_id: String,
    defaults: SubagentModelConfig,
) -> Result<GatewayDelegationDefaults, String> {
    let defaults = clean_requested_delegation_defaults(&defaults)?;
    let cfg = state.snapshot_config()?;
    if let Some(updated) =
        crate::native_gateway::set_delegation_defaults_native(&state, &cfg, &agent_id, &defaults)
            .await?
    {
        return Ok(updated);
    }
    store_delegation_defaults(&state.gateway, &cfg, &agent_id, &defaults)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_session_model_events(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
) -> Result<SessionModelEvents, String> {
    let session_id = validate_path_id("session id", &session_id)?;
    let cfg = state.snapshot_config()?;
    if let Some(events) =
        crate::native_gateway::get_model_events_native(&state, &cfg, &agent_id, &session_id)
            .await?
    {
        return Ok(events);
    }
    fetch_model_events(&state.gateway, &cfg, &agent_id, &session_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(provider: &str, model: &str) -> FavoriteModel {
        FavoriteModel {
            provider: provider.to_string(),
            model: model.to_string(),
        }
    }

    #[test]
    fn parses_the_chain_in_order_and_drops_everything_but_provider_and_model() {
        let chain = parse_chain(&json!({
            "bridge": { "version": 1, "write": true },
            "chain": [
                { "provider": "provider-beta", "model": "beta-one", "base_url": "http://127.0.0.1:9000/v1", "api_key": "never forwarded" },
                { "provider": "provider-alpha", "model": "alpha-large" },
                { "provider": "PROVIDER-BETA", "model": "Beta-One" },
                { "provider": "provider-gamma" },
                "not an entry"
            ]
        }));
        assert!(chain.bridge_available);
        assert!(chain.writable);
        assert_eq!(
            chain.chain,
            vec![model("provider-beta", "beta-one"), model("provider-alpha", "alpha-large")]
        );
        let text = serde_json::to_string(&chain).unwrap();
        assert!(!text.contains("never forwarded"));
        assert!(!text.contains("base_url"));
        assert!(text.contains("\"bridgeAvailable\":true"));
    }

    #[test]
    fn a_chain_answer_without_the_write_flag_is_read_only_and_an_empty_one_is_empty() {
        let chain = parse_chain(&json!({ "bridge": { "version": 1 }, "chain": [] }));
        assert!(chain.bridge_available);
        assert!(!chain.writable);
        assert!(chain.chain.is_empty());
        assert!(parse_chain(&json!({})).chain.is_empty());
        assert!(!GatewayFallbackChain::bridge_absent().bridge_available);
    }

    #[test]
    fn parses_switch_events_in_sequence_and_skips_malformed_ones() {
        let events = parse_model_events(&json!({
            "bridge": { "version": 1 },
            "now": 1_700_000_010.0,
            "events": [
                { "seq": 2, "at": 1_700_000_005.0, "kind": "fallback",
                  "from": { "provider": "provider-beta", "model": "beta-one" },
                  "to": { "provider": "provider-gamma", "model": "gamma-one" }, "reason": "overloaded" },
                { "seq": 1, "at": 1_700_000_002.0, "kind": "fallback",
                  "from": { "provider": "provider-alpha", "model": "alpha-large" },
                  "to": { "provider": "provider-beta", "model": "beta-one" }, "reason": "rate limited",
                  "prompt": "never forwarded" },
                { "seq": 3, "at": 1_700_000_006.0, "from": { "provider": "provider-alpha" },
                  "to": { "provider": "provider-beta", "model": "beta-one" } },
                { "at": 1.0 }
            ]
        }));
        assert!(events.bridge_available);
        assert_eq!(events.gateway_now, Some(1_700_000_010.0));
        assert_eq!(events.events.len(), 2);
        assert_eq!(events.events[0].seq, 1);
        assert_eq!(events.events[0].to, model("provider-beta", "beta-one"));
        assert_eq!(events.events[1].reason.as_deref(), Some("overloaded"));
        assert!(!serde_json::to_string(&events).unwrap().contains("never forwarded"));
    }

    #[test]
    fn the_chain_to_write_is_trimmed_deduplicated_and_capped() {
        let clean = clean_requested_chain(&[
            model(" provider-alpha ", " alpha-large "),
            model("provider-beta", "beta-one"),
            model("Provider-Alpha", "ALPHA-LARGE"),
        ])
        .unwrap();
        assert_eq!(
            clean,
            vec![model("provider-alpha", "alpha-large"), model("provider-beta", "beta-one")]
        );
        assert_eq!(clean_requested_chain(&[]).unwrap(), Vec::new());
        assert!(clean_requested_chain(&[model("provider-alpha", "")]).is_err());
        assert!(clean_requested_chain(&[model("provider-alpha", "a\nb")]).is_err());
        let long: Vec<FavoriteModel> = (0..=MAX_FALLBACK_MODELS)
            .map(|i| model("provider-alpha", &format!("alpha-{i}")))
            .collect();
        assert!(clean_requested_chain(&long).is_err());
    }

    #[test]
    fn parses_delegation_defaults_and_drops_secrets_and_half_pairs() {
        let parsed = parse_delegation_defaults(&json!({
            "api_version": 1,
            "provider": "provider-beta",
            "model": "beta-one",
            "reasoning_effort": "high",
            "writable": true,
            "api_key": "never-forwarded",
            "base_url": "https://internal.example.test/v1"
        }));
        assert!(parsed.bridge_available);
        assert!(parsed.writable);
        assert_eq!(parsed.provider.as_deref(), Some("provider-beta"));
        assert_eq!(parsed.model.as_deref(), Some("beta-one"));
        assert_eq!(parsed.reasoning_effort, Some(ReasoningEffort::High));
        let serialized = serde_json::to_string(&parsed).unwrap();
        assert!(!serialized.contains("never-forwarded"));
        assert!(!serialized.contains("base_url"));
        assert!(serialized.contains("\"bridgeAvailable\":true"));

        // Half-set provider without model drops both; unknown effort becomes None.
        let half = parse_delegation_defaults(&json!({
            "api_version": 1,
            "provider": "provider-alpha",
            "model": null,
            "reasoning_effort": "unknown-tier",
            "writable": false
        }));
        assert!(half.bridge_available);
        assert!(!half.writable);
        assert!(!half.custom_endpoint);
        assert_eq!(half.provider, None);
        assert_eq!(half.model, None);
        assert_eq!(half.reasoning_effort, None);
        assert!(!GatewayDelegationDefaults::bridge_absent().bridge_available);

        // Custom-endpoint config (flagged or model without provider) sets custom_endpoint: true.
        let custom = parse_delegation_defaults(&json!({
            "api_version": 1,
            "provider": null,
            "model": null,
            "reasoning_effort": "low",
            "writable": true,
            "custom_endpoint": true
        }));
        assert!(custom.custom_endpoint);
        assert_eq!(custom.reasoning_effort, Some(ReasoningEffort::Low));
        assert!(serde_json::to_string(&custom).unwrap().contains("\"customEndpoint\":true"));

        let model_only = parse_delegation_defaults(&json!({
            "api_version": 1,
            "provider": null,
            "model": "local-custom-model",
            "writable": true
        }));
        assert!(model_only.custom_endpoint);
        assert_eq!(model_only.model, None);
    }

    #[test]
    fn validates_and_serializes_delegation_defaults_wire_body() {
        let valid = clean_requested_delegation_defaults(&SubagentModelConfig {
            model: Some(model(" provider-alpha ", " alpha-small ")),
            reasoning_effort: Some(ReasoningEffort::Xhigh),
        })
        .unwrap();
        assert_eq!(
            delegation_defaults_wire_body(&valid),
            json!({
                "provider": "provider-alpha",
                "model": "alpha-small",
                "reasoning_effort": "xhigh"
            })
        );

        let inherit = clean_requested_delegation_defaults(&SubagentModelConfig {
            model: None,
            reasoning_effort: Some(ReasoningEffort::Low),
        })
        .unwrap();
        assert_eq!(
            delegation_defaults_wire_body(&inherit),
            json!({
                "provider": null,
                "model": null,
                "reasoning_effort": "low"
            })
        );

        assert!(clean_requested_delegation_defaults(&SubagentModelConfig {
            model: Some(model("provider-alpha", "")),
            reasoning_effort: None,
        })
        .is_err());
        assert!(clean_requested_delegation_defaults(&SubagentModelConfig {
            model: Some(model("provider-alpha", "bad\nmodel")),
            reasoning_effort: None,
        })
        .is_err());
    }
}
