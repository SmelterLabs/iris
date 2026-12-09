use crate::config::AccountSwitcherConfig;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::process::Command;
use thiserror::Error;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Error)]
pub enum SwitcherError {
    #[error("account switcher is not configured")]
    NotConfigured,
    #[error("account switcher dashboard directory not found: {0}")]
    MissingDashboard(String),
    #[error("failed launching switcher worker: {0}")]
    Spawn(String),
    #[error("switcher command failed: {0}")]
    CommandFailed(String),
    #[error("invalid JSON from switcher: {0}")]
    Parse(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitcherAccount {
    pub key: String,
    pub label: String,
    pub email: String,
    #[serde(default)]
    pub logged_in: Option<bool>,
    #[serde(default)]
    pub unreadable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitcherProviderState {
    pub selected: Option<String>,
    pub state: Option<String>,
    #[serde(default)]
    pub accounts: Vec<SwitcherAccount>,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitcherOperation {
    pub operation_id: Option<String>,
    pub state: Option<String>,
    pub message: Option<String>,
    pub started_at: Option<f64>,
    pub finished_at: Option<f64>,
    pub restarts: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitcherStatus {
    pub configured: bool,
    pub host_id: Option<String>,
    pub setup_needed: bool,
    pub in_progress: bool,
    pub scope: String,
    pub codex: SwitcherProviderState,
    pub claude: SwitcherProviderState,
    pub last_operation: Option<SwitcherOperation>,
    #[serde(default)]
    pub blockers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitcherPreflight {
    pub ok: bool,
    #[serde(default)]
    pub blockers: Vec<String>,
    pub restarts: Option<bool>,
    pub desktop_restarts: Option<bool>,
    pub codex: Option<SwitcherProviderState>,
    pub claude: Option<SwitcherProviderState>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchAccountsRequest {
    pub codex: Option<String>,
    pub claude: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchAccepted {
    pub accepted: bool,
    pub operation_id: String,
}

impl SwitcherStatus {
    pub fn unconfigured() -> Self {
        Self {
            configured: false,
            host_id: None,
            setup_needed: false,
            in_progress: false,
            scope: String::new(),
            codex: SwitcherProviderState {
                selected: None,
                state: None,
                accounts: Vec::new(),
                warnings: Vec::new(),
            },
            claude: SwitcherProviderState {
                selected: None,
                state: None,
                accounts: Vec::new(),
                warnings: Vec::new(),
            },
            last_operation: None,
            blockers: Vec::new(),
        }
    }
}

const PY_BRIDGE_SCRIPT: &str = r#"
import json, os, sys, time, uuid
from pathlib import Path

dashboard_dir = sys.argv[1]
action = sys.argv[2]
payload_raw = sys.argv[3] if len(sys.argv) > 3 else "{}"

sys.path.insert(0, dashboard_dir)
import switch_core as core
import settings as sw_settings
import windows_ops as ops
import worker_launch

def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.flush()

def run_status():
    try:
        with ops.bound_settings():
            ops.recover_abandoned_check()
            last = json.loads(ops.RECEIPT.read_text(encoding="utf-8")) if ops.RECEIPT.is_file() else None
            in_progress = ops.LOCK.exists()
            summary = ops.selection_summary()
            warning = ops.revert_warning(last, summary)
            if warning:
                summary["codex"]["warnings"] = [*summary["codex"].get("warnings", []), warning]
            emit({
                "setup_needed": False,
                "in_progress": in_progress,
                "scope": "All Hermes profiles on this host",
                "codex": summary.get("codex", {}),
                "claude": summary.get("claude", {}),
                "last_operation": last,
                "blockers": ["An account switch is already in progress."] if in_progress else [],
            })
    except sw_settings.SettingsError as exc:
        missing = not sw_settings.settings_path().exists()
        if missing:
            emit({
                "setup_needed": True,
                "in_progress": False,
                "scope": "All Hermes profiles on this host",
                "codex": {"selected": None, "accounts": [], "warnings": []},
                "claude": {"selected": None, "state": "unset", "accounts": [], "warnings": []},
                "last_operation": None,
                "blockers": [],
            })
        else:
            raise exc

def run_preflight():
    with ops.bound_settings():
        ops.recover_abandoned_check()
        try:
            res = ops.preflight(None)
        except (core.SwitchError, sw_settings.SettingsError) as exc:
            summary = ops.selection_summary()
            res = {
                "ok": False,
                "blockers": [str(exc)],
                "restarts": True,
                **summary,
            }
        if ops.LOCK.exists():
            res.setdefault("blockers", []).append("An account switch is already in progress.")
            res["ok"] = False
        emit(res)

def run_switch():
    body = json.loads(payload_raw)
    with ops.bound_settings():
        target = core.normalize_request(body)
        ops.recover_abandoned_check()
        operation_id = uuid.uuid4().hex
        ops.LOCK.parent.mkdir(parents=True, exist_ok=True)
        try:
            with ops.LOCK.open("x", encoding="utf-8") as f:
                json.dump({"operation_id": operation_id, "pid": os.getpid()}, f)
        except FileExistsError:
            raise RuntimeError("An account switch is already in progress.")
        record = {
            "operation_id": operation_id,
            "target": target,
            "settings_sha256": sw_settings.settings_digest(),
            "started_at": time.time(),
            "state": "accepted",
            "message": f"Checking active work before switching to {core.describe(target)}.",
            "standby": False,
        }
        try:
            ops.atomic(ops.RECEIPT, record)
            pythonw = ops.runtime_python().with_name("pythonw.exe")
            if not pythonw.is_file():
                pythonw = ops.runtime_python()
            worker_launch.launch(pythonw, Path(dashboard_dir) / "switch_worker.py", operation_id, ops.ROOT)
        except Exception as exc:
            ops.LOCK.unlink(missing_ok=True)
            record.update(state="failed", message=str(exc))
            ops.atomic(ops.RECEIPT, record)
            raise
        emit({"accepted": True, "operation_id": operation_id})

if action == "status":
    run_status()
elif action == "preflight":
    run_preflight()
elif action == "switch":
    run_switch()
else:
    raise RuntimeError(f"Unknown action: {action}")
"#;

fn run_bridge(
    cfg: &AccountSwitcherConfig,
    action: &str,
    payload: &Value,
) -> Result<Value, SwitcherError> {
    if !cfg.enabled {
        return Err(SwitcherError::NotConfigured);
    }
    if !Path::new(&cfg.dashboard_dir).is_dir() {
        return Err(SwitcherError::MissingDashboard(cfg.dashboard_dir.clone()));
    }

    let mut cmd = Command::new(&cfg.python_path);
    cmd.arg("-c")
        .arg(PY_BRIDGE_SCRIPT)
        .arg(&cfg.dashboard_dir)
        .arg(action)
        .arg(payload.to_string());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let output = cmd
        .output()
        .map_err(|e| SwitcherError::Spawn(e.to_string()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let msg = if !stderr.is_empty() { stderr } else { stdout };
        return Err(SwitcherError::CommandFailed(if msg.is_empty() {
            format!("exit status {}", output.status)
        } else {
            msg
        }));
    }

    Ok(serde_json::from_slice(&output.stdout)?)
}

fn parse_provider(val: &Value) -> SwitcherProviderState {
    let selected = val.get("selected").and_then(Value::as_str).map(ToString::to_string);
    let state = val.get("state").and_then(Value::as_str).map(ToString::to_string);
    let warnings = val
        .get("warnings")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    let accounts = val
        .get("accounts")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|row| {
                    Some(SwitcherAccount {
                        key: row.get("key")?.as_str()?.to_string(),
                        label: row.get("label")?.as_str()?.to_string(),
                        email: row.get("email")?.as_str()?.to_string(),
                        logged_in: row.get("logged_in").and_then(Value::as_bool),
                        unreadable: row
                            .get("unreadable")
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    SwitcherProviderState {
        selected,
        state,
        accounts,
        warnings,
    }
}

fn parse_operation(val: &Value) -> Option<SwitcherOperation> {
    if !val.is_object() {
        return None;
    }
    Some(SwitcherOperation {
        operation_id: val
            .get("operation_id")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        state: val.get("state").and_then(Value::as_str).map(ToString::to_string),
        message: val
            .get("message")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        started_at: val.get("started_at").and_then(Value::as_f64),
        finished_at: val.get("finished_at").and_then(Value::as_f64),
        restarts: val.get("restarts").and_then(Value::as_bool),
    })
}

pub fn get_status(cfg: Option<&AccountSwitcherConfig>) -> Result<SwitcherStatus, SwitcherError> {
    let Some(sw) = cfg.filter(|c| c.enabled) else {
        return Ok(SwitcherStatus::unconfigured());
    };
    let raw = run_bridge(sw, "status", &serde_json::json!({}))?;
    Ok(parse_status_payload(&raw, sw.host_id.clone()))
}

pub fn run_preflight(
    cfg: Option<&AccountSwitcherConfig>,
) -> Result<SwitcherPreflight, SwitcherError> {
    let Some(sw) = cfg.filter(|c| c.enabled) else {
        return Err(SwitcherError::NotConfigured);
    };
    let raw = run_bridge(sw, "preflight", &serde_json::json!({}))?;
    Ok(parse_preflight_payload(&raw))
}

fn build_switch_payload(req: &SwitchAccountsRequest) -> Value {
    let mut body = serde_json::Map::new();
    body.insert("confirmed".to_string(), Value::Bool(true));
    if let Some(c) = &req.codex {
        body.insert("codex".to_string(), Value::String(c.clone()));
    }
    if let Some(c) = &req.claude {
        body.insert("claude".to_string(), Value::String(c.clone()));
    }
    Value::Object(body)
}

pub fn start_switch(
    cfg: Option<&AccountSwitcherConfig>,
    req: &SwitchAccountsRequest,
) -> Result<SwitchAccepted, SwitcherError> {
    let Some(sw) = cfg.filter(|c| c.enabled) else {
        return Err(SwitcherError::NotConfigured);
    };
    let payload = build_switch_payload(req);
    let raw = run_bridge(sw, "switch", &payload)?;
    Ok(SwitchAccepted {
        accepted: raw.get("accepted").and_then(Value::as_bool).unwrap_or(false),
        operation_id: raw
            .get("operation_id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    })
}

fn parse_status_payload(raw: &Value, host_id: Option<String>) -> SwitcherStatus {
    SwitcherStatus {
        configured: true,
        host_id,
        setup_needed: raw
            .get("setup_needed")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        in_progress: raw
            .get("in_progress")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        scope: raw
            .get("scope")
            .and_then(Value::as_str)
            .unwrap_or("Local host")
            .to_string(),
        codex: parse_provider(raw.get("codex").unwrap_or(&Value::Null)),
        claude: parse_provider(raw.get("claude").unwrap_or(&Value::Null)),
        last_operation: raw.get("last_operation").and_then(parse_operation),
        blockers: raw
            .get("blockers")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default(),
    }
}

fn parse_preflight_payload(raw: &Value) -> SwitcherPreflight {
    SwitcherPreflight {
        ok: raw.get("ok").and_then(Value::as_bool).unwrap_or(false),
        blockers: raw
            .get("blockers")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default(),
        restarts: raw.get("restarts").and_then(Value::as_bool),
        desktop_restarts: raw.get("desktop_restarts").and_then(Value::as_bool),
        codex: raw.get("codex").map(parse_provider),
        claude: raw.get("claude").map(parse_provider),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unconfigured_switcher_returns_clean_status() {
        let st = get_status(None).expect("unconfigured status");
        assert!(!st.configured);
        assert!(!st.in_progress);
        assert!(st.codex.accounts.is_empty());
        assert!(st.claude.accounts.is_empty());
    }

    #[test]
    fn parses_status_and_preflight_payloads() {
        let raw_status = serde_json::json!({
            "setup_needed": false,
            "in_progress": false,
            "scope": "All profiles on host",
            "codex": {
                "selected": "acct-a",
                "accounts": [
                    {"key": "acct-a", "label": "Primary", "email": "a@example.com"},
                    {"key": "acct-c", "label": "Signed Out", "email": "c@example.com", "logged_in": false}
                ],
                "warnings": []
            },
            "claude": {
                "selected": "acct-b",
                "state": "set",
                "accounts": [{"key": "acct-b", "label": "Team", "email": "b@example.com", "logged_in": true}],
                "warnings": []
            },
            "last_operation": {
                "operation_id": "op_1",
                "state": "complete",
                "message": "Switched cleanly",
                "restarts": false
            },
            "blockers": []
        });

        let parsed = parse_status_payload(&raw_status, Some("local".to_string()));
        assert!(parsed.configured);
        assert_eq!(parsed.codex.selected.as_deref(), Some("acct-a"));
        assert_eq!(parsed.codex.accounts[0].logged_in, None);
        assert_eq!(parsed.codex.accounts[1].logged_in, Some(false));
        assert_eq!(parsed.claude.selected.as_deref(), Some("acct-b"));
        assert_eq!(parsed.claude.accounts[0].logged_in, Some(true));
        assert_eq!(
            parsed.last_operation.as_ref().and_then(|o| o.state.as_deref()),
            Some("complete")
        );

        let raw_pre = serde_json::json!({
            "ok": true,
            "blockers": [],
            "restarts": false,
            "desktop_restarts": false
        });
        let pre = parse_preflight_payload(&raw_pre);
        assert!(pre.ok);
        assert_eq!(pre.restarts, Some(false));
    }

    #[test]
    fn build_switch_payload_sets_confirmed_and_selected_providers() {
        let payload = build_switch_payload(&SwitchAccountsRequest {
            codex: None,
            claude: Some("acct-team".to_string()),
        });
        assert_eq!(payload["confirmed"], Value::Bool(true));
        assert_eq!(payload["claude"], Value::String("acct-team".to_string()));
        assert!(payload.get("codex").is_none());
    }

    /// Read-only live integration smoke test for the configured local Account Switcher.
    /// Run via: `cargo test --manifest-path src-tauri/Cargo.toml live_account_switcher_readonly_smoke -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_account_switcher_readonly_smoke() {
        use crate::config::{default_config_path, load_or_init_config};

        let path = default_config_path().expect("default_config_path");
        let cfg = load_or_init_config(&path).expect("load_or_init_config");
        let status = get_status(cfg.account_switcher.as_ref()).expect("get_status");
        println!(
            "=== Switcher status: configured={} in_progress={} claude={:?} ({} accts) codex={:?} ({} accts) ===",
            status.configured,
            status.in_progress,
            status.claude.selected,
            status.claude.accounts.len(),
            status.codex.selected,
            status.codex.accounts.len(),
        );
        assert!(status.configured, "expected accountSwitcher to be configured");

        let pre = run_preflight(cfg.account_switcher.as_ref()).expect("run_preflight");
        println!(
            "=== Switcher preflight: ok={} restarts={:?} blockers={:?} ===",
            pre.ok, pre.restarts, pre.blockers
        );
    }
}
