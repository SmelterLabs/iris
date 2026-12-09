//! Native Hermes credential-pool listing, priority switching, and cooldown reset.
//!
//! Talks to the optional `iris-gateway-bridge` routes under `/api/iris/credential-pool`.
//! A gateway without the plugin (or an older bridge version) answers 404, which is returned as
//! `bridgeAvailable: false` rather than an error.
//!
//! Secrets: gateway bearer tokens are injected strictly inside `GatewayClient`. The bridge only
//! serves allow-listed credential metadata (labels, priorities, cooldowns) and never secrets.

use crate::config::IrisConfig;
use crate::gateway::{GatewayClient, GatewayError};
use crate::AppState;
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

const ROUTE_PREFIX: &str = "/api/iris/credential-pool";
const MAX_ID_LEN: usize = 120;
const MAX_PRIORITY: u32 = 1000;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelCooldown {
    pub model: String,
    pub remaining_seconds: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CredentialPoolEntry {
    pub id: String,
    pub label: String,
    pub email: Option<String>,
    pub auth_type: String,
    pub priority: u32,
    pub source: Option<String>,
    pub active: bool,
    /// `ok`, `exhausted`, or `dead`.
    pub status: String,
    pub status_text: Option<String>,
    pub model_cooldowns: Vec<ModelCooldown>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CredentialPoolProvider {
    pub id: String,
    pub name: String,
    pub strategy: String,
    pub active_id: Option<String>,
    pub credentials: Vec<CredentialPoolEntry>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CredentialPoolSnapshot {
    pub bridge_available: bool,
    pub available: bool,
    pub providers: Vec<CredentialPoolProvider>,
}

impl CredentialPoolSnapshot {
    pub fn bridge_absent() -> Self {
        Self {
            bridge_available: false,
            available: false,
            providers: Vec::new(),
        }
    }
}

fn text(val: Option<&Value>, max_len: usize) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(max_len).collect())
}

fn flag(val: Option<&Value>) -> bool {
    val.and_then(Value::as_bool).unwrap_or(false)
}

pub fn validate_path_id(kind: &str, value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_ID_LEN {
        return Err(format!("Invalid {kind} id."));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(format!("Invalid {kind} id."));
    }
    Ok(trimmed.to_string())
}

fn parse_cooldowns(raw: Option<&Value>) -> Vec<ModelCooldown> {
    raw.and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let model = text(item.get("model"), 120)?;
                    let remaining_seconds = item.get("remaining_seconds").and_then(Value::as_u64)?;
                    if remaining_seconds == 0 {
                        return None;
                    }
                    Some(ModelCooldown {
                        model,
                        remaining_seconds,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_entry(raw: &Value) -> Option<CredentialPoolEntry> {
    let id = text(raw.get("id"), MAX_ID_LEN)?;
    let label = text(raw.get("label"), 160).unwrap_or_else(|| id.clone());
    let auth_type = text(raw.get("auth_type"), 40).unwrap_or_else(|| "unknown".to_string());
    let priority = raw
        .get("priority")
        .and_then(Value::as_u64)
        .map(|v| v.min(MAX_PRIORITY as u64) as u32)
        .unwrap_or(0);
    let status = match text(raw.get("status"), 40).as_deref() {
        Some("exhausted") => "exhausted",
        Some("dead") => "dead",
        _ => "ok",
    }
    .to_string();
    Some(CredentialPoolEntry {
        id,
        label,
        email: text(raw.get("email"), 160),
        auth_type,
        priority,
        source: text(raw.get("source"), 120),
        active: flag(raw.get("active")),
        status,
        status_text: text(raw.get("status_text"), 240),
        model_cooldowns: parse_cooldowns(raw.get("model_cooldowns")),
    })
}

pub fn parse_provider(raw: &Value) -> Option<CredentialPoolProvider> {
    let id = text(raw.get("id"), MAX_ID_LEN)?.to_lowercase();
    let name = text(raw.get("name"), 160).unwrap_or_else(|| id.clone());
    let strategy = text(raw.get("strategy"), 40).unwrap_or_else(|| "fill_first".to_string());
    let active_id = text(raw.get("active_id"), MAX_ID_LEN);
    let credentials = raw
        .get("credentials")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(parse_entry).collect())
        .unwrap_or_default();
    Some(CredentialPoolProvider {
        id,
        name,
        strategy,
        active_id,
        credentials,
    })
}

pub fn parse_snapshot(raw: &Value) -> CredentialPoolSnapshot {
    let bridge = raw.get("bridge").unwrap_or(&Value::Null);
    let providers = raw
        .get("providers")
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(parse_provider).collect())
        .unwrap_or_default();
    CredentialPoolSnapshot {
        bridge_available: true,
        available: flag(bridge.get("available")),
        providers,
    }
}

fn is_bridge_absent(err: &GatewayError) -> bool {
    matches!(err, GatewayError::Api { status: 404 | 405, .. })
}

fn action_error(err: GatewayError) -> String {
    if is_bridge_absent(&err) {
        "This gateway does not expose the native credential pool route yet. Update iris-gateway-bridge on that host.".to_string()
    } else {
        err.to_string()
    }
}

pub async fn fetch_credential_pool(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<CredentialPoolSnapshot, GatewayError> {
    match gateway
        .agent_json(cfg, agent_id, Method::GET, ROUTE_PREFIX, None)
        .await
    {
        Ok(raw) => Ok(parse_snapshot(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(CredentialPoolSnapshot::bridge_absent()),
        Err(err) => Err(err),
    }
}

fn snapshot_config(state: &State<'_, AppState>) -> IrisConfig {
    state.config.read().expect("config lock").clone()
}

#[tauri::command]
pub async fn get_credential_pool(
    agent_id: String,
    state: State<'_, AppState>,
) -> Result<CredentialPoolSnapshot, String> {
    let cfg = snapshot_config(&state);
    fetch_credential_pool(&state.gateway, &cfg, &agent_id)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn set_credential_priority(
    agent_id: String,
    provider_id: String,
    credential_id: String,
    priority: u32,
    state: State<'_, AppState>,
) -> Result<CredentialPoolProvider, String> {
    let pid = validate_path_id("provider", &provider_id)?.to_lowercase();
    let cid = validate_path_id("credential", &credential_id)?;
    if priority > MAX_PRIORITY {
        return Err("Priority value is out of range.".to_string());
    }
    let cfg = snapshot_config(&state);
    let path = format!("{ROUTE_PREFIX}/{pid}/priority");
    let body = json!({ "credential_id": cid, "priority": priority });
    let raw = state
        .gateway
        .agent_json(&cfg, &agent_id, Method::POST, &path, Some(&body))
        .await
        .map_err(action_error)?;
    parse_provider(raw.get("provider").unwrap_or(&Value::Null))
        .ok_or_else(|| "The gateway returned an unexpected credential pool response.".to_string())
}

#[tauri::command]
pub async fn reset_credential_pool(
    agent_id: String,
    provider_id: String,
    credential_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<CredentialPoolProvider, String> {
    let pid = validate_path_id("provider", &provider_id)?.to_lowercase();
    let body = match credential_id {
        Some(raw) if !raw.trim().is_empty() => {
            let cid = validate_path_id("credential", &raw)?;
            json!({ "credential_id": cid })
        }
        _ => json!({}),
    };
    let cfg = snapshot_config(&state);
    let path = format!("{ROUTE_PREFIX}/{pid}/reset");
    let raw = state
        .gateway
        .agent_json(&cfg, &agent_id, Method::POST, &path, Some(&body))
        .await
        .map_err(action_error)?;
    parse_provider(raw.get("provider").unwrap_or(&Value::Null))
        .ok_or_else(|| "The gateway returned an unexpected credential pool response.".to_string())
}

#[tauri::command]
pub async fn rename_credential_label(
    agent_id: String,
    provider_id: String,
    credential_id: String,
    label: String,
    state: State<'_, AppState>,
) -> Result<CredentialPoolProvider, String> {
    let pid = validate_path_id("provider", &provider_id)?.to_lowercase();
    let cid = validate_path_id("credential", &credential_id)?;
    let cleaned = label.trim();
    if cleaned.is_empty() || cleaned.len() > 120 {
        return Err("Account label must be between 1 and 120 characters.".to_string());
    }
    let cfg = snapshot_config(&state);
    let path = format!("{ROUTE_PREFIX}/{pid}/label");
    let body = json!({ "credential_id": cid, "label": cleaned });
    let raw = state
        .gateway
        .agent_json(&cfg, &agent_id, Method::POST, &path, Some(&body))
        .await
        .map_err(action_error)?;
    parse_provider(raw.get("provider").unwrap_or(&Value::Null))
        .ok_or_else(|| "The gateway returned an unexpected credential pool response.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_snapshot_and_drops_unknown_fields() {
        let raw = json!({
            "bridge": { "version": 1, "available": true },
            "providers": [
                {
                    "id": "Provider-Alpha",
                    "name": "Provider Alpha",
                    "strategy": "fill_first",
                    "active_id": "cred-1",
                    "credentials": [
                        {
                            "id": "cred-1",
                            "label": "Work Account",
                            "auth_type": "oauth",
                            "priority": 0,
                            "source": "device_code",
                            "active": true,
                            "status": "ok",
                            "status_text": null,
                            "model_cooldowns": [],
                            "access_token": "should-be-ignored"
                        },
                        {
                            "id": "cred-2",
                            "label": "Personal Account",
                            "auth_type": "oauth",
                            "priority": 1,
                            "source": "device_code",
                            "active": false,
                            "status": "exhausted",
                            "status_text": "rate-limited (429)",
                            "model_cooldowns": [{ "model": "model-a", "remaining_seconds": 120 }]
                        }
                    ]
                }
            ]
        });

        let snap = parse_snapshot(&raw);
        assert!(snap.bridge_available);
        assert!(snap.available);
        assert_eq!(snap.providers.len(), 1);
        let p = &snap.providers[0];
        assert_eq!(p.id, "provider-alpha");
        assert_eq!(p.active_id.as_deref(), Some("cred-1"));
        assert_eq!(p.credentials.len(), 2);
        assert!(p.credentials[0].active);
        assert_eq!(p.credentials[1].status, "exhausted");
        assert_eq!(p.credentials[1].model_cooldowns.len(), 1);
        assert_eq!(p.credentials[1].model_cooldowns[0].remaining_seconds, 120);
    }

    #[test]
    fn validates_path_ids_strictly() {
        assert!(validate_path_id("provider", "openai-codex").is_ok());
        assert!(validate_path_id("provider", "claude-subscription-directsdk-experimental").is_ok());
        assert!(validate_path_id("provider", "../etc").is_err());
        assert!(validate_path_id("credential", "a/b").is_err());
        assert!(validate_path_id("credential", "").is_err());
    }
}
