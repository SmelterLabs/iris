//! Whether a gateway's Hermes has an update, in Hermes's own words. Iris never looks up a Hermes
//! release itself: a native gateway answers `GET /api/hermes/update/check`, a gateway on the HTTP
//! API answers through the Iris bridge plugin. Hermes keeps its own answer for a day.

use crate::AppState;
use crate::IrisState as State;
use reqwest::Method;
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

const NATIVE_ROUTE: &str = "/api/hermes/update/check";
const BRIDGE_ROUTE: &str = "/api/iris/hermes-update";
/// Hermes may ask its update source before it answers.
const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HermesUpdate {
    /// Commits behind, when Hermes could count them.
    pub behind: Option<u64>,
    /// The release on offer, on a channel that follows releases.
    pub version: Option<String>,
    /// How this installation is updated.
    pub command: Option<String>,
}

/// The update on offer; `None` when Hermes is current or could not tell. A release older than the
/// installed build (`rollback_to`) is not an update.
fn parse(raw: &Value) -> Option<HermesUpdate> {
    let text = |key: &str| {
        raw.get(key).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()).map(str::to_string)
    };
    if raw.get("update_available").and_then(Value::as_bool) != Some(true) || text("rollback_to").is_some() {
        return None;
    }
    Some(HermesUpdate {
        behind: raw.get("behind").and_then(Value::as_u64).filter(|n| *n > 0),
        version: text("source_version"),
        command: text("update_command"),
    })
}

fn interpret_response(status: u16, raw: &Value) -> Result<Option<HermesUpdate>, String> {
    match status {
        200 => Ok(parse(raw)),
        404 | 405 => Ok(None),
        _ => Err(format!("The gateway refused the update check (HTTP {status}).")),
    }
}

/// The Hermes update a gateway reports. A gateway that cannot be asked is an error, so that the
/// answer before it is kept; one whose Hermes or bridge plugin has no such check offers nothing.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_hermes_update(
    state: State<'_, AppState>,
    host_id: String,
) -> Result<Option<HermesUpdate>, String> {
    let cfg = state.snapshot_config()?;
    let (status, raw) = match state.links.host_link(&cfg, &host_id) {
        Some(link) => {
            let resp = link
                .native_http(state.gateway.http_client(), Method::GET, NATIVE_ROUTE, None, None, None, TIMEOUT)
                .await
                .map_err(|err| err.to_string())?;
            (resp.status, serde_json::from_str(&resp.body).unwrap_or(Value::Null))
        }
        None => tokio::time::timeout(TIMEOUT, state.gateway.host_get_raw(&cfg, &host_id, BRIDGE_ROUTE, &[]))
            .await
            .map_err(|_| "The gateway did not answer in time.".to_string())?
            .map_err(|err| err.to_string())?,
    };
    interpret_response(status, &raw)
}

#[cfg(test)]
mod tests {
    use super::{interpret_response, parse, HermesUpdate};
    use serde_json::json;

    #[test]
    fn an_update_carries_what_hermes_says_about_it() {
        assert_eq!(
            parse(&json!({ "update_available": true, "behind": 12, "source_version": null, "update_command": "hermes update" })),
            Some(HermesUpdate { behind: Some(12), version: None, command: Some("hermes update".into()) })
        );
        // -1: behind by a number Hermes could not count.
        assert_eq!(
            parse(&json!({ "update_available": true, "behind": -1, "source_version": "2.4.0" })),
            Some(HermesUpdate { behind: None, version: Some("2.4.0".into()), command: None })
        );
    }

    #[test]
    fn bridge_envelope_and_legacy_responses_both_parse_cleanly() {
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
            behind: Some(5),
            version: Some("2.5.0".into()),
            command: Some("hermes update".into()),
        }));
        assert_eq!(interpret_response(200, &with_bridge), expected);
        assert_eq!(interpret_response(200, &legacy), expected);

        // Both structured iris_bridge_error 404 and bare missing-route 404 map cleanly to None.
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
        assert!(interpret_response(502, &json!({
            "error": {
                "message": "The Hermes update check failed.",
                "type": "iris_bridge_error",
                "code": "update_check_failed"
            }
        })).is_err());
    }

    #[test]
    fn current_unknown_and_older_releases_are_no_update() {
        for raw in [
            json!({ "update_available": false, "behind": 0 }),
            json!({ "update_available": false, "behind": null, "message": "Couldn't reach the update source" }),
            json!({ "update_available": true, "behind": 1, "rollback_to": "2.3.0" }),
            json!({}),
            json!(null),
        ] {
            assert_eq!(parse(&raw), None, "{raw}");
        }
    }
}
