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
    match status {
        200 => Ok(parse(&raw)),
        404 | 405 => Ok(None),
        _ => Err(format!("The gateway refused the update check (HTTP {status}).")),
    }
}

#[cfg(test)]
mod tests {
    use super::{parse, HermesUpdate};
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
