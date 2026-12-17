//! Live voice: the gateway's `/api/audio/voice-live/*` routes, reached over the same
//! ticket-authenticated loopback request as every other native route.
//!
//! The gateway owns the vendor credentials (subscription sign-ins and API keys) and answers a
//! session request with what one call needs: a WebRTC answer, or a short-lived single-use grant.
//! That answer is the only voice credential the webview ever holds. The gateway ticket and
//! bearer token stay here.

use crate::native_gateway::{map_native_err, profile_query};
use crate::AppState;
use crate::IrisState as State;
use reqwest::Method;
use serde_json::Value;
use std::time::Duration;

const ROUTE_PREFIX: &str = "/api/audio/voice-live";
/// Above the gateway's whole call-start budget (40 s, credential fallbacks included), so a
/// session it opens is never answered after this wait gave up.
const SESSION_TIMEOUT: Duration = Duration::from_secs(45);
const TIMEOUT: Duration = Duration::from_secs(25);

/// What the gateway said when it refused: FastAPI's `detail`, a sentence or an object with one.
fn refusal(status: u16, body: &str) -> String {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("detail").cloned())
        .unwrap_or(Value::Null);
    detail
        .as_str()
        .or_else(|| detail.get("message").and_then(Value::as_str))
        .map(str::to_string)
        .unwrap_or_else(|| match status {
            404 => "This gateway has no live voice. Update Hermes on the host.".to_string(),
            _ => format!("The gateway refused the voice request (HTTP {status})."),
        })
}

/// One live-voice request for an agent's profile. `action` is `status`, `session` or `release`.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn voice_live(
    state: State<'_, AppState>,
    agent_id: String,
    action: String,
    body: Option<Value>,
) -> Result<Value, String> {
    let (method, timeout) = match action.as_str() {
        "status" => (Method::GET, TIMEOUT),
        "session" => (Method::POST, SESSION_TIMEOUT),
        "release" => (Method::POST, TIMEOUT),
        _ => return Err("Unknown voice request.".to_string()),
    };
    let cfg = state.snapshot_config()?;
    let (host_link, profile) = state.links.host_link_for_agent(&cfg, &agent_id).ok_or_else(|| {
        "Live voice needs a gateway on this computer that Iris reaches over its session connection."
            .to_string()
    })?;
    let query = profile_query(profile.as_deref());
    let separator = if query.is_empty() { "" } else { "?" };
    let path = format!("{ROUTE_PREFIX}/{action}{separator}{query}");
    let resp = host_link
        .native_http(
            state.gateway.http_client(),
            method,
            &path,
            profile.as_deref(),
            body.as_ref(),
            None,
            timeout,
        )
        .await
        .map_err(map_native_err)?;
    if !(200..300).contains(&resp.status) {
        return Err(refusal(resp.status, &resp.body));
    }
    serde_json::from_str(&resp.body).map_err(|_| "The gateway's voice answer was not valid.".to_string())
}

#[cfg(test)]
mod tests {
    use super::refusal;

    #[test]
    fn refusal_reads_a_sentence_or_a_structured_detail() {
        assert_eq!(refusal(503, r#"{"detail":"no ChatGPT sign-in"}"#), "no ChatGPT sign-in");
        assert_eq!(
            refusal(502, r#"{"detail":{"kind":"api_key_rejected","message":"The key was rejected.","key":"OPENAI_API_KEY"}}"#),
            "The key was rejected."
        );
    }

    #[test]
    fn refusal_without_a_detail_names_the_likely_cause() {
        assert!(refusal(404, "Not Found").contains("Update Hermes"));
        assert!(refusal(500, "").contains("HTTP 500"));
    }
}
