//! How much of each signed-in subscription is used, as Hermes reports it.
//!
//! Hermes attaches plan limits (percent used and reset time) to the provider rows of its stock
//! model list. It answers from its own cache and refreshes that cache in the background, so a
//! read never waits for a provider. Only the display fields below leave this module.
//!
//! A usage source is an address of the user's own that reports more: providers Hermes has no
//! figures for, and every account of a provider (format: docs/models.md, Account usage).

use crate::config::IrisConfig;
use crate::gateway::GatewayError;
use crate::AppState;
use crate::IrisState as State;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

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

async fn gateway_usage(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<Vec<ProviderUsage>, String> {
    if let Some(options) =
        crate::native_gateway::get_raw_model_options_native(state, cfg, agent_id).await?
    {
        return Ok(parse_usage(&options));
    }
    match state
        .gateway
        .agent_json(cfg, agent_id, Method::GET, "/api/model/options", None)
        .await
    {
        Ok(options) => Ok(parse_usage(&options)),
        Err(GatewayError::Api { status: 404 | 405, .. }) => Ok(Vec::new()),
        Err(err) => Err(err.to_string()),
    }
}

// --- A usage source of the user's own ----------------------------------------------------------

const SOURCE_TIMEOUT: Duration = Duration::from_secs(5);
const SOURCE_MAX_BYTES: usize = 256 * 1024;
const SOURCE_MAX_URL_CHARS: usize = 2048;

/// Validate a usage-source URL consistently across `save_ui_preferences`, `check_usage_source`,
/// and `get_account_usage`. An empty string clears the configured source.
pub fn validate_usage_source_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.chars().count() > SOURCE_MAX_URL_CHARS
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("Enter a valid http:// or https:// address.".to_string());
    }
    let url = reqwest::Url::parse(trimmed)
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https"))
        .ok_or_else(|| "Enter an address that starts with http:// or https://.".to_string())?;
    crate::loopback::validate_probe_url_host(&url).map_err(|err| match err {
        crate::loopback::ProbeTargetError::InvalidUrl(msg) => msg,
        crate::loopback::ProbeTargetError::BlockedAddress(_) => {
            "This address is not allowed for a usage source.".to_string()
        }
        crate::loopback::ProbeTargetError::ResolveFailed
        | crate::loopback::ProbeTargetError::ConnectionRefused => {
            "The usage source does not answer.".to_string()
        }
    })?;
    Ok(trimmed.to_string())
}

#[derive(Debug, Deserialize)]
struct SourceAnswer {
    providers: Vec<SourceProvider>,
}

#[derive(Debug, Deserialize)]
struct SourceProvider {
    provider: String,
    name: Option<String>,
    accounts: Vec<SourceAccount>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceAccount {
    label: String,
    /// The login's address, to recognise it among the gateway's logins. It goes no further.
    email: Option<String>,
    as_of: Option<String>,
    #[serde(default)]
    windows: Vec<SourceWindow>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceWindow {
    label: String,
    used_percent: f64,
    resets_at: Option<String>,
    scope: Option<String>,
}

fn short(value: &str) -> String {
    value.trim().chars().take(160).collect()
}

impl SourceAccount {
    fn usage(&self) -> AccountUsage {
        let windows: Vec<UsageWindow> = self
            .windows
            .iter()
            .filter(|w| w.used_percent.is_finite())
            .map(|w| UsageWindow {
                label: short(&w.label),
                used_percent: w.used_percent.clamp(0.0, 100.0),
                resets_at: w.resets_at.as_deref().map(short),
                scope: w.scope.as_deref().map_or_else(|| "account".to_string(), short),
            })
            .collect();
        let full = windows.iter().find(|w| w.scope != "model" && w.used_percent >= 100.0);
        AccountUsage {
            id: format!("source:{}", short(&self.label)),
            label: short(&self.label),
            state: match (full.is_some(), windows.is_empty()) {
                (true, _) => "limited",
                (false, false) => "ready",
                (false, true) => "unknown",
            }
            .to_string(),
            resets_at: full.and_then(|w| w.resets_at.clone()),
            windows,
            as_of: self.as_of.as_deref().map(short),
        }
    }

    fn is_login(&self, account: &AccountUsage) -> bool {
        let label = account.label.trim();
        !label.is_empty()
            && (self.label.trim().eq_ignore_ascii_case(label)
                || self.email.as_deref().is_some_and(|email| email.trim().eq_ignore_ascii_case(label)))
    }
}

/// The accounts of one provider that both sides know: the source has the figures and names, the
/// gateway the order in which Hermes uses the logins and which of them cannot be used now.
fn merge_accounts(gateway: Vec<AccountUsage>, source: &[SourceAccount]) -> Vec<AccountUsage> {
    let mut left: Vec<&SourceAccount> = source.iter().collect();
    let mut found: Vec<Option<&SourceAccount>> = gateway
        .iter()
        .map(|account| {
            let at = left.iter().position(|candidate| candidate.is_login(account))?;
            Some(left.remove(at))
        })
        .collect();
    // One login left over on each side: the same one under two names.
    if left.len() == 1 && found.iter().filter(|f| f.is_none()).count() == 1 {
        if let Some(slot) = found.iter_mut().find(|f| f.is_none()) {
            *slot = left.pop();
        }
    }
    let mut merged: Vec<AccountUsage> = gateway
        .into_iter()
        .zip(found)
        .filter_map(|(account, found)| match found {
            Some(source) => {
                let mut usage = source.usage();
                if matches!(account.state.as_str(), "limited" | "unavailable") {
                    usage.state = account.state;
                    usage.resets_at = account.resets_at.or(usage.resets_at);
                }
                Some(usage)
            }
            // Without a name there is nothing to tell it from the source's accounts.
            None => (!account.label.is_empty()).then_some(account),
        })
        .collect();
    merged.extend(left.into_iter().map(SourceAccount::usage));
    merged
}

fn merge_source(gateway: Vec<ProviderUsage>, source: Vec<SourceProvider>) -> Vec<ProviderUsage> {
    let mut source = source;
    let mut merged: Vec<ProviderUsage> = gateway
        .into_iter()
        .map(|provider| {
            match source.iter().position(|s| s.provider.trim() == provider.provider) {
                Some(at) => {
                    let known = source.remove(at);
                    ProviderUsage {
                        accounts: merge_accounts(provider.accounts, &known.accounts),
                        ..provider
                    }
                }
                None => provider,
            }
        })
        .collect();
    merged.extend(source.into_iter().filter(|s| !s.accounts.is_empty()).map(|s| {
        let provider = short(&s.provider);
        ProviderUsage {
            name: s.name.as_deref().map_or_else(|| provider.clone(), short),
            provider,
            accounts: s.accounts.iter().map(SourceAccount::usage).collect(),
        }
    }));
    merged
}

async fn read_source(url: &str) -> Result<Vec<SourceProvider>, String> {
    let validated = validate_usage_source_url(url)?;
    if validated.is_empty() {
        return Err("Enter an address that starts with http:// or https://.".to_string());
    }
    let url = reqwest::Url::parse(&validated)
        .map_err(|_| "Enter an address that starts with http:// or https://.".to_string())?;
    let addrs = crate::loopback::resolve_probe_addrs(&url).await.map_err(|err| match err {
        crate::loopback::ProbeTargetError::InvalidUrl(msg) => msg,
        crate::loopback::ProbeTargetError::BlockedAddress(_) => {
            "This address is not allowed for a usage source.".to_string()
        }
        crate::loopback::ProbeTargetError::ResolveFailed
        | crate::loopback::ProbeTargetError::ConnectionRefused => {
            "The usage source does not answer.".to_string()
        }
    })?;
    let client = crate::loopback::pinned_probe_client(
        &url,
        addrs,
        SOURCE_TIMEOUT,
        SOURCE_TIMEOUT,
        false,
        None,
    )
    .map_err(|_| "This address cannot be read.")?;
    // The address may hold a key: errors name what went wrong, never the address.
    let mut resp = client.get(url).send().await.map_err(|err| {
        if err.is_timeout() { "The usage source did not answer in time." } else { "The usage source does not answer." }
    })?;
    if !resp.status().is_success() {
        return Err(format!("The usage source answered with status {}.", resp.status().as_u16()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| "The usage source stopped answering.")? {
        body.extend_from_slice(&chunk);
        if body.len() > SOURCE_MAX_BYTES {
            return Err("The usage source answered with too much data.".to_string());
        }
    }
    serde_json::from_slice::<SourceAnswer>(&body)
        .map(|answer| answer.providers)
        .map_err(|_| "The usage source did not answer in the expected format.".to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_account_usage(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<Vec<ProviderUsage>, String> {
    let cfg = state.snapshot_config()?;
    let url = cfg.ui.usage_source.trim();
    if url.is_empty() {
        return gateway_usage(&state, &cfg, &agent_id).await;
    }
    match tokio::join!(gateway_usage(&state, &cfg, &agent_id), read_source(url)) {
        (gateway, Ok(source)) => Ok(merge_source(gateway.unwrap_or_default(), source)),
        (gateway, Err(_)) => gateway,
    }
}

/// Read a usage source before it is saved: how many accounts it reports, or what is wrong.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn check_usage_source(url: String) -> Result<usize, String> {
    let providers = read_source(url.trim()).await?;
    Ok(providers.iter().map(|p| p.accounts.len()).sum())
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

    fn source(value: Value) -> Vec<SourceProvider> {
        serde_json::from_value::<SourceAnswer>(value).unwrap().providers
    }

    fn account(label: &str, state: &str) -> AccountUsage {
        AccountUsage {
            id: format!("fp:{label}"),
            label: label.to_string(),
            state: state.to_string(),
            resets_at: None,
            windows: Vec::new(),
            as_of: None,
        }
    }

    #[test]
    fn a_source_adds_figures_in_the_order_hermes_uses_the_logins() {
        let gateway = vec![
            ProviderUsage {
                provider: "provider-alpha".into(),
                name: "Alpha".into(),
                accounts: vec![account("two@example.test", "limited"), account("one@example.test", "unknown")],
            },
            ProviderUsage { provider: "provider-beta".into(), name: "Beta".into(), accounts: vec![account("", "ready")] },
        ];
        let merged = merge_source(gateway, source(json!({ "providers": [
            { "provider": "provider-alpha", "accounts": [
                { "label": "One", "email": "One@example.test", "windows": [{ "label": "Weekly", "usedPercent": 12 }] },
                { "label": "Two", "email": "two@example.test", "windows": [{ "label": "Weekly", "usedPercent": 40 }] },
                { "label": "Three", "windows": [
                    { "label": "Weekly", "usedPercent": 130, "resetsAt": "2030-01-01T10:00:00Z" },
                    { "label": "One model", "usedPercent": 3, "scope": "model" } ] }
            ] },
            { "provider": "provider-gamma", "name": "Gamma", "accounts": [{ "label": "Gamma" }] },
            { "provider": "provider-empty", "accounts": [] }
        ] })));

        assert_eq!(
            merged.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
            ["Alpha", "Beta", "Gamma"]
        );
        let alpha: Vec<_> = merged[0].accounts.iter().map(|a| (a.label.as_str(), a.state.as_str())).collect();
        assert_eq!(alpha, [("Two", "limited"), ("One", "ready"), ("Three", "limited")]);
        assert_eq!(merged[0].accounts[2].windows[0].used_percent, 100.0);
        assert_eq!(merged[0].accounts[2].resets_at.as_deref(), Some("2030-01-01T10:00:00Z"));
        assert_eq!(merged[2].accounts[0].state, "unknown");
        assert!(!serde_json::to_string(&merged).unwrap().contains("example.test"));
    }

    #[test]
    fn logins_that_cannot_be_matched_are_neither_guessed_nor_shown_twice() {
        let one = source(json!({ "providers": [{ "provider": "p", "accounts": [
            { "label": "Main", "email": "main@example.test" }, { "label": "Spare" } ] }] }));
        let labels = |accounts: Vec<AccountUsage>| accounts.into_iter().map(|a| a.label).collect::<Vec<_>>();
        // The last one on each side is the same login under two names.
        let gateway = vec![account("device login", "ready"), account("main@example.test", "ready")];
        assert_eq!(labels(merge_accounts(gateway, &one[0].accounts)), ["Spare", "Main"]);
        // A nameless login gives way to the named ones; a named one that is unknown stays.
        assert_eq!(labels(merge_accounts(vec![account("", "ready")], &one[0].accounts)), ["Main", "Spare"]);
        assert_eq!(labels(merge_accounts(vec![account("other", "ready")], &one[0].accounts)), ["other", "Main", "Spare"]);
    }

    async fn answer_once(response: String) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/usage", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::with_capacity(512);
            let mut chunk = [0u8; 1024];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") && request.len() < 16 * 1024 {
                match stream.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => request.extend_from_slice(&chunk[..n]),
                }
            }
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.shutdown().await;
        });
        url
    }

    #[tokio::test]
    async fn reads_a_source_and_says_what_is_wrong_with_one() {
        let ok = |body: &str| format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        let good = ok(r#"{"providers":[{"provider":"p","accounts":[{"label":"One"},{"label":"Two"}]}]}"#);
        assert_eq!(check_usage_source(answer_once(good).await).await, Ok(2));

        for (response, words) in [
            (ok("<html>"), "expected format"),
            (ok(&" ".repeat(SOURCE_MAX_BYTES + 1)), "too much data"),
            ("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into(), "status 302"),
        ] {
            let error = check_usage_source(answer_once(response).await).await.unwrap_err();
            assert!(error.contains(words), "{error}");
        }
        assert!(check_usage_source("file:///etc/hosts".into()).await.unwrap_err().contains("http://"));
    }

    #[tokio::test]
    async fn blocks_metadata_and_link_local_usage_sources_while_allowing_loopback_lan_and_cgnat() {
        for blocked in [
            "http://169.254.169.254/latest/meta-data/",
            "http://2852039166/latest/meta-data/",
            "http://[fe80::1]/usage",
            "http://[::ffff:169.254.169.254]/usage",
            "http://0.0.0.0:8080/usage",
            "http://[::]:8080/usage",
            "http://224.0.0.1/usage",
            "http://metadata.google.internal/computeMetadata/v1/",
        ] {
            let err = validate_usage_source_url(blocked).unwrap_err();
            assert!(err.contains("not allowed"), "{blocked}: {err}");
            let check_err = check_usage_source(blocked.into()).await.unwrap_err();
            assert!(check_err.contains("not allowed"), "{blocked}: {check_err}");
            assert!(!check_err.contains(blocked), "error must not echo URL: {check_err}");
        }

        // Empty clears the setting; loopback, LAN, and CGNAT/private-network URLs remain valid.
        assert_eq!(validate_usage_source_url("   ").unwrap(), "");
        for allowed in [
            "http://127.0.0.1:8787/usage",
            "http://[::1]:8787/usage",
            "http://localhost:8787/usage?token=demo",
            "http://192.168.1.50:8787/usage",
            "http://10.0.0.5:8787/usage",
            "http://100.64.0.10:8787/usage",
            "https://usage.example.com/feed",
        ] {
            assert_eq!(validate_usage_source_url(allowed).unwrap(), allowed);
        }
    }
}
