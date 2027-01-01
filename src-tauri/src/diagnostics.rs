//! Fast, read-only connection readiness diagnostics for the active/default gateway.
//!
//! Used by the conditional first-run readiness checklist on empty new chats: when every required
//! check passes (`hermes_installed` when local, `connected`, and `model_ready`), the UI renders
//! nothing. Bridge plugin status is reported strictly as informational/optional and never blocks
//! readiness.

use crate::bridge_plugin::BridgePluginState;
use crate::config::{HostConfig, HostTransportMode, IrisConfig};
use crate::gateway::{HostHealthStatus, ModelOptionsResponse};
use crate::workspace_settings::{
    probe_client, probe_native_connection_with, test_host_connection_with,
    CliNativeConnectionProber, ConnectionOutcome, ConnectionTestResult, NativeConnectionProber,
};
use crate::{native_gateway, AppState, IrisState as State};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// Read-only readiness snapshot for the active or default gateway and agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionReadiness {
    pub host_id: Option<String>,
    pub host_name: Option<String>,
    pub agent_id: Option<String>,
    pub is_local: bool,
    /// `"native"`, `"http"`, or `"none"`.
    pub transport_mode: String,
    /// Whether local `hermes` CLI / Hermes home was found. `None` when not applicable
    /// (for example when targeting a remote host or when only remote hosts are configured).
    pub hermes_installed: Option<bool>,
    /// Whether the gateway is running and reachable in its configured transport mode.
    pub gateway_running: bool,
    /// Whether Iris can talk to the gateway right now (reachable and authenticated).
    pub connected: bool,
    /// True when Native mode probing found an older Hermes lacking native ticket support.
    pub native_unsupported: bool,
    /// True when an HTTP API gateway answered but rejected or required credentials.
    pub auth_failed: bool,
    /// Whether at least one usable model/provider is available on the connected agent.
    pub model_ready: bool,
    /// Optional bridge plugin status (`current` | `behind` | `not_installed` | `unknown`).
    /// Never blocks readiness.
    pub bridge_status: BridgePluginState,
    /// Whether bundled `iris-gateway-bridge` files are available for 1-click local install.
    pub bundled_bridge_available: bool,
    /// True when a local host has Hermes installed and its gateway appears stopped.
    pub can_start_local_gateway: bool,
    /// True when a local Native host can be switched to HTTP API (:8642).
    pub can_switch_to_http: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hermes_detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_detail: Option<String>,
}

/// Returns true when a gateway's `/api/model/options` snapshot exposes at least one usable model
/// on a connected/authenticated (or user-defined local/custom) provider.
pub fn is_model_options_ready(options: &ModelOptionsResponse) -> bool {
    let has_default_model = options
        .model
        .as_deref()
        .map(str::trim)
        .is_some_and(|m| !m.is_empty());

    if options.providers.is_empty() {
        return has_default_model;
    }

    let any_auth_reported = options.providers.iter().any(|p| p.authenticated.is_some());
    if !any_auth_reported {
        return has_default_model
            || options.providers.iter().any(|p| {
                !p.models.is_empty()
                    || !p.featured_models.is_empty()
                    || p.total_models.unwrap_or(0) > 0
            });
    }

    options.providers.iter().any(|p| {
        let connected = p.authenticated == Some(true) || p.is_user_defined;
        if !connected {
            return false;
        }
        let has_listed_models = !p.models.is_empty()
            || !p.featured_models.is_empty()
            || p.total_models.unwrap_or(0) > 0;
        let matches_default_model = has_default_model
            && options
                .provider
                .as_deref()
                .map(str::trim)
                .is_some_and(|prov| prov.eq_ignore_ascii_case(&p.slug));
        has_listed_models || matches_default_model
    })
}

/// Resolve the host and agent to probe for readiness: explicit agent -> explicit host ->
/// configured new-session defaults -> first agent/host.
pub fn resolve_readiness_target<'a>(
    cfg: &'a IrisConfig,
    host_id: Option<&str>,
    agent_id: Option<&str>,
) -> Option<(&'a HostConfig, Option<&'a crate::config::AgentConfig>)> {
    if let Some(aid) = agent_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(agent) = cfg.agents.iter().find(|a| a.id == aid) {
            if let Some(host) = cfg.hosts.iter().find(|h| h.id == agent.host_id) {
                return Some((host, Some(agent)));
            }
        }
    }

    let default_agent_for_host = |hid: &str| {
        cfg.agents
            .iter()
            .find(|a| a.host_id == hid && a.profile.as_deref().map(str::trim).unwrap_or("").is_empty())
            .or_else(|| cfg.agents.iter().find(|a| a.host_id == hid))
    };

    if let Some(hid) = host_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(host) = cfg.hosts.iter().find(|h| h.id == hid) {
            return Some((host, default_agent_for_host(&host.id)));
        }
    }

    if let Some(default_agent_id) = cfg
        .ui
        .new_session_defaults
        .as_ref()
        .and_then(|d| d.agent_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(agent) = cfg.agents.iter().find(|a| a.id == default_agent_id) {
            if let Some(host) = cfg.hosts.iter().find(|h| h.id == agent.host_id) {
                return Some((host, Some(agent)));
            }
        }
    }

    if let Some(default_host_id) = cfg
        .ui
        .new_session_defaults
        .as_ref()
        .and_then(|d| d.host_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(host) = cfg.hosts.iter().find(|h| h.id == default_host_id) {
            return Some((host, default_agent_for_host(&host.id)));
        }
    }

    if let Some(first_agent) = cfg.agents.first() {
        if let Some(host) = cfg.hosts.iter().find(|h| h.id == first_agent.host_id) {
            return Some((host, Some(first_agent)));
        }
    }

    cfg.hosts
        .first()
        .map(|host| (host, default_agent_for_host(&host.id)))
}

/// Pure evaluation helper that turns raw probe results for a host/agent into a
/// `ConnectionReadiness` payload. Shared between the live command and unit tests.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_connection_readiness(
    host: &HostConfig,
    agent_id: Option<String>,
    is_local: bool,
    transport_mode: HostTransportMode,
    connection_result: &ConnectionTestResult,
    local_http_hermes_present: Option<bool>,
    model_options: Option<Result<&ModelOptionsResponse, &str>>,
    bridge_status: BridgePluginState,
    bundled_bridge_available: bool,
) -> ConnectionReadiness {
    let mode_label = match transport_mode {
        HostTransportMode::LocalNative | HostTransportMode::RemoteNative => "native",
        HostTransportMode::LegacyHttpApi => "http",
    }
    .to_string();

    let hermes_installed: Option<bool>;
    let mut gateway_running = false;
    let mut connected = false;
    let mut native_unsupported = false;
    let mut auth_failed = false;
    let mut can_start_local_gateway = false;
    let mut can_switch_to_http = false;
    let mut hermes_detail: Option<String> = None;
    let mut gateway_detail: Option<String> = None;

    match transport_mode {
        HostTransportMode::LocalNative => match connection_result.outcome {
            ConnectionOutcome::NativeReady | ConnectionOutcome::Healthy => {
                hermes_installed = Some(true);
                gateway_running = true;
                connected = true;
            }
            ConnectionOutcome::HermesNotFound => {
                hermes_installed = Some(false);
                hermes_detail = Some(connection_result.message.clone());
            }
            ConnectionOutcome::GatewayNotRunning => {
                hermes_installed = Some(true);
                can_start_local_gateway = true;
                gateway_detail = Some(connection_result.message.clone());
            }
            ConnectionOutcome::NativeUnsupportedUseHttp => {
                hermes_installed = Some(true);
                native_unsupported = true;
                can_switch_to_http = true;
                gateway_detail = Some(connection_result.message.clone());
            }
            ConnectionOutcome::Refused | _ => {
                hermes_installed = Some(true);
                can_switch_to_http = true;
                gateway_detail = Some(connection_result.message.clone());
            }
        },
        HostTransportMode::RemoteNative => {
            hermes_installed = None;
            match connection_result.outcome {
                ConnectionOutcome::NativeReady | ConnectionOutcome::Healthy => {
                    gateway_running = true;
                    connected = true;
                }
                ConnectionOutcome::TokenRequired | ConnectionOutcome::TokenRejected => {
                    gateway_running = true;
                    auth_failed = true;
                    gateway_detail = Some(connection_result.message.clone());
                }
                ConnectionOutcome::NativeUnsupportedUseHttp => {
                    native_unsupported = true;
                    can_switch_to_http = true;
                    gateway_detail = Some(connection_result.message.clone());
                }
                ConnectionOutcome::Refused | _ => {
                    can_switch_to_http = true;
                    gateway_detail = Some(connection_result.message.clone());
                }
            }
        }
        HostTransportMode::LegacyHttpApi => match connection_result.outcome {
            ConnectionOutcome::Healthy
            | ConnectionOutcome::Degraded
            | ConnectionOutcome::NativeReady => {
                hermes_installed = is_local.then_some(true);
                gateway_running = true;
                connected = true;
            }
            ConnectionOutcome::TokenRequired | ConnectionOutcome::TokenRejected => {
                hermes_installed = is_local.then_some(true);
                gateway_running = true;
                connected = false;
                auth_failed = true;
                gateway_detail = Some(connection_result.message.clone());
            }
            _ => {
                if is_local {
                    let installed = local_http_hermes_present.unwrap_or(true);
                    hermes_installed = Some(installed);
                    if !installed {
                        hermes_detail = Some(
                            "Hermes CLI was not found on this computer. Install Hermes or add a remote gateway instead."
                                .to_string(),
                        );
                    } else {
                        can_start_local_gateway = true;
                        gateway_detail = Some(connection_result.message.clone());
                    }
                } else {
                    hermes_installed = None;
                    gateway_detail = Some(connection_result.message.clone());
                }
            }
        },
    }

    let (model_ready, model_detail) = if !connected {
        (false, None)
    } else if agent_id.is_none() {
        (
            false,
            Some("Add an agent for this gateway in Settings → Gateways to pick a model.".to_string()),
        )
    } else {
        match model_options {
            Some(Ok(opts)) => {
                if is_model_options_ready(opts) {
                    (true, None)
                } else {
                    (
                        false,
                        Some(
                            "No model provider is signed in or configured on this gateway yet."
                                .to_string(),
                        ),
                    )
                }
            }
            Some(Err(err)) => (
                false,
                Some(format!(
                    "Could not read available models from this gateway ({err})."
                )),
            ),
            None => (false, None),
        }
    };

    ConnectionReadiness {
        host_id: Some(host.id.clone()),
        host_name: Some(host.name.clone()),
        agent_id,
        is_local,
        transport_mode: mode_label,
        hermes_installed,
        gateway_running,
        connected,
        native_unsupported,
        auth_failed,
        model_ready,
        bridge_status: if connected {
            bridge_status
        } else {
            BridgePluginState::Unknown
        },
        bundled_bridge_available,
        can_start_local_gateway,
        can_switch_to_http,
        hermes_detail,
        gateway_detail,
        model_detail,
    }
}

/// Fast read-only readiness probe for the active/default host and agent.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_connection_readiness(
    state: State<'_, AppState>,
    host_id: Option<String>,
    agent_id: Option<String>,
) -> Result<ConnectionReadiness, String> {
    let cfg = state.snapshot_config()?;
    let bundled_bridge_available = state.deploy.bundled_plugin_dir().is_some();

    let Some((host, agent)) =
        resolve_readiness_target(&cfg, host_id.as_deref(), agent_id.as_deref())
    else {
        return Ok(ConnectionReadiness {
            host_id: None,
            host_name: None,
            agent_id: None,
            is_local: false,
            transport_mode: "none".to_string(),
            hermes_installed: None,
            gateway_running: false,
            connected: false,
            native_unsupported: false,
            auth_failed: false,
            model_ready: false,
            bridge_status: BridgePluginState::Unknown,
            bundled_bridge_available,
            can_start_local_gateway: false,
            can_switch_to_http: false,
            hermes_detail: None,
            gateway_detail: Some(
                "No gateway is configured yet. Add a local or remote gateway in Settings → Gateways."
                    .to_string(),
            ),
            model_detail: None,
        });
    };

    let host = host.clone();
    let target_agent_id = agent.map(|a| a.id.clone());
    let is_local = crate::deploy::is_local_base_url(&host.base_url);
    let transport_mode = host.transport_mode();
    let prober: Arc<dyn NativeConnectionProber> = Arc::new(CliNativeConnectionProber);
    let secrets = state.gateway.secret_store().clone();

    // Fast path: if a Native host already has a live online native health state, avoid spawning
    // extra CLI probes.
    let mut cached_health: Option<HostHealthStatus> = None;
    let connection_result = match transport_mode {
        HostTransportMode::LocalNative => {
            if let Some(health) = native_gateway::host_health_native(&state, &cfg, &host.id).await {
                if health.online {
                    cached_health = Some(health);
                    ConnectionTestResult::with_mode(
                        ConnectionOutcome::NativeReady,
                        "Native gateway connection is ready.",
                        "native",
                    )
                } else {
                    let client = probe_client();
                    probe_native_connection_with(
                        &client,
                        host.hermes_home.as_deref(),
                        Arc::clone(&prober),
                    )
                    .await
                }
            } else {
                let client = probe_client();
                probe_native_connection_with(
                    &client,
                    host.hermes_home.as_deref(),
                    Arc::clone(&prober),
                )
                .await
            }
        }
        HostTransportMode::RemoteNative => {
            if let Some(health) = native_gateway::host_health_native(&state, &cfg, &host.id).await {
                if health.online {
                    cached_health = Some(health);
                    ConnectionTestResult::with_mode(
                        ConnectionOutcome::NativeReady,
                        "Remote native gateway connection is ready.",
                        "native",
                    )
                } else {
                    let client = probe_client();
                    test_host_connection_with(
                        &client,
                        secrets.as_ref(),
                        &cfg,
                        &host.base_url,
                        None,
                        Some(&host.id),
                        Some("native"),
                        host.hermes_home.as_deref(),
                        Arc::clone(&prober),
                    )
                    .await
                }
            } else {
                let client = probe_client();
                test_host_connection_with(
                    &client,
                    secrets.as_ref(),
                    &cfg,
                    &host.base_url,
                    None,
                    Some(&host.id),
                    Some("native"),
                    host.hermes_home.as_deref(),
                    Arc::clone(&prober),
                )
                .await
            }
        }
        HostTransportMode::LegacyHttpApi => {
            let client = probe_client();
            test_host_connection_with(
                &client,
                secrets.as_ref(),
                &cfg,
                &host.base_url,
                None,
                Some(&host.id),
                Some("api"),
                host.hermes_home.as_deref(),
                Arc::clone(&prober),
            )
            .await
        }
    };

    // For a local HTTP API host that is currently unreachable, check quickly whether Hermes CLI
    // exists on this computer so we distinguish "Hermes not installed" from "gateway stopped".
    let local_http_hermes_present = if is_local
        && transport_mode == HostTransportMode::LegacyHttpApi
        && !matches!(
            connection_result.outcome,
            ConnectionOutcome::Healthy
                | ConnectionOutcome::Degraded
                | ConnectionOutcome::NativeReady
                | ConnectionOutcome::TokenRequired
                | ConnectionOutcome::TokenRejected
        ) {
        let hermes_home = host.hermes_home.clone();
        let prober_clone = Arc::clone(&prober);
        tokio::time::timeout(
            crate::workspace_settings::NATIVE_PROBE_CLI_TIMEOUT + std::time::Duration::from_secs(2),
            tokio::task::spawn_blocking(move || {
                prober_clone
                    .probe_tickets(hermes_home.as_deref())
                    .map(|found| found.is_some())
                    .unwrap_or(true)
            }),
        )
        .await
        .ok()
        .and_then(Result::ok)
    } else {
        None
    };

    let is_connected = matches!(
        connection_result.outcome,
        ConnectionOutcome::Healthy
            | ConnectionOutcome::Degraded
            | ConnectionOutcome::NativeReady
    );

    let (model_res, bridge_status) = if is_connected {
        let model_fut = async {
            let Some(ref aid) = target_agent_id else {
                return None;
            };
            match native_gateway::get_model_options_native(&state, &cfg, aid, false).await {
                Ok(Some(opts)) => Some(Ok(opts)),
                Ok(None) => Some(
                    state
                        .gateway
                        .get_model_options(&cfg, aid)
                        .await
                        .map_err(|e| e.to_string()),
                ),
                Err(err) => Some(Err(err)),
            }
        };

        let bridge_fut = async {
            let mut health = if let Some(h) = cached_health {
                h
            } else {
                HostHealthStatus {
                    host_id: host.id.clone(),
                    name: host.name.clone(),
                    base_url: host.base_url.clone(),
                    online: true,
                    status: "ok".to_string(),
                    version: connection_result.version.clone(),
                    gateway_state: connection_result.status.clone(),
                    active_runs: 0,
                    latency_ms: connection_result.latency_ms.unwrap_or(0),
                    has_secret: secrets.has_secret(&host.secret_ref).unwrap_or(false),
                    error: None,
                    issues: Vec::new(),
                    bridge_plugin: None,
                }
            };
            native_gateway::enrich_host_health_with_bridge(&state, &cfg, &mut health).await;
            health
                .bridge_plugin
                .map(|b| b.state)
                .unwrap_or(BridgePluginState::Unknown)
        };

        tokio::join!(model_fut, bridge_fut)
    } else {
        (None, BridgePluginState::Unknown)
    };

    let model_ref = model_res
        .as_ref()
        .map(|res| res.as_ref().map_err(String::as_str));

    Ok(build_connection_readiness(
        &host,
        target_agent_id,
        is_local,
        transport_mode,
        &connection_result,
        local_http_hermes_present,
        model_ref,
        bridge_status,
        bundled_bridge_available,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AgentConfig, SessionConnection};
    use crate::gateway::ModelProviderOption;

    fn sample_host(id: &str, base_url: &str, conn: SessionConnection) -> HostConfig {
        HostConfig {
            id: id.to_string(),
            name: format!("Host {id}"),
            base_url: base_url.to_string(),
            secret_ref: format!("iris:host:{id}"),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: conn,
        }
    }

    fn sample_agent(id: &str, host_id: &str, profile: Option<&str>) -> AgentConfig {
        AgentConfig {
            id: id.to_string(),
            host_id: host_id.to_string(),
            profile: profile.map(ToString::to_string),
            name: format!("Agent {id}"),
            color: "#6366f1".to_string(),
            default_project: None,
        }
    }

    fn sample_provider(slug: &str, authenticated: Option<bool>, models: &[&str]) -> ModelProviderOption {
        ModelProviderOption {
            slug: slug.to_string(),
            name: slug.to_string(),
            api_url: None,
            aliases: Vec::new(),
            is_current: false,
            is_user_defined: false,
            authenticated,
            models: models.iter().map(|m| m.to_string()).collect(),
            featured_models: Vec::new(),
            capabilities: None,
            auth_type: None,
            key_env: None,
            warning: None,
            total_models: None,
        }
    }

    #[test]
    fn healthy_local_native_gateway_is_ready_even_without_bridge_plugin() {
        let host = sample_host("host-local", "http://127.0.0.1:8642", SessionConnection::Auto);
        let conn = ConnectionTestResult::with_mode(
            ConnectionOutcome::NativeReady,
            "Native gateway connection is ready.",
            "native",
        );
        let models = ModelOptionsResponse {
            model: Some("demo-model".to_string()),
            provider: Some("provider-alpha".to_string()),
            providers: vec![sample_provider(
                "provider-alpha",
                Some(true),
                &["demo-model"],
            )],
        };

        let readiness = build_connection_readiness(
            &host,
            Some("agent-alpha".to_string()),
            true,
            HostTransportMode::LocalNative,
            &conn,
            None,
            Some(Ok(&models)),
            BridgePluginState::NotInstalled,
            true,
        );

        assert_eq!(readiness.hermes_installed, Some(true));
        assert!(readiness.gateway_running);
        assert!(readiness.connected);
        assert!(readiness.model_ready);
        assert!(!readiness.native_unsupported);
        assert_eq!(readiness.bridge_status, BridgePluginState::NotInstalled);
        assert!(readiness.bundled_bridge_available);
    }

    #[test]
    fn missing_hermes_reports_hermes_not_installed() {
        let host = sample_host("host-local", "http://127.0.0.1:8642", SessionConnection::Auto);
        let conn = ConnectionTestResult::with_mode(
            ConnectionOutcome::HermesNotFound,
            "Hermes CLI was not found on this computer.",
            "native",
        );

        let readiness = build_connection_readiness(
            &host,
            Some("agent-alpha".to_string()),
            true,
            HostTransportMode::LocalNative,
            &conn,
            None,
            None,
            BridgePluginState::Unknown,
            true,
        );

        assert_eq!(readiness.hermes_installed, Some(false));
        assert!(!readiness.gateway_running);
        assert!(!readiness.connected);
        assert!(!readiness.model_ready);
        assert!(!readiness.can_start_local_gateway);
        assert!(readiness.hermes_detail.is_some());
    }

    #[test]
    fn stopped_local_gateway_offers_start_gateway() {
        let host = sample_host("host-local", "http://127.0.0.1:8642", SessionConnection::Auto);
        let conn = ConnectionTestResult::with_mode(
            ConnectionOutcome::GatewayNotRunning,
            "Hermes is installed, but the local gateway is not running.",
            "native",
        );

        let readiness = build_connection_readiness(
            &host,
            Some("agent-alpha".to_string()),
            true,
            HostTransportMode::LocalNative,
            &conn,
            None,
            None,
            BridgePluginState::Unknown,
            true,
        );

        assert_eq!(readiness.hermes_installed, Some(true));
        assert!(!readiness.gateway_running);
        assert!(!readiness.connected);
        assert!(readiness.can_start_local_gateway);
        assert!(!readiness.native_unsupported);
    }

    #[test]
    fn older_hermes_without_native_support_flags_http_switch() {
        let host = sample_host("host-local", "http://127.0.0.1:8642", SessionConnection::Auto);
        let conn = ConnectionTestResult::with_mode(
            ConnectionOutcome::NativeUnsupportedUseHttp,
            "This Hermes installation does not support native gateway connections.",
            "native",
        );

        let readiness = build_connection_readiness(
            &host,
            Some("agent-alpha".to_string()),
            true,
            HostTransportMode::LocalNative,
            &conn,
            None,
            None,
            BridgePluginState::Unknown,
            true,
        );

        assert_eq!(readiness.hermes_installed, Some(true));
        assert!(!readiness.connected);
        assert!(readiness.native_unsupported);
        assert!(readiness.can_switch_to_http);
    }

    #[test]
    fn connected_gateway_with_zero_authenticated_providers_fails_model_ready() {
        let host = sample_host("host-local", "http://127.0.0.1:8642", SessionConnection::Auto);
        let conn = ConnectionTestResult::with_mode(
            ConnectionOutcome::NativeReady,
            "Native gateway connection is ready.",
            "native",
        );
        let models = ModelOptionsResponse {
            model: None,
            provider: None,
            providers: vec![sample_provider(
                "provider-alpha",
                Some(false),
                &["demo-model"],
            )],
        };

        let readiness = build_connection_readiness(
            &host,
            Some("agent-alpha".to_string()),
            true,
            HostTransportMode::LocalNative,
            &conn,
            None,
            Some(Ok(&models)),
            BridgePluginState::Current,
            true,
        );

        assert!(readiness.connected);
        assert!(!readiness.model_ready);
        assert!(readiness.model_detail.is_some());
    }

    #[test]
    fn remote_host_skips_local_hermes_check() {
        let host = sample_host(
            "host-remote",
            "https://gateway.example.test",
            SessionConnection::Auto,
        );
        let conn = ConnectionTestResult::with_mode(
            ConnectionOutcome::Unreachable,
            "Could not reach the remote gateway.",
            "http",
        );

        let readiness = build_connection_readiness(
            &host,
            Some("agent-remote".to_string()),
            false,
            HostTransportMode::LegacyHttpApi,
            &conn,
            None,
            None,
            BridgePluginState::Unknown,
            false,
        );

        assert!(!readiness.is_local);
        assert_eq!(readiness.hermes_installed, None);
        assert!(!readiness.connected);
        assert!(!readiness.can_start_local_gateway);
        assert_eq!(readiness.transport_mode, "http");
    }

    #[test]
    fn remote_native_readiness_reports_auth_and_webapp_disabled_without_local_cli_actions() {
        let host = sample_host(
            "host-remote-native",
            "https://gateway.example.test:9120",
            SessionConnection::Native,
        );
        let auth_err = ConnectionTestResult::with_mode(
            ConnectionOutcome::TokenRejected,
            "Remote gateway rejected the session token (HTTP 401).",
            "native",
        );
        let auth_readiness = build_connection_readiness(
            &host,
            Some("agent-remote".to_string()),
            false,
            HostTransportMode::RemoteNative,
            &auth_err,
            None,
            None,
            BridgePluginState::Unknown,
            false,
        );
        assert_eq!(auth_readiness.transport_mode, "native");
        assert_eq!(auth_readiness.hermes_installed, None);
        assert!(auth_readiness.auth_failed);
        assert!(!auth_readiness.can_start_local_gateway);

        let no_webapp = ConnectionTestResult::with_mode(
            ConnectionOutcome::NativeUnsupportedUseHttp,
            "Remote gateway does not have the native webapp listener enabled (HTTP 404).",
            "native",
        );
        let webapp_readiness = build_connection_readiness(
            &host,
            Some("agent-remote".to_string()),
            false,
            HostTransportMode::RemoteNative,
            &no_webapp,
            None,
            None,
            BridgePluginState::Unknown,
            false,
        );
        assert_eq!(webapp_readiness.transport_mode, "native");
        assert_eq!(webapp_readiness.hermes_installed, None);
        assert!(webapp_readiness.native_unsupported);
        assert!(webapp_readiness.can_switch_to_http);
        assert!(!webapp_readiness.can_start_local_gateway);
    }

    #[test]
    fn user_defined_local_endpoint_counts_as_model_ready() {
        let mut custom = sample_provider("local-llm", Some(false), &["local-model"]);
        custom.is_user_defined = true;
        let models = ModelOptionsResponse {
            model: None,
            provider: None,
            providers: vec![custom],
        };
        assert!(is_model_options_ready(&models));
    }

    #[test]
    fn resolve_target_prefers_explicit_agent_then_host_then_defaults() {
        let mut cfg = IrisConfig::default();
        cfg.hosts = vec![
            sample_host("host-local", "http://127.0.0.1:8642", SessionConnection::Auto),
            sample_host("host-remote", "https://gateway.example.test", SessionConnection::Auto),
        ];
        cfg.agents = vec![
            sample_agent("agent-local", "host-local", None),
            sample_agent("agent-remote-named", "host-remote", Some("ops")),
            sample_agent("agent-remote-root", "host-remote", None),
        ];

        let (h, a) = resolve_readiness_target(&cfg, None, Some("agent-remote-named")).unwrap();
        assert_eq!(h.id, "host-remote");
        assert_eq!(a.unwrap().id, "agent-remote-named");

        let (h, a) = resolve_readiness_target(&cfg, Some("host-remote"), None).unwrap();
        assert_eq!(h.id, "host-remote");
        assert_eq!(a.unwrap().id, "agent-remote-root");
    }
}
