//! Sessions with a turn in progress that Iris did not start, for the sidebar's working symbol.
//!
//! Served per agent by the optional `iris-gateway-bridge` route `GET /api/iris/sessions/running`.
//! The gateway's session list has no "running" flag, so without this a turn started by another
//! client or another agent's message stays invisible until the session is opened.
//!
//! Every configured agent is asked in parallel and the answers are merged into session keys
//! (`<agentId>:<sessionId>`). An agent whose gateway lacks the plugin, is offline or answers
//! with an error contributes nothing: this is a hint for the sidebar, never an error to show.

use crate::config::IrisConfig;
use crate::gateway::GatewayClient;
use crate::AppState;
use crate::IrisState as State;
use futures_util::future::join_all;
use reqwest::Method;
use serde_json::Value;

const ROUTE: &str = "/api/iris/sessions/running";
/// Ids taken from one agent's answer; the bridge caps its own list as well.
const MAX_IDS_PER_AGENT: usize = 500;
const MAX_ID_LEN: usize = 128;

/// Session ids of one bridge answer, rebuilt from an allow-list: plain non-empty strings only.
pub fn parse_running(raw: &Value) -> Vec<String> {
    let Some(items) = raw.get("session_ids").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut ids: Vec<String> = Vec::new();
    for item in items {
        let Some(id) = item.as_str().map(str::trim) else {
            continue;
        };
        if id.is_empty() || id.len() > MAX_ID_LEN || id.chars().any(char::is_control) {
            continue;
        }
        if !ids.iter().any(|known| known == id) {
            ids.push(id.to_string());
        }
        if ids.len() >= MAX_IDS_PER_AGENT {
            break;
        }
    }
    ids
}

/// Session keys (`<agentId>:<sessionId>`) with a turn in progress, across all agents.
pub async fn fetch_running_session_keys(gateway: &GatewayClient, cfg: &IrisConfig) -> Vec<String> {
    let lookups = cfg.agents.iter().map(|agent| async move {
        let ids = match gateway
            .agent_json(cfg, &agent.id, Method::GET, ROUTE, None)
            .await
        {
            Ok(raw) => parse_running(&raw),
            Err(_) => Vec::new(),
        };
        ids.into_iter()
            .map(|id| format!("{}:{}", agent.id, id))
            .collect::<Vec<String>>()
    });
    join_all(lookups).await.into_iter().flatten().collect()
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_running_sessions(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let cfg = state.snapshot_config()?;
    // Only query `:8642` for agents that are not using a local native host connection.
    let api_only_cfg = IrisConfig {
        agents: cfg
            .agents
            .iter()
            .filter(|a| !state.links.use_native_for_host(&cfg, &a.host_id))
            .cloned()
            .collect(),
        ..cfg.clone()
    };
    let mut keys = if api_only_cfg.agents.is_empty() {
        Vec::new()
    } else {
        fetch_running_session_keys(&state.gateway, &api_only_cfg).await
    };
    // Turns of a local gateway's native session connection are reported directly via `session.list(scope="live")`.
    for key in state.links.running_session_keys().await {
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    Ok(keys)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_ids_and_drops_everything_else() {
        let raw = json!({
            "bridge": {"version": 1},
            "session_ids": ["sess-1", "  sess-2  ", "", 7, null, "sess-1", "bad\nid", {"id": "x"}],
        });
        assert_eq!(parse_running(&raw), vec!["sess-1".to_string(), "sess-2".to_string()]);
    }

    #[test]
    fn an_answer_without_the_list_is_empty() {
        assert!(parse_running(&json!({})).is_empty());
        assert!(parse_running(&json!({"session_ids": "sess-1"})).is_empty());
        assert!(parse_running(&json!(null)).is_empty());
    }

    #[test]
    fn overlong_ids_are_dropped() {
        let long = "a".repeat(MAX_ID_LEN + 1);
        let raw = json!({"session_ids": [long, "ok"]});
        assert_eq!(parse_running(&raw), vec!["ok".to_string()]);
    }
}
