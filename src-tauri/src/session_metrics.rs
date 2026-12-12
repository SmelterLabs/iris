//! Context, token and prompt-cache figures for one session, for the status bar.
//!
//! Served by the optional `iris-gateway-bridge` route `GET /api/iris/sessions/{id}/metrics`.
//! A gateway without the plugin answers 404, which is reported as `bridge_available: false`
//! rather than as an error, so the status bar shows a dash and says what is needed.
//!
//! The answer is rebuilt from an allow-list of numbers and short labels; anything else the
//! gateway sent is dropped. The bearer token is attached in `GatewayClient` and never returned.

use crate::config::IrisConfig;
use crate::gateway::{GatewayClient, GatewayError};
use crate::provider_auth::{is_bridge_absent, validate_path_id};
use crate::AppState;
use reqwest::Method;
use serde::Serialize;
use serde_json::Value;
use crate::IrisState as State;

const SOURCES: [&str; 4] = ["live", "last_turn", "stored", "none"];

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionTokenCounts {
    /// Prompt tokens that were not served from the cache.
    pub input: Option<u64>,
    /// The whole prompt, cached tokens included.
    pub prompt: Option<u64>,
    pub output: Option<u64>,
    pub cache_read: Option<u64>,
    pub cache_write: Option<u64>,
    pub reasoning: Option<u64>,
    pub total: Option<u64>,
    pub api_calls: Option<u64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionContext {
    pub used: u64,
    pub max: u64,
    /// The prompt size is an estimate, not the provider's own usage report.
    pub estimated: bool,
    /// The limit is the gateway's default for a model whose window no source declares.
    pub max_defaulted: bool,
    pub compressions: u64,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionCache {
    /// Epoch seconds on the gateway's clock; `0` means certainly cold; `None` means unknown.
    pub warm_until: Option<f64>,
    pub tier: Option<String>,
    pub confidence: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionMetrics {
    /// False when the gateway does not have the bridge plugin's metrics route.
    pub bridge_available: bool,
    /// `live`, `last_turn`, `stored` or `none`.
    pub source: String,
    pub captured_at: Option<f64>,
    /// The gateway's clock when it answered, to turn `warm_until` into time left.
    pub gateway_now: Option<f64>,
    pub model: Option<String>,
    pub provider: Option<String>,
    /// `turn` for one turn's counters, `session` for the session's running totals.
    pub token_scope: String,
    pub tokens: SessionTokenCounts,
    pub context: Option<SessionContext>,
    pub cache: SessionCache,
}

impl SessionMetrics {
    pub fn bridge_absent() -> Self {
        Self {
            bridge_available: false,
            source: "none".to_string(),
            captured_at: None,
            gateway_now: None,
            model: None,
            provider: None,
            token_scope: "turn".to_string(),
            tokens: SessionTokenCounts::default(),
            context: None,
            cache: SessionCache::default(),
        }
    }
}

fn label(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(200).collect())
}

/// A finite, non-negative number; anything else is unknown.
fn number(val: Option<&Value>) -> Option<f64> {
    val.and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0)
}

fn count(val: Option<&Value>) -> Option<u64> {
    number(val).map(|n| n as u64)
}

fn parse_tokens(raw: Option<&Value>) -> SessionTokenCounts {
    let Some(raw) = raw else {
        return SessionTokenCounts::default();
    };
    SessionTokenCounts {
        input: count(raw.get("input")),
        prompt: count(raw.get("prompt")),
        output: count(raw.get("output")),
        cache_read: count(raw.get("cache_read")),
        cache_write: count(raw.get("cache_write")),
        reasoning: count(raw.get("reasoning")),
        total: count(raw.get("total")),
        api_calls: count(raw.get("api_calls")),
    }
}

/// Context occupancy only when both figures are present and the limit is positive. `used` is kept as
/// reported: a prompt counted above the limit means the limit is wrong, which the tooltip says.
fn parse_context(raw: Option<&Value>) -> Option<SessionContext> {
    let raw = raw?;
    let used = count(raw.get("used"))?;
    let max = count(raw.get("max")).filter(|m| *m > 0)?;
    Some(SessionContext {
        used,
        max,
        estimated: raw.get("estimated").and_then(Value::as_bool).unwrap_or(false),
        max_defaulted: raw.get("max_defaulted").and_then(Value::as_bool).unwrap_or(false),
        compressions: count(raw.get("compressions")).unwrap_or(0),
    })
}

fn parse_cache(raw: Option<&Value>) -> SessionCache {
    let Some(raw) = raw else {
        return SessionCache::default();
    };
    SessionCache {
        warm_until: number(raw.get("warm_until")),
        tier: label(raw.get("tier")),
        confidence: label(raw.get("confidence")),
        reason: label(raw.get("reason")),
    }
}

pub fn parse_metrics(raw: &Value) -> SessionMetrics {
    let source = label(raw.get("source"))
        .filter(|s| SOURCES.contains(&s.as_str()))
        .unwrap_or_else(|| "none".to_string());
    let token_scope = match raw.get("token_scope").and_then(Value::as_str) {
        Some("session") => "session",
        _ => "turn",
    };
    SessionMetrics {
        bridge_available: true,
        source,
        captured_at: number(raw.get("captured_at")),
        gateway_now: number(raw.get("now")),
        model: label(raw.get("model")),
        provider: label(raw.get("provider")),
        token_scope: token_scope.to_string(),
        tokens: parse_tokens(raw.get("tokens")),
        context: parse_context(raw.get("context")),
        cache: parse_cache(raw.get("cache")),
    }
}

pub async fn fetch_session_metrics(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
) -> Result<SessionMetrics, GatewayError> {
    let path = format!("/api/iris/sessions/{session_id}/metrics");
    match gateway
        .agent_json(cfg, agent_id, Method::GET, &path, None)
        .await
    {
        Ok(raw) => Ok(parse_metrics(&raw)),
        Err(err) if is_bridge_absent(&err) => Ok(SessionMetrics::bridge_absent()),
        Err(err) => Err(err),
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_session_metrics(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
) -> Result<SessionMetrics, String> {
    let session_id = validate_path_id("session id", &session_id)?;
    let cfg = state.snapshot_config()?;
    if let Some(metrics) =
        crate::native_gateway::get_session_metrics_native(&state, &cfg, &agent_id, &session_id)
            .await?
    {
        return Ok(metrics);
    }
    fetch_session_metrics(&state.gateway, &cfg, &agent_id, &session_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn full() -> Value {
        json!({
            "bridge": { "version": 1 },
            "now": 1_700_000_000.5,
            "session_id": "sess-1",
            "source": "last_turn",
            "captured_at": 1_699_999_990.0,
            "model": "alpha-large",
            "provider": "provider-alpha",
            "token_scope": "turn",
            "tokens": {
                "input": 1200, "prompt": 84000, "output": 640, "cache_read": 80000,
                "cache_write": 2800, "reasoning": 120, "total": 84640, "api_calls": 2
            },
            "context": { "used": 84000, "max": 200000, "estimated": false, "compressions": 1 },
            "cache": { "warm_until": 1_700_000_300.0, "tier": "5m", "confidence": "declared", "reason": "requested" },
            "system_prompt": "never forwarded"
        })
    }

    #[test]
    fn parses_a_complete_answer() {
        let metrics = parse_metrics(&full());
        assert!(metrics.bridge_available);
        assert_eq!(metrics.source, "last_turn");
        assert_eq!(metrics.gateway_now, Some(1_700_000_000.5));
        assert_eq!(metrics.model.as_deref(), Some("alpha-large"));
        assert_eq!(metrics.tokens.cache_read, Some(80000));
        assert_eq!(
            metrics.context,
            Some(SessionContext {
                used: 84000,
                max: 200000,
                estimated: false,
                max_defaulted: false,
                compressions: 1
            })
        );
        assert_eq!(metrics.cache.warm_until, Some(1_700_000_300.0));
        assert_eq!(metrics.cache.tier.as_deref(), Some("5m"));
    }

    #[test]
    fn unknown_fields_never_reach_the_webview() {
        let serialized = serde_json::to_string(&parse_metrics(&full())).expect("serialize");
        assert!(!serialized.contains("never forwarded"));
        assert!(serialized.contains("\"bridgeAvailable\":true"));
        assert!(serialized.contains("\"cacheRead\":80000"));
    }

    #[test]
    fn missing_figures_stay_unknown_instead_of_becoming_zero() {
        let metrics = parse_metrics(&json!({
            "source": "stored",
            "token_scope": "session",
            "tokens": { "output": 20, "reasoning": null, "input": "many" },
            "context": null,
            "cache": { "warm_until": null, "reason": "no_cache_activity" }
        }));
        assert_eq!(metrics.source, "stored");
        assert_eq!(metrics.token_scope, "session");
        assert_eq!(metrics.tokens.output, Some(20));
        assert_eq!(metrics.tokens.reasoning, None);
        assert_eq!(metrics.tokens.input, None);
        assert_eq!(metrics.context, None);
        assert_eq!(metrics.cache.warm_until, None);
        assert_eq!(metrics.cache.reason.as_deref(), Some("no_cache_activity"));
    }

    #[test]
    fn a_cold_cache_is_zero_not_unknown() {
        let metrics = parse_metrics(&json!({ "cache": { "warm_until": 0.0, "reason": "compacted" } }));
        assert_eq!(metrics.cache.warm_until, Some(0.0));
    }

    #[test]
    fn context_needs_a_positive_limit_and_keeps_the_reported_size() {
        assert_eq!(parse_metrics(&json!({ "context": { "used": 10, "max": 0 } })).context, None);
        assert_eq!(parse_metrics(&json!({ "context": { "used": 10 } })).context, None);
        let over = parse_metrics(&json!({ "context": { "used": 500, "max": 200, "max_defaulted": true } }))
            .context
            .expect("context");
        assert_eq!((over.used, over.max, over.max_defaulted), (500, 200, true));
    }

    #[test]
    fn negative_and_unknown_values_are_rejected() {
        let metrics = parse_metrics(&json!({
            "source": "invented",
            "now": -1,
            "tokens": { "output": -5 },
            "cache": { "warm_until": -30 }
        }));
        assert_eq!(metrics.source, "none");
        assert_eq!(metrics.gateway_now, None);
        assert_eq!(metrics.tokens.output, None);
        assert_eq!(metrics.cache.warm_until, None);
    }

    #[test]
    fn bridge_absent_carries_no_figures() {
        let absent = SessionMetrics::bridge_absent();
        assert!(!absent.bridge_available);
        assert_eq!(absent.context, None);
        assert_eq!(absent.cache.warm_until, None);
        assert_eq!(absent.tokens, SessionTokenCounts::default());
    }
}
