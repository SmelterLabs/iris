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
    ComputerUseRouteConfig, FavoriteModel, IrisConfig, ReasoningEffort, SubagentModelConfig,
    MAX_FALLBACK_MODELS, MAX_TOOL_ROUTE_SCOPES,
};
use crate::gateway::{GatewayClient, GatewayError, ModelOptionsResponse};
use crate::provider_auth::{is_bridge_absent, validate_path_id};
use crate::AppState;
use futures_util::stream::{self, StreamExt};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::IrisState as State;

const CHAIN_PATH: &str = "/api/iris/model/fallback";
const DELEGATION_DEFAULTS_PATH: &str = "/api/iris/delegation/defaults";
const TOOL_ROUTES_PATH: &str = "/api/iris/model/tool-routes";
const DEFAULT_EXIT_AFTER_NON_MATCHING_ROUNDS: u32 = 3;
/// A hand-written host chain can be longer than the chain Iris writes; it is shown, not edited.
const MAX_READ_ENTRIES: usize = 32;
const MAX_EVENTS: usize = 64;
/// Bounded per-batch concurrency for `get_agent_models_bundle` so a host group finishes in one
/// wave without flooding a single gateway.
const BUNDLE_AGENT_CONCURRENCY: usize = 8;
const MAX_BUNDLE_AGENTS: usize = 256;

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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolRouteScopeEntry {
    pub name: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolRouteAvailableScopes {
    #[serde(default)]
    pub toolsets: Vec<ToolRouteScopeEntry>,
    #[serde(default)]
    pub mcp_servers: Vec<ToolRouteScopeEntry>,
}

/// Client-safe projection of the host profile's `name: computer_use` entry in `tool_routes`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayComputerUseRoute {
    pub enabled: bool,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<ReasoningEffort>,
    #[serde(default)]
    pub toolsets: Vec<String>,
    #[serde(default)]
    pub mcp_servers: Vec<String>,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub exit_tools: Vec<String>,
    pub min_calls: u32,
    pub exit_after_non_matching_rounds: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayToolRoutes {
    /// False when the gateway does not expose the bridge plugin's tool-routes route/RPC.
    pub bridge_available: bool,
    /// False when the running Hermes core does not support `tool_routes` (`agent.tool_turn_route`).
    pub supported: bool,
    /// False when the host's configuration is managed or read-only.
    pub writable: bool,
    /// Current `name: computer_use` entry on the host profile, or `None` when not configured.
    pub computer_use: Option<GatewayComputerUseRoute>,
    /// Read-only inventory of toolsets and MCP servers discovered on this profile.
    pub available_scopes: ToolRouteAvailableScopes,
}

impl GatewayToolRoutes {
    pub fn bridge_absent() -> Self {
        Self {
            bridge_available: false,
            supported: false,
            writable: false,
            computer_use: None,
            available_scopes: ToolRouteAvailableScopes::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelSwitchEvent {
    pub seq: u64,
    /// Epoch seconds on the gateway's clock.
    pub at: f64,
    /// `"fallback"` for fallback-chain switches, or `"routed"` for temporary tool-route switches.
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    pub from: FavoriteModel,
    pub to: FavoriteModel,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub reason: Option<String>,
}

/// All read-only model/routing data Settings -> Agent models loads for one agent.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelsBundleEntry {
    pub agent_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_options_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_options_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_chain: Option<GatewayFallbackChain>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_defaults: Option<GatewayDelegationDefaults>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_routes: Option<GatewayToolRoutes>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_routing: Option<Value>,
}

/// Host-batched payload returned by `get_agent_models_bundle`. Identical `ModelOptionsResponse`
/// values across agents in the batch are stored once in `catalogs` and referenced by index;
/// any profile with distinct models or custom endpoints keeps its own catalog entry.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelsBundle {
    pub catalogs: Vec<ModelOptionsResponse>,
    pub agents: Vec<AgentModelsBundleEntry>,
}

struct RawAgentModelsBundleItem {
    agent_id: String,
    model_options: Result<ModelOptionsResponse, String>,
    fallback_chain: Option<GatewayFallbackChain>,
    delegation_defaults: Option<GatewayDelegationDefaults>,
    tool_routes: Option<GatewayToolRoutes>,
    delegation_routing: Option<Value>,
}

fn pack_agent_models_bundle(items: Vec<RawAgentModelsBundleItem>) -> AgentModelsBundle {
    let mut catalogs: Vec<ModelOptionsResponse> = Vec::new();
    let mut agents = Vec::with_capacity(items.len());
    for item in items {
        let (model_options_index, model_options_error) = match item.model_options {
            Ok(opts) => {
                let idx = if let Some(pos) = catalogs.iter().position(|existing| existing == &opts) {
                    pos
                } else {
                    catalogs.push(opts);
                    catalogs.len() - 1
                };
                (Some(idx), None)
            }
            Err(err) => (None, Some(err)),
        };
        agents.push(AgentModelsBundleEntry {
            agent_id: item.agent_id,
            model_options_index,
            model_options_error,
            fallback_chain: item.fallback_chain,
            delegation_defaults: item.delegation_defaults,
            tool_routes: item.tool_routes,
            delegation_routing: item.delegation_routing,
        });
    }
    AgentModelsBundle { catalogs, agents }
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

fn parse_string_list(raw: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in raw.and_then(Value::as_array).into_iter().flatten() {
        let Some(name) = label(Some(item)) else {
            continue;
        };
        if !out.iter().any(|existing| existing == &name) {
            out.push(name);
        }
        if out.len() >= MAX_TOOL_ROUTE_SCOPES {
            break;
        }
    }
    out
}

fn parse_scope_entries(raw: Option<&Value>) -> Vec<ToolRouteScopeEntry> {
    let mut out: Vec<ToolRouteScopeEntry> = Vec::new();
    for item in raw.and_then(Value::as_array).into_iter().flatten() {
        let (name, enabled) = if let Some(obj) = item.as_object() {
            let Some(name) = label(obj.get("name")) else {
                continue;
            };
            let enabled = obj
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            (name, enabled)
        } else if let Some(name) = label(Some(item)) {
            (name, true)
        } else {
            continue;
        };
        if !out.iter().any(|existing| existing.name == name) {
            out.push(ToolRouteScopeEntry { name, enabled });
        }
        if out.len() >= 256 {
            break;
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn parse_computer_use_entry(raw: Option<&Value>) -> Option<GatewayComputerUseRoute> {
    let obj = raw?.as_object()?;
    let raw_provider = label(obj.get("provider"));
    let raw_model = label(obj.get("model"));
    let (provider, model) = match (raw_provider, raw_model) {
        (Some(p), Some(m)) => (Some(p), Some(m)),
        _ => (None, None),
    };
    let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
    let reasoning_effort = label(obj.get("reasoning_effort"))
        .or_else(|| label(obj.get("reasoningEffort")))
        .and_then(|s| ReasoningEffort::parse(&s));
    let min_calls = obj
        .get("min_calls")
        .or_else(|| obj.get("minCalls"))
        .and_then(Value::as_u64)
        .map(|v| v.clamp(1, u32::MAX as u64) as u32)
        .unwrap_or(2);
    let exit_after_non_matching_rounds = obj
        .get("exit_after_non_matching_rounds")
        .or_else(|| obj.get("exitAfterNonMatchingRounds"))
        .and_then(Value::as_u64)
        .map(|v| v.min(50) as u32)
        .unwrap_or(DEFAULT_EXIT_AFTER_NON_MATCHING_ROUNDS);
    Some(GatewayComputerUseRoute {
        enabled,
        provider,
        model,
        reasoning_effort,
        toolsets: parse_string_list(obj.get("toolsets")),
        mcp_servers: parse_string_list(
            obj.get("mcp_servers").or_else(|| obj.get("mcpServers")),
        ),
        tools: parse_string_list(obj.get("tools")),
        exit_tools: parse_string_list(obj.get("exit_tools").or_else(|| obj.get("exitTools"))),
        min_calls,
        exit_after_non_matching_rounds,
    })
}

pub fn parse_tool_routes(raw: &Value) -> GatewayToolRoutes {
    let supported = raw
        .get("supported")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let writable = raw
        .get("writable")
        .and_then(Value::as_bool)
        .or_else(|| raw.get("bridge").and_then(|b| b.get("write")).and_then(Value::as_bool))
        .unwrap_or(false);
    let computer_use = parse_computer_use_entry(
        raw.get("computer_use").or_else(|| raw.get("computerUse")),
    );
    let scopes_obj = raw
        .get("available_scopes")
        .or_else(|| raw.get("availableScopes"));
    let available_scopes = ToolRouteAvailableScopes {
        toolsets: parse_scope_entries(scopes_obj.and_then(|s| s.get("toolsets"))),
        mcp_servers: parse_scope_entries(
            scopes_obj
                .and_then(|s| s.get("mcp_servers").or_else(|| s.get("mcpServers"))),
        ),
    };
    GatewayToolRoutes {
        bridge_available: true,
        supported,
        writable,
        computer_use,
        available_scopes,
    }
}

fn clean_requested_scope_list(items: &[String], field: &str) -> Result<Vec<String>, String> {
    let bad = |s: &str| s.len() > 200 || s.chars().any(char::is_control);
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if bad(trimmed) {
            return Err(format!("Invalid entry in '{field}'."));
        }
        if !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    if out.len() > MAX_TOOL_ROUTE_SCOPES {
        return Err(format!(
            "'{field}' holds at most {MAX_TOOL_ROUTE_SCOPES} entries."
        ));
    }
    Ok(out)
}

/// Validate a computer-use route payload before sending it to a gateway.
/// Returns `Ok(None)` when the route should be removed from Hermes `tool_routes`.
pub fn clean_requested_computer_use_route(
    route: Option<&ComputerUseRouteConfig>,
) -> Result<Option<ComputerUseRouteConfig>, String> {
    let Some(route) = route else {
        return Ok(None);
    };
    let bad = |s: &str| s.is_empty() || s.len() > 200 || s.chars().any(char::is_control);
    let model = match &route.model {
        None => None,
        Some(entry) => {
            let provider = entry.provider.trim();
            let model = entry.model.trim();
            if bad(provider) || bad(model) {
                return Err("Invalid computer-use model.".to_string());
            }
            Some(FavoriteModel {
                provider: provider.to_string(),
                model: model.to_string(),
            })
        }
    };
    if route.enabled && model.is_none() {
        return Err("Choose a model before enabling computer-use routing.".to_string());
    }
    let mcp_servers = clean_requested_scope_list(&route.mcp_servers, "mcp_servers")?;
    let extra_tools = clean_requested_scope_list(&route.extra_tools, "tools")?;
    let exit_tools = clean_requested_scope_list(&route.exit_tools, "exit_tools")?;
    if !route.enabled && model.is_none() {
        return Ok(None);
    }
    Ok(Some(ComputerUseRouteConfig {
        enabled: route.enabled,
        model,
        reasoning_effort: route.reasoning_effort,
        include_builtin_tools: route.include_builtin_tools,
        mcp_servers,
        extra_tools,
        exit_tools,
        activation: route.activation,
    }))
}

pub fn tool_routes_wire_body(route: Option<&ComputerUseRouteConfig>) -> Value {
    let Some(route) = route else {
        return json!({ "computer_use": null });
    };
    // Omit `toolsets` and `exit_after_non_matching_rounds` so the bridge preserves
    // hand-edited values in config.yaml (`include_builtin_tools` toggles only the
    // built-in computer-use toolsets while keeping custom subsets/extras intact).
    json!({
        "computer_use": {
            "enabled": route.enabled,
            "provider": route.model.as_ref().map(|m| m.provider.as_str()),
            "model": route.model.as_ref().map(|m| m.model.as_str()),
            "reasoning_effort": route.reasoning_effort.map(|e| e.as_str()),
            "include_builtin_tools": route.include_builtin_tools,
            "mcp_servers": route.mcp_servers,
            "tools": route.extra_tools,
            "exit_tools": route.exit_tools,
            "min_calls": route.activation.min_calls(),
        }
    })
}

pub fn parse_model_events(raw: &Value) -> SessionModelEvents {
    let mut events: Vec<ModelSwitchEvent> = raw
        .get("events")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let kind = match label(entry.get("kind")).as_deref() {
                Some("routed") | Some("tool_route") | Some("model_route") => "routed".to_string(),
                _ => "fallback".to_string(),
            };
            let effort = label(entry.get("effort"))
                .or_else(|| label(entry.get("reasoning_effort")))
                .or_else(|| entry.get("to").and_then(|t| label(t.get("reasoning_effort"))));
            Some(ModelSwitchEvent {
                seq: number(entry.get("seq"))? as u64,
                at: number(entry.get("at"))?,
                kind,
                route: label(entry.get("route")),
                action: label(entry.get("action")),
                from: parse_model(entry.get("from"))?,
                to: parse_model(entry.get("to"))?,
                effort,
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

async fn read_model_options_for_agent(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<ModelOptionsResponse, String> {
    if let Some(opts) =
        crate::native_gateway::get_model_options_native(state, cfg, agent_id, false).await?
    {
        return Ok(opts);
    }
    state
        .gateway
        .get_model_options(cfg, agent_id)
        .await
        .map_err(|e| e.to_string())
}

async fn read_fallback_chain_for_agent(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<GatewayFallbackChain, String> {
    if let Some(chain) =
        crate::native_gateway::get_fallback_chain_native(state, cfg, agent_id).await?
    {
        return Ok(chain);
    }
    fetch_fallback_chain(&state.gateway, cfg, agent_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_agent_fallback_chain(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<GatewayFallbackChain, String> {
    let cfg = state.snapshot_config()?;
    read_fallback_chain_for_agent(&state, &cfg, &agent_id).await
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

async fn read_delegation_defaults_for_agent(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<GatewayDelegationDefaults, String> {
    if let Some(defaults) =
        crate::native_gateway::get_delegation_defaults_native(state, cfg, agent_id).await?
    {
        return Ok(defaults);
    }
    fetch_delegation_defaults(&state.gateway, cfg, agent_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_agent_delegation_defaults(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<GatewayDelegationDefaults, String> {
    let cfg = state.snapshot_config()?;
    read_delegation_defaults_for_agent(&state, &cfg, &agent_id).await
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

pub async fn fetch_tool_routes(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<GatewayToolRoutes, GatewayError> {
    match gateway
        .agent_json(cfg, agent_id, Method::GET, TOOL_ROUTES_PATH, None)
        .await
    {
        Ok(raw) => Ok(parse_tool_routes(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(GatewayToolRoutes::bridge_absent()),
        Err(err) => Err(err),
    }
}

pub async fn store_tool_routes(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    computer_use: Option<&ComputerUseRouteConfig>,
) -> Result<GatewayToolRoutes, GatewayError> {
    let body = tool_routes_wire_body(computer_use);
    match gateway
        .agent_json(cfg, agent_id, Method::PUT, TOOL_ROUTES_PATH, Some(&body))
        .await
    {
        Ok(raw) => Ok(parse_tool_routes(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(GatewayToolRoutes::bridge_absent()),
        Err(err) => Err(err),
    }
}

async fn read_tool_routes_for_agent(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<GatewayToolRoutes, String> {
    if let Some(routes) =
        crate::native_gateway::get_tool_routes_native(state, cfg, agent_id).await?
    {
        return Ok(routes);
    }
    fetch_tool_routes(&state.gateway, cfg, agent_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_agent_tool_routes(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<GatewayToolRoutes, String> {
    let cfg = state.snapshot_config()?;
    read_tool_routes_for_agent(&state, &cfg, &agent_id).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_agent_tool_routes(
    state: State<'_, AppState>,
    agent_id: String,
    computer_use: Option<ComputerUseRouteConfig>,
) -> Result<GatewayToolRoutes, String> {
    let cleaned = clean_requested_computer_use_route(computer_use.as_ref())?;
    let cfg = state.snapshot_config()?;
    if let Some(updated) = crate::native_gateway::set_tool_routes_native(
        &state,
        &cfg,
        &agent_id,
        cleaned.as_ref(),
    )
    .await?
    {
        return Ok(updated);
    }
    store_tool_routes(&state.gateway, &cfg, &agent_id, cleaned.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// Load all Settings -> Agent models read-only state for a batch of agents (typically one host)
/// in a single IPC round-trip with bounded concurrency, preserving per-profile isolation.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_agent_models_bundle(
    state: State<'_, AppState>,
    agent_ids: Vec<String>,
) -> Result<AgentModelsBundle, String> {
    let mut unique_ids: Vec<String> = Vec::with_capacity(agent_ids.len());
    for raw in agent_ids {
        let id = raw.trim();
        if id.is_empty() || unique_ids.iter().any(|existing| existing == id) {
            continue;
        }
        unique_ids.push(id.to_string());
        if unique_ids.len() >= MAX_BUNDLE_AGENTS {
            break;
        }
    }
    if unique_ids.is_empty() {
        return Ok(AgentModelsBundle {
            catalogs: Vec::new(),
            agents: Vec::new(),
        });
    }
    let cfg = state.snapshot_config()?;
    let state_ref = &*state;
    let cfg_ref = &cfg;
    let mut indexed: Vec<(usize, RawAgentModelsBundleItem)> =
        stream::iter(unique_ids.into_iter().enumerate())
            .map(|(idx, agent_id)| async move {
                let (model_options, fallback_chain, delegation_defaults, tool_routes, delegation_routing) =
                    tokio::join!(
                        read_model_options_for_agent(state_ref, cfg_ref, &agent_id),
                        read_fallback_chain_for_agent(state_ref, cfg_ref, &agent_id),
                        read_delegation_defaults_for_agent(state_ref, cfg_ref, &agent_id),
                        read_tool_routes_for_agent(state_ref, cfg_ref, &agent_id),
                        crate::native_gateway::get_delegation_routing_native(
                            state_ref, cfg_ref, &agent_id,
                        ),
                    );
                (
                    idx,
                    RawAgentModelsBundleItem {
                        agent_id,
                        model_options,
                        fallback_chain: fallback_chain.ok(),
                        delegation_defaults: delegation_defaults.ok(),
                        tool_routes: tool_routes.ok(),
                        delegation_routing: delegation_routing.ok(),
                    },
                )
            })
            .buffer_unordered(BUNDLE_AGENT_CONCURRENCY)
            .collect()
            .await;
    indexed.sort_by_key(|(idx, _)| *idx);
    Ok(pack_agent_models_bundle(
        indexed.into_iter().map(|(_, item)| item).collect(),
    ))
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

    #[test]
    fn parses_tool_routes_and_drops_secrets_from_route_and_scopes() {
        let parsed = parse_tool_routes(&json!({
            "api_version": 1,
            "supported": true,
            "writable": true,
            "computer_use": {
                "name": "computer_use",
                "enabled": true,
                "provider": "provider-beta",
                "model": "beta-gui",
                "reasoning_effort": "medium",
                "toolsets": ["browser", "computer_use", "browser"],
                "mcp_servers": ["workstation"],
                "tools": ["remote_click"],
                "exit_tools": ["release_workstation"],
                "min_calls": 2,
                "exit_after_non_matching_rounds": 3,
                "api_key": "never-forwarded",
                "base_url": "https://private.example.test/v1"
            },
            "available_scopes": {
                "toolsets": [
                    { "name": "computer_use", "enabled": true },
                    { "name": "browser", "enabled": true, "secret": "drop-me" }
                ],
                "mcp_servers": [
                    { "name": "workstation", "enabled": true, "url": "https://mcp.example.test", "headers": { "Authorization": "Bearer nope" } },
                    { "name": "docs", "enabled": false }
                ]
            }
        }));
        assert!(parsed.bridge_available);
        assert!(parsed.supported);
        assert!(parsed.writable);
        let cu = parsed.computer_use.as_ref().expect("computer_use");
        assert!(cu.enabled);
        assert_eq!(cu.provider.as_deref(), Some("provider-beta"));
        assert_eq!(cu.model.as_deref(), Some("beta-gui"));
        assert_eq!(cu.reasoning_effort, Some(ReasoningEffort::Medium));
        assert_eq!(cu.toolsets, vec!["browser", "computer_use"]);
        assert_eq!(cu.mcp_servers, vec!["workstation"]);
        assert_eq!(cu.tools, vec!["remote_click"]);
        assert_eq!(cu.exit_tools, vec!["release_workstation"]);
        assert_eq!(cu.min_calls, 2);
        assert_eq!(cu.exit_after_non_matching_rounds, 3);
        assert_eq!(
            parsed.available_scopes.toolsets,
            vec![
                ToolRouteScopeEntry { name: "browser".to_string(), enabled: true },
                ToolRouteScopeEntry { name: "computer_use".to_string(), enabled: true },
            ]
        );
        assert_eq!(
            parsed.available_scopes.mcp_servers,
            vec![
                ToolRouteScopeEntry { name: "docs".to_string(), enabled: false },
                ToolRouteScopeEntry { name: "workstation".to_string(), enabled: true },
            ]
        );
        let serialized = serde_json::to_string(&parsed).unwrap();
        assert!(!serialized.contains("never-forwarded"));
        assert!(!serialized.contains("private.example.test"));
        assert!(!serialized.contains("Bearer nope"));
        assert!(!serialized.contains("drop-me"));

        let absent = GatewayToolRoutes::bridge_absent();
        assert!(!absent.bridge_available);
        assert!(!absent.supported);
        assert!(!absent.writable);
        assert!(absent.computer_use.is_none());
    }

    #[test]
    fn validates_and_serializes_tool_routes_wire_body() {
        use crate::config::ComputerUseActivation;

        let req = ComputerUseRouteConfig {
            enabled: true,
            model: Some(model(" provider-beta ", " beta-gui ")),
            reasoning_effort: Some(ReasoningEffort::Low),
            include_builtin_tools: true,
            mcp_servers: vec![" workstation ".to_string(), "workstation".to_string()],
            extra_tools: vec!["remote_click".to_string()],
            exit_tools: vec!["release_workstation".to_string()],
            activation: ComputerUseActivation::Immediate,
        };
        let cleaned = clean_requested_computer_use_route(Some(&req))
            .unwrap()
            .expect("cleaned route");
        assert_eq!(
            tool_routes_wire_body(Some(&cleaned)),
            json!({
                "computer_use": {
                    "enabled": true,
                    "provider": "provider-beta",
                    "model": "beta-gui",
                    "reasoning_effort": "low",
                    "include_builtin_tools": true,
                    "mcp_servers": ["workstation"],
                    "tools": ["remote_click"],
                    "exit_tools": ["release_workstation"],
                    "min_calls": 1,
                }
            })
        );

        // Clearing route sends null.
        assert_eq!(
            tool_routes_wire_body(clean_requested_computer_use_route(None).unwrap().as_ref()),
            json!({ "computer_use": null })
        );

        // Enabled without model is rejected.
        assert!(clean_requested_computer_use_route(Some(&ComputerUseRouteConfig {
            enabled: true,
            model: None,
            ..ComputerUseRouteConfig::default()
        }))
        .is_err());

        // Control chars in scope lists are rejected.
        assert!(clean_requested_computer_use_route(Some(&ComputerUseRouteConfig {
            enabled: true,
            model: Some(model("provider-beta", "beta-gui")),
            mcp_servers: vec!["bad\nserver".to_string()],
            ..ComputerUseRouteConfig::default()
        }))
        .is_err());
    }

    #[test]
    fn parses_routed_model_events_distinct_from_fallback_events() {
        let events = parse_model_events(&json!({
            "bridge": { "version": 1 },
            "now": 1_700_000_020.0,
            "events": [
                {
                    "seq": 1,
                    "at": 1_700_000_010.0,
                    "kind": "routed",
                    "route": "computer_use",
                    "action": "activated",
                    "from": { "provider": "provider-alpha", "model": "alpha-large" },
                    "to": { "provider": "provider-beta", "model": "beta-gui" },
                    "effort": "medium",
                    "reason": "computer_use"
                },
                {
                    "seq": 2,
                    "at": 1_700_000_015.0,
                    "kind": "fallback",
                    "from": { "provider": "provider-alpha", "model": "alpha-large" },
                    "to": { "provider": "provider-gamma", "model": "gamma-one" },
                    "reason": "rate limited"
                }
            ]
        }));
        assert_eq!(events.events.len(), 2);
        assert_eq!(events.events[0].kind, "routed");
        assert_eq!(events.events[0].route.as_deref(), Some("computer_use"));
        assert_eq!(events.events[0].action.as_deref(), Some("activated"));
        assert_eq!(events.events[0].effort.as_deref(), Some("medium"));
        assert_eq!(events.events[0].reason.as_deref(), Some("computer_use"));
        assert_eq!(events.events[1].kind, "fallback");
        assert_eq!(events.events[1].route, None);
        assert_eq!(events.events[1].action, None);
        assert_eq!(events.events[1].effort, None);
    }

    fn sample_options(model: &str, provider_slug: &str, models: &[&str]) -> ModelOptionsResponse {
        ModelOptionsResponse {
            model: Some(model.to_string()),
            provider: Some(provider_slug.to_string()),
            providers: vec![crate::gateway::ModelProviderOption {
                slug: provider_slug.to_string(),
                name: provider_slug.to_string(),
                api_url: None,
                aliases: vec![],
                is_current: true,
                is_user_defined: false,
                authenticated: Some(true),
                models: models.iter().map(|m| (*m).to_string()).collect(),
                featured_models: vec![],
                capabilities: None,
                auth_type: None,
                key_env: None,
                warning: None,
                total_models: Some(models.len() as u64),
            }],
        }
    }

    #[test]
    fn pack_bundle_deduplicates_identical_catalogs_and_keeps_distinct_profiles_isolated() {
        let shared = sample_options("alpha-small", "provider-alpha", &["alpha-small", "alpha-large"]);
        let distinct = sample_options("beta-one", "provider-beta", &["beta-one"]);
        let bundle = pack_agent_models_bundle(vec![
            RawAgentModelsBundleItem {
                agent_id: "agent-a".to_string(),
                model_options: Ok(shared.clone()),
                fallback_chain: Some(GatewayFallbackChain {
                    bridge_available: true,
                    writable: true,
                    chain: vec![],
                }),
                delegation_defaults: None,
                tool_routes: None,
                delegation_routing: None,
            },
            RawAgentModelsBundleItem {
                agent_id: "agent-b".to_string(),
                model_options: Ok(shared.clone()),
                fallback_chain: None,
                delegation_defaults: None,
                tool_routes: None,
                delegation_routing: None,
            },
            RawAgentModelsBundleItem {
                agent_id: "agent-c".to_string(),
                model_options: Ok(distinct.clone()),
                fallback_chain: None,
                delegation_defaults: None,
                tool_routes: None,
                delegation_routing: None,
            },
            RawAgentModelsBundleItem {
                agent_id: "agent-offline".to_string(),
                model_options: Err("Gateway is offline.".to_string()),
                fallback_chain: None,
                delegation_defaults: None,
                tool_routes: None,
                delegation_routing: None,
            },
        ]);

        assert_eq!(bundle.catalogs.len(), 2);
        assert_eq!(bundle.catalogs[0], shared);
        assert_eq!(bundle.catalogs[1], distinct);
        assert_eq!(bundle.agents.len(), 4);
        assert_eq!(bundle.agents[0].agent_id, "agent-a");
        assert_eq!(bundle.agents[0].model_options_index, Some(0));
        assert_eq!(bundle.agents[0].model_options_error, None);
        assert!(bundle.agents[0].fallback_chain.is_some());
        assert_eq!(bundle.agents[1].agent_id, "agent-b");
        assert_eq!(bundle.agents[1].model_options_index, Some(0));
        assert_eq!(bundle.agents[2].agent_id, "agent-c");
        assert_eq!(bundle.agents[2].model_options_index, Some(1));
        assert_eq!(bundle.agents[3].agent_id, "agent-offline");
        assert_eq!(bundle.agents[3].model_options_index, None);
        assert_eq!(
            bundle.agents[3].model_options_error.as_deref(),
            Some("Gateway is offline.")
        );
    }
}
