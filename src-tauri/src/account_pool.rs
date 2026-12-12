//! Stock Hermes credential-pool client for Iris.
//!
//! Talks to the optional `iris-gateway-bridge` routes under `/api/iris/auth/pool`.
//! A gateway without the plugin answers 404, which is returned as `bridge_available: false`
//! rather than as an error.

use crate::config::IrisConfig;
use crate::gateway::{GatewayClient, GatewayError};
use crate::AppState;
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use crate::IrisState as State;

const ROUTE_PREFIX: &str = "/api/iris/auth/pool";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PooledAccount {
    pub id: String,
    pub label: String,
    pub auth_type: String,
    pub priority: u32,
    pub active: bool,
    /// `"ready"`, `"cooldown"`, `"exhausted"`, or `"error"`.
    pub status: String,
    pub status_detail: Option<String>,
    pub request_count: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAccountPool {
    pub provider: String,
    pub name: String,
    pub accounts: Vec<PooledAccount>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountPoolSnapshot {
    pub bridge_available: bool,
    pub agent_id: String,
    pub host_name: String,
    pub providers: Vec<ProviderAccountPool>,
}

impl AccountPoolSnapshot {
    pub fn bridge_absent(agent_id: String, host_name: String) -> Self {
        Self {
            bridge_available: false,
            agent_id,
            host_name,
            providers: Vec::new(),
        }
    }
}

fn validate_provider_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("Invalid provider identifier.".to_string());
    }
    Ok(trimmed.to_string())
}

fn parse_account(raw: &Value) -> Option<PooledAccount> {
    let id = raw.get("id")?.as_str()?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    let label = raw
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&id)
        .to_string();
    let auth_type = raw
        .get("auth_type")
        .and_then(Value::as_str)
        .unwrap_or("other")
        .to_string();
    let priority = raw.get("priority").and_then(Value::as_u64).unwrap_or(0) as u32;
    let active = raw
        .get("active")
        .and_then(Value::as_bool)
        .unwrap_or(priority == 0);
    let status = raw
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("ready")
        .to_string();
    let status_detail = raw
        .get("status_detail")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let request_count = raw.get("request_count").and_then(Value::as_u64).unwrap_or(0);
    Some(PooledAccount {
        id,
        label,
        auth_type,
        priority,
        active,
        status,
        status_detail,
        request_count,
    })
}

pub(crate) fn parse_provider(raw: &Value) -> Option<ProviderAccountPool> {
    let provider = raw.get("provider")?.as_str()?.trim().to_string();
    if provider.is_empty() {
        return None;
    }
    let name = raw
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&provider)
        .to_string();
    let accounts: Vec<PooledAccount> = raw
        .get("accounts")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_account).collect())
        .unwrap_or_default();
    if accounts.is_empty() {
        return None;
    }
    Some(ProviderAccountPool {
        provider,
        name,
        accounts,
    })
}

pub(crate) fn resolve_target_agent(cfg: &IrisConfig, agent_id: Option<&str>) -> Result<(String, String), String> {
    if let Some(id) = agent_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(agent) = cfg.agents.iter().find(|a| a.id == id) {
            let host_name = cfg
                .hosts
                .iter()
                .find(|h| h.id == agent.host_id)
                .map(|h| h.name.clone())
                .unwrap_or_else(|| agent.host_id.clone());
            return Ok((agent.id.clone(), host_name));
        }
    }
    // Fall back to the first root agent on a local host, else the first configured agent.
    let agent = cfg
        .agents
        .iter()
        .find(|a| a.profile.is_none())
        .or_else(|| cfg.agents.first())
        .ok_or_else(|| "No agents are configured.".to_string())?;
    let host_name = cfg
        .hosts
        .iter()
        .find(|h| h.id == agent.host_id)
        .map(|h| h.name.clone())
        .unwrap_or_else(|| agent.host_id.clone());
    Ok((agent.id.clone(), host_name))
}

fn is_bridge_absent(err: &GatewayError) -> bool {
    matches!(err, GatewayError::Api { status: 404 | 405, .. })
}

pub async fn fetch_account_pool(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: Option<&str>,
) -> Result<AccountPoolSnapshot, String> {
    let (resolved_id, host_name) = resolve_target_agent(cfg, agent_id)?;
    match gateway
        .agent_json(cfg, &resolved_id, Method::GET, ROUTE_PREFIX, None)
        .await
    {
        Ok(raw) => {
            let providers = raw
                .get("providers")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(parse_provider).collect())
                .unwrap_or_default();
            Ok(AccountPoolSnapshot {
                bridge_available: true,
                agent_id: resolved_id,
                host_name,
                providers,
            })
        }
        Err(err) if is_bridge_absent(&err) => {
            Ok(AccountPoolSnapshot::bridge_absent(resolved_id, host_name))
        }
        Err(err) => Err(err.to_string()),
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_account_pool(
    state: State<'_, AppState>,
    agent_id: Option<String>,
) -> Result<AccountPoolSnapshot, String> {
    let cfg = state.snapshot_config()?;
    if let Some(snap) =
        crate::native_gateway::get_account_pool_native(&state, &cfg, agent_id.as_deref()).await?
    {
        return Ok(snap);
    }
    fetch_account_pool(&state.gateway, &cfg, agent_id.as_deref()).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_account_pool_priority(
    state: State<'_, AppState>,
    agent_id: Option<String>,
    provider: String,
    credential_id: String,
) -> Result<ProviderAccountPool, String> {
    let cfg = state.snapshot_config()?;
    let (resolved_id, _) = resolve_target_agent(&cfg, agent_id.as_deref())?;
    let prov = validate_provider_id(&provider)?;
    let cred = credential_id.trim();
    if cred.is_empty() {
        return Err("Missing credential id.".to_string());
    }
    if let Some(pool) = crate::native_gateway::mutate_account_pool_native(
        &state,
        &cfg,
        agent_id.as_deref(),
        "account_pool_priority",
        json!({ "provider": prov, "id": cred }),
    )
    .await?
    {
        return Ok(pool);
    }
    let raw = state
        .gateway
        .agent_json(
            &cfg,
            &resolved_id,
            Method::POST,
            &format!("{ROUTE_PREFIX}/{prov}/priority"),
            Some(&json!({ "id": cred })),
        )
        .await
        .map_err(|e| e.to_string())?;
    parse_provider(&raw).ok_or_else(|| "Unexpected response from gateway account pool.".to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn reset_account_pool_cooldowns(
    state: State<'_, AppState>,
    agent_id: Option<String>,
    provider: String,
) -> Result<ProviderAccountPool, String> {
    let cfg = state.snapshot_config()?;
    let (resolved_id, _) = resolve_target_agent(&cfg, agent_id.as_deref())?;
    let prov = validate_provider_id(&provider)?;
    if let Some(pool) = crate::native_gateway::mutate_account_pool_native(
        &state,
        &cfg,
        agent_id.as_deref(),
        "account_pool_reset",
        json!({ "provider": prov }),
    )
    .await?
    {
        return Ok(pool);
    }
    let raw = state
        .gateway
        .agent_json(
            &cfg,
            &resolved_id,
            Method::POST,
            &format!("{ROUTE_PREFIX}/{prov}/reset"),
            Some(&json!({})),
        )
        .await
        .map_err(|e| e.to_string())?;
    parse_provider(&raw).ok_or_else(|| "Unexpected response from gateway account pool.".to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn rename_account_pool_credential(
    state: State<'_, AppState>,
    agent_id: Option<String>,
    provider: String,
    credential_id: String,
    label: String,
) -> Result<ProviderAccountPool, String> {
    let cfg = state.snapshot_config()?;
    let (resolved_id, _) = resolve_target_agent(&cfg, agent_id.as_deref())?;
    let prov = validate_provider_id(&provider)?;
    let cred = credential_id.trim();
    let cleaned_label = label.trim();
    if cred.is_empty() {
        return Err("Missing credential id.".to_string());
    }
    if cleaned_label.is_empty() {
        return Err("Account name cannot be empty.".to_string());
    }
    if let Some(pool) = crate::native_gateway::mutate_account_pool_native(
        &state,
        &cfg,
        agent_id.as_deref(),
        "account_pool_label",
        json!({ "provider": prov, "id": cred, "label": cleaned_label }),
    )
    .await?
    {
        return Ok(pool);
    }
    let raw = state
        .gateway
        .agent_json(
            &cfg,
            &resolved_id,
            Method::POST,
            &format!("{ROUTE_PREFIX}/{prov}/label"),
            Some(&json!({ "id": cred, "label": cleaned_label })),
        )
        .await
        .map_err(|e| e.to_string())?;
    parse_provider(&raw).ok_or_else(|| "Unexpected response from gateway account pool.".to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn reorder_account_pool_credentials(
    state: State<'_, AppState>,
    agent_id: Option<String>,
    provider: String,
    order: Vec<String>,
) -> Result<ProviderAccountPool, String> {
    let cfg = state.snapshot_config()?;
    let (resolved_id, _) = resolve_target_agent(&cfg, agent_id.as_deref())?;
    let prov = validate_provider_id(&provider)?;
    if order.is_empty() {
        return Err("Order list cannot be empty.".to_string());
    }
    if let Some(pool) = crate::native_gateway::mutate_account_pool_native(
        &state,
        &cfg,
        agent_id.as_deref(),
        "account_pool_order",
        json!({ "provider": prov, "order": order }),
    )
    .await?
    {
        return Ok(pool);
    }
    let raw = state
        .gateway
        .agent_json(
            &cfg,
            &resolved_id,
            Method::POST,
            &format!("{ROUTE_PREFIX}/{prov}/order"),
            Some(&json!({ "order": order })),
        )
        .await
        .map_err(|e| e.to_string())?;
    parse_provider(&raw).ok_or_else(|| "Unexpected response from gateway account pool.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_provider_pool_cleanly() {
        let raw = json!({
            "provider": "claude-subscription-directsdk-experimental",
            "name": "Claude Subscription",
            "accounts": [
                { "id": "a1", "label": "one@example.com", "auth_type": "oauth", "priority": 0, "active": true, "status": "ready", "request_count": 4 },
                { "id": "a2", "label": "two@example.com", "auth_type": "oauth", "priority": 1, "active": false, "status": "cooldown", "status_detail": "Rate limited", "request_count": 1 }
            ]
        });
        let parsed = parse_provider(&raw).unwrap();
        assert_eq!(parsed.accounts.len(), 2);
        assert!(parsed.accounts[0].active);
        assert_eq!(parsed.accounts[1].status, "cooldown");
    }

    #[test]
    fn rejects_invalid_provider_ids() {
        assert!(validate_provider_id("openai-codex").is_ok());
        assert!(validate_provider_id("../etc").is_err());
        assert!(validate_provider_id("").is_err());
    }
}
