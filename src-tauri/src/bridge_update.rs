//! In-app update orchestration for a gateway host's `iris-gateway-bridge` plugin.
//!
//! Built as one reusable operation that both **Settings -> Hosts & gateways** (updating a single
//! host on demand) and Iris's own updater (updating other gateways together with Iris) can call.
//!
//! Security boundary:
//! - Iris NEVER sends code, URLs, paths, commands, file contents, or commit IDs to a gateway.
//! - The request to the gateway carries ONLY `{ "channel": "stable" | "main", "interrupt": bool }`.
//! - The gateway's own bridge plugin fetches and cryptographically verifies the package over HTTPS
//!   from the hardcoded official GitHub repository, swaps files only inside `iris-gateway-bridge/`,
//!   restarts the gateway in a detached worker, verifies health, and automatically restores the
//!   previous copy if health fails.

use crate::background_tasks;
use crate::bridge_plugin::{
    parse_update_job_state, BridgePluginState, BridgeUpdateJobState, BundledBridgePlugin,
    HostBridgePluginStatus,
};
use crate::config::IrisConfig;
use crate::gateway::GatewayError;
use crate::native_gateway::{
    bridge_method, enrich_host_health_with_bridge, host_health_native, is_method_not_found,
    map_native_err,
};
use crate::running_sessions;
use crate::AppState;
use crate::IrisState as State;
use futures_util::future::join_all;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

const UPDATE_ROUTE: &str = "/api/iris/bridge/update";
const UPDATE_INTERRUPT_ROUTE: &str = "/api/iris/bridge/update/interrupt";

const STATUS_TIMEOUT: Duration = Duration::from_secs(10);
/// Starting an update downloads and verifies the archive on the gateway before spawning the worker.
const START_TIMEOUT: Duration = Duration::from_secs(60);

const OLD_PLUGIN_MESSAGE: &str = "This gateway's bridge plugin is too old to update itself. Update it once manually on that host first.";

/// A running chat on the target host that would be interrupted by an immediate gateway restart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeRunningChat {
    pub agent_id: String,
    pub agent_name: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

/// A running or paused background task on the target host that would be interrupted by a restart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeRunningTask {
    pub agent_id: String,
    pub agent_name: String,
    pub task_id: String,
    pub label: String,
    pub state: String,
}

/// Pre-flight snapshot shown in the confirmation dialog before updating one gateway host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeUpdatePlan {
    pub host_id: String,
    pub host_name: String,
    pub channel: String,
    pub online: bool,
    pub bridge_state: BridgePluginState,
    pub from_version: Option<String>,
    pub to_version: String,
    #[serde(default)]
    pub fingerprint_mismatch: bool,
    #[serde(default)]
    pub behind_agents: Vec<String>,
    pub self_update_supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub self_update_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_state: Option<BridgeUpdateJobState>,
    #[serde(default)]
    pub running_chats: Vec<BridgeRunningChat>,
    #[serde(default)]
    pub running_tasks: Vec<BridgeRunningTask>,
    #[serde(default)]
    pub active_runs: u64,
}

/// Answer from starting, interrupting, or polling a host's bridge self-update job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeUpdateResponse {
    pub host_id: String,
    pub supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default)]
    pub already_up_to_date: bool,
    #[serde(default)]
    pub already_in_progress: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update: Option<BridgeUpdateJobState>,
}

/// Validate the requested channel strictly: only `"stable"` or `"main"` is ever sent to a gateway.
pub fn validate_channel(raw: Option<&str>, fallback: &str) -> Result<&'static str, String> {
    let candidate = match raw {
        Some(v) => v.trim(),
        None => fallback.trim(),
    };
    if candidate.eq_ignore_ascii_case("stable") {
        Ok("stable")
    } else if candidate.eq_ignore_ascii_case("main") {
        Ok("main")
    } else {
        Err("Update channel must be 'stable' or 'main'.".to_string())
    }
}

fn parse_update_response(host_id: &str, raw: &Value) -> BridgeUpdateResponse {
    let supported = raw
        .get("supported")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let reason = raw
        .get("reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let already_up_to_date = raw
        .get("already_up_to_date")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let already_in_progress = raw
        .get("already_in_progress")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let update = raw
        .get("update")
        .and_then(parse_update_job_state)
        .filter(|st| st.status != "idle" || already_up_to_date);
    BridgeUpdateResponse {
        host_id: host_id.to_string(),
        supported,
        reason,
        already_up_to_date,
        already_in_progress,
        update,
    }
}

fn map_gateway_update_error(err: GatewayError) -> String {
    match err {
        GatewayError::Api { status, .. } if matches!(status, 404 | 405 | 501) => {
            OLD_PLUGIN_MESSAGE.to_string()
        }
        GatewayError::Api { status: 401 | 403, message } => {
            format!("Gateway rejected the API key: {message}")
        }
        GatewayError::Api { message, .. } => message,
        other => other.to_string(),
    }
}

async fn call_bridge_update_endpoint(
    state: &AppState,
    cfg: &IrisConfig,
    host_id: &str,
    rpc_name: &str,
    http_method: Method,
    http_path: &str,
    payload: Value,
    timeout: Duration,
) -> Result<Value, String> {
    if !cfg.hosts.iter().any(|h| h.id == host_id) {
        return Err(format!("unknown host id '{host_id}'"));
    }

    if let Some(host_link) = state.links.host_link(cfg, host_id) {
        return match host_link
            .rpc_call(None, &bridge_method(rpc_name), payload, timeout)
            .await
        {
            Ok(val) => Ok(val),
            Err(err) if is_method_not_found(&err) => Err(OLD_PLUGIN_MESSAGE.to_string()),
            Err(err) => Err(map_native_err(err)),
        };
    }

    let body_opt = if http_method == Method::GET {
        None
    } else {
        Some(&payload)
    };
    state
        .gateway
        .host_bridge_json(cfg, host_id, http_method, http_path, body_opt, timeout)
        .await
        .map_err(map_gateway_update_error)
}

/// Inspect one gateway host before showing the update confirmation: gathers live bridge plugin
/// state, running chats, and running background tasks on that host.
pub async fn inspect_host_bridge_update_inner(
    state: &AppState,
    cfg: &IrisConfig,
    host_id: &str,
) -> Result<BridgeUpdatePlan, String> {
    let host = cfg
        .hosts
        .iter()
        .find(|h| h.id == host_id)
        .ok_or_else(|| format!("unknown host id '{host_id}'"))?;

    let mut health = if let Some(native) = host_health_native(state, cfg, host_id).await {
        native
    } else {
        state.gateway.host_health(cfg, host_id).await
    };
    enrich_host_health_with_bridge(state, cfg, &mut health).await;

    let bundled = BundledBridgePlugin::compiled();
    let bridge: HostBridgePluginStatus = health
        .bridge_plugin
        .clone()
        .unwrap_or_else(|| HostBridgePluginStatus::unknown(&bundled));

    let host_agents: Vec<&crate::config::AgentConfig> = cfg
        .agents
        .iter()
        .filter(|a| a.host_id == host_id)
        .collect();
    let agent_names: HashMap<&str, &str> = host_agents
        .iter()
        .map(|a| (a.id.as_str(), a.name.as_str()))
        .collect();

    // Session titles from cache (best-effort; never stalls inspection).
    let mut cached_titles: HashMap<(String, String), String> = HashMap::new();
    if let Some(sessions) = state.session_cache.get_host(host_id) {
        for s in sessions {
            let title = s.title.trim();
            if !title.is_empty() {
                cached_titles.insert((s.agent_id, s.id), title.to_string());
            }
        }
    }

    // Collect running chats on this host (native WS + legacy HTTP bridge).
    let mut running_keys: Vec<String> = Vec::new();
    if health.online {
        if host.uses_legacy_http_api() {
            let host_only_cfg = IrisConfig {
                agents: host_agents.iter().map(|a| (*a).clone()).collect(),
                ..cfg.clone()
            };
            if !host_only_cfg.agents.is_empty() {
                running_keys.extend(
                    running_sessions::fetch_running_session_keys(&state.gateway, &host_only_cfg)
                        .await,
                );
            }
        } else {
            for key in state.links.running_session_keys().await {
                if let Some((aid, _)) = key.split_once(':') {
                    if agent_names.contains_key(aid) {
                        running_keys.push(key);
                    }
                }
            }
        }
    }

    let mut seen_chats: HashSet<(String, String)> = HashSet::new();
    let mut running_chats: Vec<BridgeRunningChat> = Vec::new();
    for key in running_keys {
        let Some((aid, sid)) = key.split_once(':') else {
            continue;
        };
        let Some(&agent_name) = agent_names.get(aid) else {
            continue;
        };
        if !seen_chats.insert((aid.to_string(), sid.to_string())) {
            continue;
        }
        let title = cached_titles.get(&(aid.to_string(), sid.to_string())).cloned();
        running_chats.push(BridgeRunningChat {
            agent_id: aid.to_string(),
            agent_name: agent_name.to_string(),
            session_id: sid.to_string(),
            title,
        });
    }
    running_chats.sort_by(|a, b| {
        a.agent_name
            .cmp(&b.agent_name)
            .then_with(|| a.session_id.cmp(&b.session_id))
    });

    // Collect running/paused background tasks for every configured agent on this host.
    let mut running_tasks: Vec<BridgeRunningTask> = Vec::new();
    if health.online && !host_agents.is_empty() {
        let futs = host_agents.iter().map(|agent| {
            let aid = agent.id.clone();
            let aname = agent.name.clone();
            async move {
                let tasks = background_tasks::list_running_for_restart(
                    &state.links,
                    cfg,
                    agent,
                    host,
                )
                .await
                .unwrap_or_default();
                (aid, aname, tasks)
            }
        });
        for (aid, aname, tasks) in join_all(futs).await {
            for task in tasks {
                let Some(task_id) = task
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let label = task
                    .get("label")
                    .or_else(|| task.get("command"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(task_id)
                    .to_string();
                let task_state = task
                    .get("status")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("running")
                    .to_string();
                running_tasks.push(BridgeRunningTask {
                    agent_id: aid.clone(),
                    agent_name: aname.clone(),
                    task_id: task_id.to_string(),
                    label,
                    state: task_state,
                });
            }
        }
        running_tasks.sort_by(|a, b| {
            a.agent_name
                .cmp(&b.agent_name)
                .then_with(|| a.task_id.cmp(&b.task_id))
        });
    }

    // Count active SSE streams owned by Iris for agents on this host as an extra lower bound.
    let active_streams_for_host = state
        .active_streams
        .lock()
        .map(|guard| {
            guard
                .keys()
                .filter(|k| {
                    k.split_once(':')
                        .is_some_and(|(aid, _)| agent_names.contains_key(aid))
                })
                .count() as u64
        })
        .unwrap_or(0);
    let active_runs = health
        .active_runs
        .max(active_streams_for_host)
        .max(running_chats.len() as u64);

    let channel = validate_channel(None, &cfg.ui.update_channel)
        .unwrap_or("stable")
        .to_string();

    Ok(BridgeUpdatePlan {
        host_id: host.id.clone(),
        host_name: host.name.clone(),
        channel,
        online: health.online,
        bridge_state: bridge.state,
        from_version: bridge.version,
        to_version: bridge.expected_version,
        fingerprint_mismatch: bridge.fingerprint_mismatch,
        behind_agents: bridge.behind_agents,
        self_update_supported: bridge.self_update_supported,
        self_update_reason: bridge.self_update_reason,
        update_state: bridge.update_state,
        running_chats,
        running_tasks,
        active_runs,
    })
}

/// Start a verified bridge plugin self-update on `host_id`.
///
/// Sends ONLY `{ "channel": "stable" | "main", "interrupt": bool }` to the gateway.
/// Default `interrupt` is `false` (waits until no live sessions are running).
pub async fn start_host_bridge_update_inner(
    state: &AppState,
    cfg: &IrisConfig,
    host_id: &str,
    channel: Option<&str>,
    interrupt: bool,
) -> Result<BridgeUpdateResponse, String> {
    let valid_channel = validate_channel(channel, &cfg.ui.update_channel)?;
    let payload = json!({
        "channel": valid_channel,
        "interrupt": interrupt,
    });
    let raw = call_bridge_update_endpoint(
        state,
        cfg,
        host_id,
        "bridge_update_start",
        Method::POST,
        UPDATE_ROUTE,
        payload,
        START_TIMEOUT,
    )
    .await?;
    Ok(parse_update_response(host_id, &raw))
}

/// Explicitly interrupt live chats for a bridge update that is currently waiting for idle.
pub async fn interrupt_host_bridge_update_inner(
    state: &AppState,
    cfg: &IrisConfig,
    host_id: &str,
) -> Result<BridgeUpdateResponse, String> {
    let raw = call_bridge_update_endpoint(
        state,
        cfg,
        host_id,
        "bridge_update_interrupt",
        Method::POST,
        UPDATE_INTERRUPT_ROUTE,
        json!({}),
        STATUS_TIMEOUT,
    )
    .await?;
    Ok(parse_update_response(host_id, &raw))
}

/// Read the durable bridge self-update job state from `host_id`.
pub async fn get_host_bridge_update_status_inner(
    state: &AppState,
    cfg: &IrisConfig,
    host_id: &str,
) -> Result<BridgeUpdateResponse, String> {
    let raw = call_bridge_update_endpoint(
        state,
        cfg,
        host_id,
        "bridge_update_status",
        Method::GET,
        UPDATE_ROUTE,
        json!({}),
        STATUS_TIMEOUT,
    )
    .await?;
    Ok(parse_update_response(host_id, &raw))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn inspect_host_bridge_update(
    state: State<'_, AppState>,
    host_id: String,
) -> Result<BridgeUpdatePlan, String> {
    let cfg = state.snapshot_config()?;
    inspect_host_bridge_update_inner(&state, &cfg, &host_id).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn start_host_bridge_update(
    state: State<'_, AppState>,
    host_id: String,
    channel: Option<String>,
    interrupt: Option<bool>,
) -> Result<BridgeUpdateResponse, String> {
    let cfg = state.snapshot_config()?;
    start_host_bridge_update_inner(
        &state,
        &cfg,
        &host_id,
        channel.as_deref(),
        interrupt.unwrap_or(false),
    )
    .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn interrupt_host_bridge_update(
    state: State<'_, AppState>,
    host_id: String,
) -> Result<BridgeUpdateResponse, String> {
    let cfg = state.snapshot_config()?;
    interrupt_host_bridge_update_inner(&state, &cfg, &host_id).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_host_bridge_update_status(
    state: State<'_, AppState>,
    host_id: String,
) -> Result<BridgeUpdateResponse, String> {
    let cfg = state.snapshot_config()?;
    get_host_bridge_update_status_inner(&state, &cfg, &host_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AgentConfig, HostConfig, SessionConnection};
    use axum::{
        extract::State as AxumState,
        http::{HeaderMap, StatusCode},
        routing::{get, post},
        Json, Router,
    };
    use std::sync::{Arc, Mutex};
    use tokio::net::TcpListener;

    #[test]
    fn validate_channel_accepts_only_stable_and_main() {
        assert_eq!(validate_channel(Some("stable"), "main"), Ok("stable"));
        assert_eq!(validate_channel(Some(" MAIN "), "stable"), Ok("main"));
        assert_eq!(validate_channel(None, "main"), Ok("main"));
        assert_eq!(validate_channel(None, "stable"), Ok("stable"));
        for bad in [
            "",
            "dev",
            "https://evil.example/plugin.tar.gz",
            "deadbeef0123456789",
            "../main",
        ] {
            assert!(
                validate_channel(Some(bad), "stable").is_err(),
                "must refuse channel '{bad}'"
            );
        }
    }

    #[derive(Clone, Default)]
    struct MockGatewayState {
        expected_token: String,
        received_start_bodies: Arc<Mutex<Vec<Value>>>,
        start_calls: Arc<Mutex<u32>>,
        interrupt_calls: Arc<Mutex<u32>>,
        old_plugin_404: bool,
    }

    fn check_bearer(headers: &HeaderMap, expected: &str) -> bool {
        headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(|s| s == format!("Bearer {expected}"))
            .unwrap_or(false)
    }

    async fn spawn_mock_gateway(mock: MockGatewayState) -> String {
        let app = Router::new()
            .route(
                "/health/detailed",
                get(|| async {
                    Json(json!({
                        "status": "ok",
                        "version": "2026.5.1",
                        "gateway_state": "running",
                        "readiness": {
                            "checks": { "background_queues": { "active_api_runs": 1 } }
                        }
                    }))
                }),
            )
            .route(
                "/api/iris/approvals",
                get(|AxumState(st): AxumState<MockGatewayState>, headers: HeaderMap| async move {
                    if !check_bearer(&headers, &st.expected_token) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "detail": "Unauthorized" })));
                    }
                    if st.old_plugin_404 {
                        return (
                            StatusCode::OK,
                            Json(json!({
                                "bridge": { "version": 1, "plugin_version": "0.13.0" },
                                "approvals": []
                            })),
                        );
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "bridge": {
                                "version": 1,
                                "plugin_version": "0.13.0",
                                "fingerprint": "aaa",
                                "self_update": true,
                                "update_state": {
                                    "status": "waiting_for_idle",
                                    "channel": "stable",
                                    "from_version": "0.13.0",
                                    "to_version": "0.14.0",
                                    "live_sessions": 1,
                                    "can_interrupt": true,
                                    "message": "Waiting for 1 live chat to finish before restarting the gateway…"
                                }
                            },
                            "approvals": []
                        })),
                    )
                }),
            )
            .route(
                "/api/iris/sessions/running",
                get(|AxumState(st): AxumState<MockGatewayState>, headers: HeaderMap| async move {
                    if !check_bearer(&headers, &st.expected_token) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "detail": "Unauthorized" })));
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "bridge": { "version": 1 },
                            "session_ids": ["sess-live-1"]
                        })),
                    )
                }),
            )
            .route(
                "/api/iris/bridge/update",
                get(|AxumState(st): AxumState<MockGatewayState>, headers: HeaderMap| async move {
                    if !check_bearer(&headers, &st.expected_token) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "detail": "Unauthorized" })));
                    }
                    if st.old_plugin_404 {
                        return (StatusCode::NOT_FOUND, Json(json!({ "detail": "Not Found" })));
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "bridge": { "version": 1 },
                            "supported": true,
                            "update": {
                                "status": "waiting_for_idle",
                                "live_sessions": 1,
                                "can_interrupt": true
                            }
                        })),
                    )
                })
                .post(|AxumState(st): AxumState<MockGatewayState>, headers: HeaderMap, Json(body): Json<Value>| async move {
                    if !check_bearer(&headers, &st.expected_token) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "detail": "Unauthorized" })));
                    }
                    if st.old_plugin_404 {
                        return (StatusCode::NOT_FOUND, Json(json!({ "detail": "Not Found" })));
                    }
                    st.received_start_bodies.lock().unwrap().push(body);
                    let mut calls = st.start_calls.lock().unwrap();
                    *calls += 1;
                    let repeated = *calls > 1;
                    (
                        if repeated { StatusCode::OK } else { StatusCode::ACCEPTED },
                        Json(json!({
                            "bridge": { "version": 1 },
                            "supported": true,
                            "already_in_progress": repeated,
                            "update": {
                                "status": if repeated { "waiting_for_idle" } else { "queued" },
                                "channel": "stable",
                                "from_version": "0.13.0",
                                "to_version": "0.14.0",
                                "can_interrupt": repeated
                            }
                        })),
                    )
                }),
            )
            .route(
                "/api/iris/bridge/update/interrupt",
                post(|AxumState(st): AxumState<MockGatewayState>, headers: HeaderMap| async move {
                    if !check_bearer(&headers, &st.expected_token) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "detail": "Unauthorized" })));
                    }
                    *st.interrupt_calls.lock().unwrap() += 1;
                    (
                        StatusCode::OK,
                        Json(json!({
                            "bridge": { "version": 1 },
                            "supported": true,
                            "update": {
                                "status": "restarting",
                                "message": "Interrupting live chats to restart the gateway now…",
                                "can_interrupt": false
                            }
                        })),
                    )
                }),
            )
            .with_state(mock);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{addr}")
    }

    fn setup_state(dir: &std::path::Path, base_url: &str, token: Option<&str>) -> (AppState, IrisConfig) {
        let cfg_path = dir.join("config.json");
        let cfg = IrisConfig {
            hosts: vec![HostConfig {
                id: "host-remote".to_string(),
                name: "Remote Host".to_string(),
                base_url: base_url.to_string(),
                secret_ref: "host-remote-key".to_string(),
                hermes_home: None,
                gateway_restart_command: None,
                gateway_restart_timeout_secs: None,
                session_connection: SessionConnection::Api,
            }],
            agents: vec![AgentConfig {
                id: "agent-alpha".to_string(),
                name: "Agent Alpha".to_string(),
                host_id: "host-remote".to_string(),
                color: "#22c55e".to_string(),
                profile: None,
                default_project: None,
            }],
            ..IrisConfig::default()
        };
        crate::config::save_config(&cfg_path, &cfg).unwrap();
        let state = AppState::load_headless(Some(cfg_path)).unwrap();
        if let Some(tok) = token {
            state
                .gateway
                .secret_store()
                .set_secret("host-remote-key", tok)
                .unwrap();
        }
        (state, cfg)
    }

    #[tokio::test]
    async fn start_sends_only_channel_and_interrupt_and_repeats_cleanly() {
        let mock = MockGatewayState {
            expected_token: "secret-key-123".to_string(),
            ..Default::default()
        };
        let base_url = spawn_mock_gateway(mock.clone()).await;
        let dir = tempfile::tempdir().unwrap();
        let (state, cfg) = setup_state(dir.path(), &base_url, Some("secret-key-123"));

        // Inspect gathers bridge state + live running chats.
        let plan = inspect_host_bridge_update_inner(&state, &cfg, "host-remote")
            .await
            .unwrap();
        assert!(plan.online);
        assert_eq!(plan.bridge_state, BridgePluginState::Behind);
        assert_eq!(plan.from_version.as_deref(), Some("0.13.0"));
        assert!(plan.self_update_supported);
        assert_eq!(plan.running_chats.len(), 1);
        assert_eq!(plan.running_chats[0].session_id, "sess-live-1");
        assert_eq!(
            plan.update_state.as_ref().map(|u| u.status.as_str()),
            Some("waiting_for_idle")
        );

        // Start sends ONLY `channel` and `interrupt` — zero URLs, paths, commands, or commits.
        let first = start_host_bridge_update_inner(&state, &cfg, "host-remote", Some("stable"), false)
            .await
            .unwrap();
        assert!(first.supported);
        assert!(!first.already_in_progress);
        assert_eq!(first.update.as_ref().map(|u| u.status.as_str()), Some("queued"));

        let second = start_host_bridge_update_inner(&state, &cfg, "host-remote", Some("stable"), false)
            .await
            .unwrap();
        assert!(second.already_in_progress);

        let sent = mock.received_start_bodies.lock().unwrap().clone();
        assert_eq!(sent.len(), 2);
        for body in sent {
            let obj = body.as_object().unwrap();
            assert_eq!(obj.len(), 2);
            assert_eq!(obj.get("channel"), Some(&json!("stable")));
            assert_eq!(obj.get("interrupt"), Some(&json!(false)));
        }

        // Interrupt calls the interrupt route cleanly.
        let interrupted = interrupt_host_bridge_update_inner(&state, &cfg, "host-remote")
            .await
            .unwrap();
        assert_eq!(
            interrupted.update.as_ref().map(|u| u.status.as_str()),
            Some("restarting")
        );
        assert_eq!(*mock.interrupt_calls.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn wrong_key_and_old_plugin_return_clear_errors() {
        let mock_auth = MockGatewayState {
            expected_token: "right-key".to_string(),
            ..Default::default()
        };
        let auth_url = spawn_mock_gateway(mock_auth).await;
        let dir = tempfile::tempdir().unwrap();
        let (state, cfg) = setup_state(dir.path(), &auth_url, Some("wrong-key"));
        let err = start_host_bridge_update_inner(&state, &cfg, "host-remote", Some("stable"), false)
            .await
            .unwrap_err();
        assert!(err.contains("API key"), "{err}");

        let mock_old = MockGatewayState {
            expected_token: "right-key".to_string(),
            old_plugin_404: true,
            ..Default::default()
        };
        let old_url = spawn_mock_gateway(mock_old).await;
        let (old_state, old_cfg) = setup_state(dir.path(), &old_url, Some("right-key"));
        let plan = inspect_host_bridge_update_inner(&old_state, &old_cfg, "host-remote")
            .await
            .unwrap();
        assert!(!plan.self_update_supported);
        let old_err =
            start_host_bridge_update_inner(&old_state, &old_cfg, "host-remote", Some("stable"), false)
                .await
                .unwrap_err();
        assert!(old_err.contains("manually"), "{old_err}");
    }
}
