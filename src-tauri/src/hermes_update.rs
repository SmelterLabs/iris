//! Whether a gateway's Hermes has an update on `stable` and `main`, in Hermes's own words. Iris
//! never looks up a Hermes release itself: a native gateway answers through the Iris bridge WS RPC
//! (`plugin.iris-gateway-bridge.hermes_update`) with fallback to Hermes's built-in single-channel
//! `GET /api/hermes/update/check`, and a gateway on the HTTP API answers through the bridge
//! plugin's `GET /api/iris/hermes-update`. Hermes keeps its own passive answer for a day.

use crate::native_gateway::{bridge_method, is_method_not_found, map_native_err};
use crate::AppState;
use crate::IrisState as State;
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;

const BRIDGE_RPC_METHOD: &str = "hermes_update";
const NATIVE_ROUTE: &str = "/api/hermes/update/check";
const BRIDGE_ROUTE: &str = "/api/iris/hermes-update";
/// Hermes may ask its update source before it answers.
const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HermesChannelState {
    Current,
    Behind,
    Ahead,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesChannelStatus {
    pub state: HermesChannelState,
    /// Commits behind (`Some(0)` when current or ahead; `None` when unknown or uncountable).
    pub behind: Option<u64>,
    /// The release tag on offer, on a channel that follows releases.
    pub version: Option<String>,
}

impl HermesChannelStatus {
    fn is_usable(&self) -> bool {
        self.state != HermesChannelState::Unknown || self.version.is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesUpdate {
    /// Status against the `stable` release channel, when reported.
    pub stable: Option<HermesChannelStatus>,
    /// Status against the `main` branch, when reported.
    pub main: Option<HermesChannelStatus>,
    /// Channel the gateway is configured to track (`"stable"`, `"main"`, `"canary"`, etc.).
    pub active_channel: Option<String>,
    /// How this installation is updated.
    pub command: Option<String>,
    /// Summary commits behind on the primary update channel; `None` when current or uncountable.
    pub behind: Option<u64>,
    /// Summary release on offer on the primary update channel, if any.
    pub version: Option<String>,
}

fn trimmed_text(raw: &Value, key: &str) -> Option<String> {
    raw.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn normalized_channel(raw: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(value) = trimmed_text(raw, key) {
            return Some(value.to_ascii_lowercase());
        }
    }
    None
}

fn parse_channel_obj(raw: &Value) -> Option<HermesChannelStatus> {
    let obj = raw.as_object()?;
    let state = match obj.get("state").and_then(Value::as_str).map(str::trim) {
        Some("current") => HermesChannelState::Current,
        Some("behind") => HermesChannelState::Behind,
        Some("ahead") => HermesChannelState::Ahead,
        Some("unknown") => HermesChannelState::Unknown,
        _ => return None,
    };
    let behind = match state {
        HermesChannelState::Current | HermesChannelState::Ahead => Some(0),
        HermesChannelState::Behind => obj.get("behind").and_then(Value::as_u64).filter(|n| *n > 0),
        HermesChannelState::Unknown => None,
    };
    let version = trimmed_text(raw, "version");
    Some(HermesChannelStatus {
        state,
        behind,
        version,
    })
}

fn summary_from_channels(
    active_channel: Option<&str>,
    stable: Option<&HermesChannelStatus>,
    main: Option<&HermesChannelStatus>,
) -> (Option<u64>, Option<String>) {
    let primary = match active_channel {
        Some("stable") => stable.filter(|c| c.state == HermesChannelState::Behind),
        Some("main") => main.filter(|c| c.state == HermesChannelState::Behind),
        _ => stable
            .filter(|c| c.state == HermesChannelState::Behind)
            .or_else(|| main.filter(|c| c.state == HermesChannelState::Behind)),
    };
    match primary {
        Some(ch) => (ch.behind, ch.version.clone()),
        None => (None, None),
    }
}

/// Parse a dual-channel (`0.19.0`+) or single-channel (native `/api/hermes/update/check` or
/// `0.17.0` bridge) update payload. Returns `Some(HermesUpdate)` even when up to date (`behind ==
/// 0`), and `None` only when no usable channel or version status was returned.
fn parse(raw: &Value) -> Option<HermesUpdate> {
    if !raw.is_object() {
        return None;
    }
    if raw.get("supported").and_then(Value::as_bool) == Some(false) {
        return None;
    }

    let command = trimmed_text(raw, "update_command").or_else(|| trimmed_text(raw, "updateCommand"));

    if let Some(channels_obj) = raw.get("channels").and_then(Value::as_object) {
        let stable = channels_obj.get("stable").and_then(parse_channel_obj);
        let main = channels_obj.get("main").and_then(parse_channel_obj);
        let has_usable = stable.as_ref().is_some_and(HermesChannelStatus::is_usable)
            || main.as_ref().is_some_and(HermesChannelStatus::is_usable);
        if !has_usable {
            return None;
        }
        let active_channel = normalized_channel(raw, &["active_channel", "activeChannel"]);
        let (behind, version) =
            summary_from_channels(active_channel.as_deref(), stable.as_ref(), main.as_ref());
        return Some(HermesUpdate {
            stable,
            main,
            active_channel,
            command,
            behind,
            version,
        });
    }

    // Legacy single-channel payload (native `/api/hermes/update/check` or `0.17.0` bridge).
    let source_version =
        trimmed_text(raw, "source_version").or_else(|| trimmed_text(raw, "sourceVersion"));
    let rollback_to = trimmed_text(raw, "rollback_to").or_else(|| trimmed_text(raw, "rollbackTo"));
    let is_rollback =
        rollback_to.is_some() || raw.get("rollback").and_then(Value::as_bool) == Some(true);
    let behind_i64 = raw.get("behind").and_then(Value::as_i64);
    let update_available = raw.get("update_available").and_then(Value::as_bool);
    let has_error = trimmed_text(raw, "error").is_some()
        || raw.get("error").and_then(Value::as_bool) == Some(true)
        || raw.get("ok").and_then(Value::as_bool) == Some(false);

    let status = if is_rollback {
        HermesChannelStatus {
            state: HermesChannelState::Ahead,
            behind: Some(0),
            version: rollback_to.or(source_version),
        }
    } else if behind_i64 == Some(-1) || (update_available == Some(true) && behind_i64.is_none()) {
        HermesChannelStatus {
            state: HermesChannelState::Behind,
            behind: None,
            version: source_version,
        }
    } else if let Some(n) = behind_i64.filter(|n| *n > 0) {
        HermesChannelStatus {
            state: HermesChannelState::Behind,
            behind: Some(n as u64),
            version: source_version,
        }
    } else if behind_i64 == Some(0) && !has_error {
        HermesChannelStatus {
            state: HermesChannelState::Current,
            behind: Some(0),
            version: source_version,
        }
    } else {
        return None;
    };

    let channel_field = normalized_channel(raw, &["channel", "active_channel", "activeChannel"]);
    let branch_field = normalized_channel(raw, &["branch"]);
    let mut stable = None;
    let mut main = None;
    let active_channel;

    match channel_field.as_deref() {
        Some("main" | "master") => {
            active_channel = Some("main".to_string());
            main = Some(status.clone());
        }
        Some("stable" | "release") => {
            active_channel = Some("stable".to_string());
            stable = Some(status.clone());
        }
        Some(other) => {
            active_channel = Some(other.to_string());
            match branch_field.as_deref() {
                Some("main" | "master") => main = Some(status.clone()),
                Some("stable" | "release") => stable = Some(status.clone()),
                _ => {}
            }
        }
        None => match branch_field.as_deref() {
            Some("main" | "master") => {
                active_channel = Some("main".to_string());
                main = Some(status.clone());
            }
            Some("stable" | "release") => {
                active_channel = Some("stable".to_string());
                stable = Some(status.clone());
            }
            _ => {
                active_channel = None;
                if is_rollback || status.version.is_some() {
                    stable = Some(status.clone());
                } else {
                    main = Some(status.clone());
                }
            }
        },
    }

    let (behind, version) = if status.state == HermesChannelState::Behind {
        (status.behind, status.version)
    } else {
        (None, None)
    };

    Some(HermesUpdate {
        stable,
        main,
        active_channel,
        command,
        behind,
        version,
    })
}

fn interpret_response(status: u16, raw: &Value) -> Result<Option<HermesUpdate>, String> {
    match status {
        200 => Ok(parse(raw)),
        404 | 405 => Ok(None),
        _ => Err(format!("The gateway refused the update check (HTTP {status}).")),
    }
}

/// The Hermes update status a gateway reports. A gateway that cannot be asked is an error, so that
/// the answer before it is kept; one whose Hermes or bridge plugin has no such check returns `None`.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_hermes_update(
    state: State<'_, AppState>,
    host_id: String,
) -> Result<Option<HermesUpdate>, String> {
    let cfg = state.snapshot_config()?;
    match state.links.host_link(&cfg, &host_id) {
        Some(link) => {
            match link
                .rpc_call(None, &bridge_method(BRIDGE_RPC_METHOD), json!({}), TIMEOUT)
                .await
            {
                Ok(raw) => Ok(parse(&raw)),
                Err(err) if is_method_not_found(&err) => {
                    let resp = link
                        .native_http(
                            state.gateway.http_client(),
                            Method::GET,
                            NATIVE_ROUTE,
                            None,
                            None,
                            None,
                            TIMEOUT,
                        )
                        .await
                        .map_err(|http_err| http_err.to_string())?;
                    let raw = serde_json::from_str(&resp.body).unwrap_or(Value::Null);
                    interpret_response(resp.status, &raw)
                }
                Err(err) => Err(map_native_err(err)),
            }
        }
        None => {
            let (status, raw) = tokio::time::timeout(
                TIMEOUT,
                state.gateway.host_get_raw(&cfg, &host_id, BRIDGE_ROUTE, &[]),
            )
            .await
            .map_err(|_| "The gateway did not answer in time.".to_string())?
            .map_err(|err| err.to_string())?;
            interpret_response(status, &raw)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        interpret_response, parse, HermesChannelState, HermesChannelStatus, HermesUpdate,
        BRIDGE_RPC_METHOD,
    };
    use serde_json::json;

    fn ch(
        state: HermesChannelState,
        behind: Option<u64>,
        version: Option<&str>,
    ) -> HermesChannelStatus {
        HermesChannelStatus {
            state,
            behind,
            version: version.map(str::to_string),
        }
    }

    #[test]
    fn bridge_rpc_method_name_matches_the_plugin() {
        let plugin = include_str!("../../plugins/iris-gateway-bridge/plugin_rpc.py");
        assert!(
            plugin.contains(&format!("(\"{BRIDGE_RPC_METHOD}\", ")),
            "{BRIDGE_RPC_METHOD} is not registered in plugin_rpc.py"
        );
    }

    #[test]
    fn parses_dual_channel_bridge_payloads_including_current_and_ahead() {
        let raw = json!({
            "bridge": { "version": 1, "plugin_version": "0.19.0" },
            "current_version": "1.2.0",
            "active_channel": "stable",
            "channels": {
                "stable": { "state": "current", "behind": 0, "version": "1.2.0" },
                "main": { "state": "behind", "behind": 14, "version": null }
            },
            "update_available": false,
            "behind": 0,
            "source_version": "1.2.0",
            "rollback_to": null,
            "update_command": "hermes update"
        });
        let parsed = parse(&raw).expect("dual-channel update");
        assert_eq!(
            parsed,
            HermesUpdate {
                stable: Some(ch(HermesChannelState::Current, Some(0), Some("1.2.0"))),
                main: Some(ch(HermesChannelState::Behind, Some(14), None)),
                active_channel: Some("stable".into()),
                command: Some("hermes update".into()),
                behind: None,
                version: None,
            }
        );

        // Verify camelCase wire serialization.
        let wire = serde_json::to_value(&parsed).expect("serialize");
        assert_eq!(
            wire,
            json!({
                "stable": { "state": "current", "behind": 0, "version": "1.2.0" },
                "main": { "state": "behind", "behind": 14, "version": null },
                "activeChannel": "stable",
                "command": "hermes update",
                "behind": null,
                "version": null
            })
        );

        // Ahead on stable, behind on main with active_channel = main.
        let ahead_raw = json!({
            "active_channel": "main",
            "channels": {
                "stable": { "state": "ahead", "behind": 0, "version": "1.2.0" },
                "main": { "state": "behind", "behind": 6, "version": null }
            },
            "update_command": "hermes update"
        });
        assert_eq!(
            parse(&ahead_raw),
            Some(HermesUpdate {
                stable: Some(ch(HermesChannelState::Ahead, Some(0), Some("1.2.0"))),
                main: Some(ch(HermesChannelState::Behind, Some(6), None)),
                active_channel: Some("main".into()),
                command: Some("hermes update".into()),
                behind: Some(6),
                version: None,
            })
        );

        // Uncountable behind (-1 / null) with release tag on stable.
        let uncountable = json!({
            "active_channel": "stable",
            "channels": {
                "stable": { "state": "behind", "behind": null, "version": "2.4.0" },
                "main": { "state": "unknown", "behind": null, "version": null }
            },
            "update_command": "hermes update"
        });
        assert_eq!(
            parse(&uncountable),
            Some(HermesUpdate {
                stable: Some(ch(HermesChannelState::Behind, None, Some("2.4.0"))),
                main: Some(ch(HermesChannelState::Unknown, None, None)),
                active_channel: Some("stable".into()),
                command: Some("hermes update".into()),
                behind: None,
                version: Some("2.4.0".into()),
            })
        );
    }

    #[test]
    fn dual_channel_returns_none_when_unsupported_or_both_unknown() {
        assert_eq!(parse(&json!({ "bridge": { "version": 1 }, "supported": false })), None);
        assert_eq!(
            parse(&json!({
                "active_channel": "stable",
                "channels": {
                    "stable": { "state": "unknown", "behind": null, "version": null },
                    "main": { "state": "unknown", "behind": null, "version": null }
                },
                "update_command": "hermes update"
            })),
            None
        );
    }

    #[test]
    fn single_channel_native_fallback_maps_channel_or_branch() {
        // Native check tracking stable, up to date (behind: 0) still returns Some.
        assert_eq!(
            parse(&json!({
                "update_available": false,
                "behind": 0,
                "channel": "stable",
                "source_version": "2.5.0",
                "update_command": "hermes update"
            })),
            Some(HermesUpdate {
                stable: Some(ch(HermesChannelState::Current, Some(0), Some("2.5.0"))),
                main: None,
                active_channel: Some("stable".into()),
                command: Some("hermes update".into()),
                behind: None,
                version: None,
            })
        );

        // Native check tracking main via `branch` field.
        assert_eq!(
            parse(&json!({
                "update_available": true,
                "behind": 9,
                "branch": "main",
                "update_command": "hermes update"
            })),
            Some(HermesUpdate {
                stable: None,
                main: Some(ch(HermesChannelState::Behind, Some(9), None)),
                active_channel: Some("main".into()),
                command: Some("hermes update".into()),
                behind: Some(9),
                version: None,
            })
        );
    }

    #[test]
    fn legacy_0_17_bridge_and_http_status_handling() {
        let with_bridge = json!({
            "bridge": { "version": 1 },
            "update_available": true,
            "behind": 5,
            "source_version": "2.5.0",
            "rollback_to": null,
            "update_command": "hermes update"
        });
        let legacy = json!({
            "update_available": true,
            "behind": 5,
            "source_version": "2.5.0",
            "rollback_to": null,
            "update_command": "hermes update"
        });
        let expected = Ok(Some(HermesUpdate {
            stable: Some(ch(HermesChannelState::Behind, Some(5), Some("2.5.0"))),
            main: None,
            active_channel: None,
            command: Some("hermes update".into()),
            behind: Some(5),
            version: Some("2.5.0".into()),
        }));
        assert_eq!(interpret_response(200, &with_bridge), expected);
        assert_eq!(interpret_response(200, &legacy), expected);

        // Legacy main-only (no source_version).
        assert_eq!(
            parse(&json!({
                "update_available": true,
                "behind": 12,
                "source_version": null,
                "update_command": "hermes update"
            })),
            Some(HermesUpdate {
                stable: None,
                main: Some(ch(HermesChannelState::Behind, Some(12), None)),
                active_channel: None,
                command: Some("hermes update".into()),
                behind: Some(12),
                version: None,
            })
        );

        // -1: behind by a number Hermes could not count.
        assert_eq!(
            parse(&json!({
                "update_available": true,
                "behind": -1,
                "source_version": "2.4.0"
            })),
            Some(HermesUpdate {
                stable: Some(ch(HermesChannelState::Behind, None, Some("2.4.0"))),
                main: None,
                active_channel: None,
                command: None,
                behind: None,
                version: Some("2.4.0".into()),
            })
        );

        // rollback_to maps to Ahead on stable (never Behind).
        assert_eq!(
            parse(&json!({
                "update_available": true,
                "behind": 1,
                "rollback_to": "2.3.0"
            })),
            Some(HermesUpdate {
                stable: Some(ch(HermesChannelState::Ahead, Some(0), Some("2.3.0"))),
                main: None,
                active_channel: None,
                command: None,
                behind: None,
                version: None,
            })
        );

        // Up-to-date (behind: 0) returns Some(Current).
        assert_eq!(
            parse(&json!({ "update_available": false, "behind": 0 })),
            Some(HermesUpdate {
                stable: None,
                main: Some(ch(HermesChannelState::Current, Some(0), None)),
                active_channel: None,
                command: None,
                behind: None,
                version: None,
            })
        );

        // 404/405 map cleanly to None; 502 maps to Err.
        let bridge_404 = json!({
            "error": {
                "message": "This Hermes has no update check.",
                "type": "iris_bridge_error",
                "code": "update_check_unavailable"
            }
        });
        assert_eq!(interpret_response(404, &bridge_404), Ok(None));
        assert_eq!(interpret_response(404, &json!({})), Ok(None));
        assert_eq!(interpret_response(405, &json!(null)), Ok(None));
        assert!(interpret_response(
            502,
            &json!({
                "error": {
                    "message": "The Hermes update check failed.",
                    "type": "iris_bridge_error",
                    "code": "update_check_failed"
                }
            })
        )
        .is_err());
    }

    #[test]
    fn unknown_and_empty_payloads_return_none() {
        for raw in [
            json!({ "update_available": false, "behind": null, "message": "Couldn't reach the update source" }),
            json!({ "update_available": false, "behind": 0, "error": "rate limited" }),
            json!({}),
            json!(null),
        ] {
            assert_eq!(parse(&raw), None, "{raw}");
        }
    }
}
