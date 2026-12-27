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
use crate::session_link::SessionLinks;
use crate::AppState;
use crate::IrisState as State;
use futures_util::future::join_all;
use reqwest::Method;
use serde_json::Value;
use std::collections::HashSet;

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

/// Merged running session keys across legacy HTTP agents and open native session links.
pub(crate) async fn collect_running_session_keys(
    cfg: &IrisConfig,
    gateway: &GatewayClient,
    links: &SessionLinks,
) -> Vec<String> {
    // Only query `:8642` for agents whose host is explicitly in legacy HTTP API mode.
    let api_only_cfg = IrisConfig {
        agents: cfg
            .agents
            .iter()
            .filter(|a| cfg.agent_uses_legacy_http_api(&a.id))
            .cloned()
            .collect(),
        ..cfg.clone()
    };
    let (mut keys, native_keys) = tokio::join!(
        async {
            if api_only_cfg.agents.is_empty() {
                Vec::new()
            } else {
                fetch_running_session_keys(gateway, &api_only_cfg).await
            }
        },
        links.running_session_keys(),
    );
    // Turns of a local gateway's native session connection are reported directly via `session.list(scope="live")`.
    let mut seen: HashSet<String> = keys.iter().cloned().collect();
    for key in native_keys {
        if seen.insert(key.clone()) {
            keys.push(key);
        }
    }
    keys
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_running_sessions(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let cfg = state.snapshot_config()?;
    Ok(collect_running_session_keys(&cfg, &state.gateway, &state.links).await)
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

    #[tokio::test]
    async fn collect_running_session_keys_overlaps_legacy_and_native_and_deduplicates() {
        use crate::session_link::ticket_client::LegacyAttachDialer;
        use crate::session_link::{AttachFn, AttachGrant, AttachTarget, HostDialerFactory, PROTOCOL};
        use crate::EventEmitter;
        use futures_util::{SinkExt, StreamExt};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::Duration;
        use tokio::net::TcpListener;
        use tokio::sync::{broadcast, Barrier};
        use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
        use tokio_tungstenite::tungstenite::Message;

        // Both legacy HTTP and native WS handlers synchronize on this barrier so sequential
        // execution times out deterministically while `tokio::join!` passes immediately.
        let barrier = Arc::new(Barrier::new(2));
        let overlapped = Arc::new(AtomicUsize::new(0));

        let http_barrier = Arc::clone(&barrier);
        let http_overlapped = Arc::clone(&overlapped);
        let app = axum::Router::new().fallback(move || {
            let barrier = Arc::clone(&http_barrier);
            let overlapped = Arc::clone(&http_overlapped);
            async move {
                if tokio::time::timeout(Duration::from_secs(3), barrier.wait()).await.is_ok() {
                    overlapped.fetch_add(1, Ordering::SeqCst);
                }
                axum::Json(json!({
                    "bridge": {"version": 1},
                    "session_ids": ["shared-sess", "http-only"]
                }))
            }
        });
        let http_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind http");
        let http_origin = format!("http://{}", http_listener.local_addr().expect("addr"));
        let http_srv = tokio::spawn(async move {
            let _ = axum::serve(http_listener, app).await;
        });

        let ws_barrier = Arc::clone(&barrier);
        let ws_overlapped = Arc::clone(&overlapped);
        let ws_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind ws");
        let ws_url = format!("ws://{}/api/ws", ws_listener.local_addr().expect("addr"));
        let ws_srv = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = ws_listener.accept().await else { return };
                let barrier = Arc::clone(&ws_barrier);
                let overlapped = Arc::clone(&ws_overlapped);
                tokio::spawn(async move {
                    let accept = tokio_tungstenite::accept_hdr_async(
                        stream,
                        |_req: &Request, mut resp: Response| {
                            resp.headers_mut().insert(
                                "Sec-WebSocket-Protocol",
                                PROTOCOL.parse().expect("header"),
                            );
                            Ok(resp)
                        },
                    );
                    let Ok(socket) = accept.await else { return };
                    let (mut sink, mut source) = socket.split();
                    while let Some(Ok(Message::Text(text))) = source.next().await {
                        let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else { continue };
                        let Some(method) = frame.get("method").and_then(Value::as_str) else { continue };
                        let id = frame.get("id").cloned().unwrap_or(Value::Null);
                        let resp = if method == "runtime.describe" {
                            json!({
                                "jsonrpc": "2.0", "id": id,
                                "result": {
                                    "capabilities": ["durable-admission-v1", "event-replay-v1", "client-identity-v1"],
                                    "session_create": { "sources": ["cli", "tui"], "parameters": ["cwd", "title"] }
                                }
                            })
                        } else if method == "session.list" {
                            if tokio::time::timeout(Duration::from_secs(3), barrier.wait()).await.is_ok() {
                                overlapped.fetch_add(1, Ordering::SeqCst);
                            }
                            json!({
                                "jsonrpc": "2.0", "id": id,
                                "result": {
                                    "sessions": [
                                        { "session_id": "shared-sess", "running": true },
                                        { "session_id": "ws-only", "running": true }
                                    ]
                                }
                            })
                        } else {
                            json!({ "jsonrpc": "2.0", "id": id, "result": {} })
                        };
                        let _ = sink.send(Message::text(resp.to_string())).await;
                    }
                });
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let state = AppState::load_headless(Some(dir.path().join("config.json"))).unwrap();
        state
            .gateway
            .secret_store()
            .set_secret("demo-token", "test-only")
            .unwrap();

        // Register `agent-both` on a native link first, then switch its host config to legacy HTTP
        // so both paths return `agent-both:shared-sess` concurrently and exercise merge dedup.
        let native_cfg: IrisConfig = serde_json::from_value(json!({
            "version": 1, "projects": [],
            "hosts": [{"id": "host-a", "name": "Demo", "baseUrl": http_origin, "secretRef": "demo-token"}],
            "agents": [{"id": "agent-both", "hostId": "host-a", "name": "Both", "color": "blue"}]
        }))
        .unwrap();
        let (tx, _rx) = broadcast::channel(16);
        let factory: HostDialerFactory = Arc::new(move |_host_id, hermes_home| {
            let url = ws_url.clone();
            let attach: AttachFn = Arc::new(move |_| {
                let url = url.clone();
                Box::pin(async move {
                    Ok(AttachGrant {
                        url,
                        protocols: vec![PROTOCOL.to_string(), "ticket.t".to_string()],
                    })
                })
            });
            Arc::new(LegacyAttachDialer::new(attach, AttachTarget { profile: None, hermes_home }))
        });
        let links = SessionLinks::with_dialer_factory(EventEmitter::for_channel(tx), factory);
        let (host_link, _) = links.host_link_for_agent(&native_cfg, "agent-both").expect("link");
        host_link.ensure_connected().await.expect("connect");

        let legacy_cfg: IrisConfig = serde_json::from_value(json!({
            "version": 1, "projects": [],
            "hosts": [{"id": "host-a", "name": "Demo", "baseUrl": http_origin, "secretRef": "demo-token", "sessionConnection": "api"}],
            "agents": [{"id": "agent-both", "hostId": "host-a", "name": "Both", "color": "blue"}]
        }))
        .unwrap();

        let keys = collect_running_session_keys(&legacy_cfg, &state.gateway, &links).await;
        http_srv.abort();
        ws_srv.abort();

        assert_eq!(overlapped.load(Ordering::SeqCst), 2, "legacy HTTP and native WS must run concurrently");
        assert_eq!(
            keys,
            vec![
                "agent-both:shared-sess".to_string(),
                "agent-both:http-only".to_string(),
                "agent-both:ws-only".to_string(),
            ]
        );
    }
}
