//! How much of each signed-in subscription is used, as Hermes reports it.
//!
//! Hermes attaches plan limits (percent used and reset time) to the provider rows of its stock
//! model list. It answers from its own cache and refreshes that cache in the background, so a
//! read never waits for a provider. Only the display fields below leave this module.

use crate::gateway::GatewayError;
use crate::AppState;
use crate::IrisState as State;
use reqwest::Method;
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub label: String,
    pub used_percent: f64,
    pub resets_at: Option<String>,
    /// `account` caps the whole login; `model` caps one model family only.
    pub scope: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountUsage {
    /// Hermes's own non-secret id of the login; empty for a provider's only login.
    pub id: String,
    pub label: String,
    /// `ready`, `limited`, `unknown` or `unavailable`.
    pub state: String,
    pub resets_at: Option<String>,
    pub windows: Vec<UsageWindow>,
    /// Set when the figures are an earlier reading, because the latest one failed.
    pub as_of: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsage {
    pub provider: String,
    pub name: String,
    /// In the order Hermes tries them.
    pub accounts: Vec<AccountUsage>,
}

fn text(raw: &Value, key: &str) -> Option<String> {
    let value = raw.get(key)?.as_str()?.trim();
    (!value.is_empty()).then(|| value.chars().take(160).collect())
}

fn parse_windows(raw: Option<&Value>) -> Vec<UsageWindow> {
    raw.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|window| {
            Some(UsageWindow {
                label: text(window, "label").unwrap_or_else(|| "Limit".to_string()),
                used_percent: window.get("used_percent")?.as_f64()?.clamp(0.0, 100.0),
                resets_at: text(window, "resets_at"),
                scope: text(window, "scope").unwrap_or_else(|| "account".to_string()),
            })
        })
        .collect()
}

fn parse_account(raw: &Value) -> AccountUsage {
    AccountUsage {
        id: text(raw, "id").unwrap_or_default(),
        label: text(raw, "label").unwrap_or_default(),
        state: text(raw, "state").unwrap_or_else(|| "unknown".to_string()),
        resets_at: text(raw, "resets_at"),
        windows: parse_windows(raw.get("windows")),
        as_of: None,
    }
}

/// The only login of a provider: its windows sit on the row itself, and so does its rate limit.
fn parse_single_account(row: &Value) -> Option<AccountUsage> {
    let usage = row.get("usage");
    let last_known = usage.and_then(|u| u.get("last_known"));
    let limit = row
        .get("limit")
        .filter(|limit| limit.get("scope").and_then(Value::as_str) == Some("account"));
    let pending = row.get("usage_pending").and_then(Value::as_bool) == Some(true);
    let windows = parse_windows(last_known.or(usage).and_then(|u| u.get("windows")));
    if windows.is_empty() && limit.is_none() && !pending {
        return None;
    }
    let state = match (limit.is_some(), windows.is_empty()) {
        (true, _) => "limited",
        (false, false) => "ready",
        (false, true) => "unknown",
    };
    Some(AccountUsage {
        id: String::new(),
        label: String::new(),
        state: state.to_string(),
        resets_at: limit.and_then(|l| text(l, "resets_at")),
        windows,
        as_of: last_known.and_then(|known| text(known, "as_of")),
    })
}

/// The providers of a model list that say anything about their limits, in the list's order.
fn parse_usage(options: &Value) -> Vec<ProviderUsage> {
    options
        .get("providers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let provider = text(row, "slug")?;
            let pooled = row
                .get("usage")
                .and_then(|usage| usage.get("accounts"))
                .and_then(Value::as_array);
            let accounts = match pooled {
                Some(rows) => rows.iter().map(parse_account).collect(),
                None => vec![parse_single_account(row)?],
            };
            Some(ProviderUsage {
                name: text(row, "name").unwrap_or_else(|| provider.clone()),
                provider,
                accounts,
            })
        })
        .collect()
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_account_usage(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<Vec<ProviderUsage>, String> {
    let cfg = state.snapshot_config()?;
    if let Some(options) =
        crate::native_gateway::get_raw_model_options_native(&state, &cfg, &agent_id).await?
    {
        return Ok(parse_usage(&options));
    }
    match state
        .gateway
        .agent_json(&cfg, &agent_id, Method::GET, "/api/model/options", None)
        .await
    {
        Ok(options) => Ok(parse_usage(&options)),
        Err(GatewayError::Api { status: 404 | 405, .. }) => Ok(Vec::new()),
        Err(err) => Err(err.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_single_and_pooled_accounts_and_skips_providers_without_limits() {
        let usage = parse_usage(&json!({ "providers": [
            { "slug": "provider-alpha", "name": "Alpha", "usage": { "accounts": [
                { "id": "fp:1", "label": "Main", "state": "ready", "resets_at": null, "api_key": "hidden",
                  "windows": [{ "label": "Current week", "used_percent": 55.0,
                                "resets_at": "2030-01-02T19:00:00+00:00", "scope": "account" }] },
                { "id": "fp:2", "label": "Spare", "state": "unknown", "windows": [] }
            ] } },
            { "slug": "provider-beta", "name": "Beta", "usage": { "windows": [
                { "label": "Weekly", "used_percent": 140, "resets_at": null, "scope": "account" },
                { "label": "Broken", "used_percent": null }
            ] } },
            { "slug": "provider-gamma", "name": "Gamma" },
            { "slug": "provider-delta", "name": "Delta", "usage": { "on_demand": true } },
            { "name": "No slug", "usage": { "windows": [{ "label": "Weekly", "used_percent": 1 }] } }
        ] }));

        assert_eq!(
            usage.iter().map(|p| p.provider.as_str()).collect::<Vec<_>>(),
            ["provider-alpha", "provider-beta"]
        );
        assert_eq!(usage[0].accounts.len(), 2);
        assert_eq!(usage[0].accounts[0].windows[0].used_percent, 55.0);
        assert_eq!(usage[0].accounts[1].state, "unknown");
        assert!(!serde_json::to_string(&usage).unwrap().contains("hidden"));
        // Out-of-range figures are clamped, and a window without a figure is left out.
        assert_eq!(usage[1].accounts[0].windows.len(), 1);
        assert_eq!(usage[1].accounts[0].windows[0].used_percent, 100.0);
        assert_eq!(usage[1].accounts[0].state, "ready");
    }

    #[test]
    fn keeps_live_limits_pending_reads_and_the_date_of_an_earlier_reading() {
        let usage = parse_usage(&json!({ "providers": [
            { "slug": "limited", "limit": { "scope": "account", "resets_at": "2030-01-01T10:00:00+00:00" } },
            { "slug": "one-model", "limit": { "scope": "models", "models": { "alpha-large": "2030-01-01T10:00:00+00:00" } } },
            { "slug": "pending", "usage_pending": true },
            { "slug": "earlier", "usage": { "windows": [], "last_known": {
                "as_of": "2030-01-01T08:00:00+00:00",
                "windows": [{ "label": "Weekly", "used_percent": 12.5, "scope": "account" }] } } }
        ] }));

        assert_eq!(
            usage.iter().map(|p| (p.provider.as_str(), p.accounts[0].state.as_str())).collect::<Vec<_>>(),
            [("limited", "limited"), ("pending", "unknown"), ("earlier", "ready")]
        );
        assert_eq!(usage[0].accounts[0].resets_at.as_deref(), Some("2030-01-01T10:00:00+00:00"));
        assert_eq!(usage[2].accounts[0].as_of.as_deref(), Some("2030-01-01T08:00:00+00:00"));
        assert!(parse_usage(&json!({})).is_empty());
    }
}
