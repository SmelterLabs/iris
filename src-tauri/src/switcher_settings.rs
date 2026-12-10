//! Validation and persistence of the optional account switcher configuration, for the
//! "Accounts" settings section. Reading status and switching stay in `switcher.rs`.

use crate::config::{load_or_init_config, save_config, AccountSwitcherConfig, IrisConfig};
use crate::AppState;
use serde::Serialize;
use std::path::Path;
use crate::IrisState as State;

/// File the switcher's own code must provide; its absence means the folder is the wrong one.
const SWITCHER_MARKER_FILE: &str = "switch_core.py";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwitcherConfigIssue {
    /// `pythonPath`, `dashboardDir`, or `hostId`.
    pub field: String,
    pub message: String,
}

fn issue(field: &str, message: impl Into<String>) -> SwitcherConfigIssue {
    SwitcherConfigIssue {
        field: field.to_string(),
        message: message.into(),
    }
}

/// Trim every field and turn an empty host into "not set".
pub fn normalize(input: &AccountSwitcherConfig) -> AccountSwitcherConfig {
    AccountSwitcherConfig {
        enabled: input.enabled,
        python_path: input.python_path.trim().to_string(),
        dashboard_dir: input.dashboard_dir.trim().to_string(),
        host_id: input
            .host_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
    }
}

fn looks_like_path(value: &str) -> bool {
    value.contains('/') || value.contains('\\')
}

/// Problems that would stop the switcher from working. Filesystem checks go through the two
/// closures so the rules are testable without touching disk.
pub fn validate_with(
    cfg: &AccountSwitcherConfig,
    host_ids: &[String],
    is_file: impl Fn(&Path) -> bool,
    is_dir: impl Fn(&Path) -> bool,
) -> Vec<SwitcherConfigIssue> {
    let cfg = normalize(cfg);
    let mut issues = Vec::new();

    if cfg.python_path.is_empty() {
        issues.push(issue("pythonPath", "Enter the Python interpreter the switcher runs with."));
    } else if looks_like_path(&cfg.python_path) && !is_file(Path::new(&cfg.python_path)) {
        // A bare command name (for example `python`) is resolved from PATH when the switcher runs.
        issues.push(issue("pythonPath", "No file exists at this path."));
    }

    if cfg.dashboard_dir.is_empty() {
        issues.push(issue("dashboardDir", "Enter the folder that contains the account switcher."));
    } else {
        let dir = Path::new(&cfg.dashboard_dir);
        if !is_dir(dir) {
            issues.push(issue("dashboardDir", "This folder does not exist."));
        } else if !is_file(&dir.join(SWITCHER_MARKER_FILE)) {
            issues.push(issue(
                "dashboardDir",
                format!("This folder does not contain an account switcher ({SWITCHER_MARKER_FILE} not found)."),
            ));
        }
    }

    if let Some(host) = &cfg.host_id {
        if !host_ids.iter().any(|h| h == host) {
            issues.push(issue("hostId", "This host is not in your Iris configuration."));
        }
    }

    issues
}

pub fn validate(cfg: &AccountSwitcherConfig, iris: &IrisConfig) -> Vec<SwitcherConfigIssue> {
    let host_ids: Vec<String> = iris.hosts.iter().map(|h| h.id.clone()).collect();
    validate_with(cfg, &host_ids, |p| p.is_file(), |p| p.is_dir())
}

/// The config to store, or the reason it cannot be stored. A disabled switcher may be saved
/// with incomplete fields (they are a draft); an enabled one must be fully valid.
pub fn prepare_save(
    input: &AccountSwitcherConfig,
    issues: &[SwitcherConfigIssue],
) -> Result<AccountSwitcherConfig, String> {
    let cfg = normalize(input);
    if cfg.enabled && !issues.is_empty() {
        let detail = issues
            .iter()
            .map(|i| i.message.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        return Err(format!("The account switcher cannot be enabled yet. {detail}"));
    }
    Ok(cfg)
}

/// Replace only the `accountSwitcher` block of the config file at `path` and return the result.
/// The file is read again first, so a change another part of Iris saved a moment ago is kept.
pub fn write_account_switcher(
    path: &Path,
    next: Option<AccountSwitcherConfig>,
) -> Result<IrisConfig, String> {
    let mut cfg = load_or_init_config(path).map_err(|e| e.to_string())?;
    cfg.account_switcher = next;
    save_config(path, &cfg).map_err(|e| e.to_string())?;
    Ok(cfg)
}

fn store(state: &AppState, next: Option<AccountSwitcherConfig>) -> Result<(), String> {
    let cfg = write_account_switcher(&state.config_path, next)?;
    if let Ok(mut guard) = state.config.write() {
        *guard = cfg;
    }
    Ok(())
}

// --- Tauri commands ---

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn get_account_switcher_config(
    state: State<'_, AppState>,
) -> Result<Option<AccountSwitcherConfig>, String> {
    Ok(state.snapshot_config()?.account_switcher)
}

/// Check a configuration without saving it.
#[cfg_attr(feature = "desktop", tauri::command)]
pub fn validate_account_switcher_config(
    state: State<'_, AppState>,
    config: AccountSwitcherConfig,
) -> Result<Vec<SwitcherConfigIssue>, String> {
    Ok(validate(&config, &state.snapshot_config()?))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn save_account_switcher_config(
    state: State<'_, AppState>,
    config: AccountSwitcherConfig,
) -> Result<AccountSwitcherConfig, String> {
    let iris = state.snapshot_config()?;
    let next = prepare_save(&config, &validate(&config, &iris))?;
    store(&state, Some(next.clone()))?;
    Ok(next)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn remove_account_switcher_config(state: State<'_, AppState>) -> Result<(), String> {
    store(&state, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn cfg(enabled: bool, python: &str, dir: &str, host: Option<&str>) -> AccountSwitcherConfig {
        AccountSwitcherConfig {
            enabled,
            python_path: python.to_string(),
            dashboard_dir: dir.to_string(),
            host_id: host.map(ToString::to_string),
        }
    }

    fn hosts() -> Vec<String> {
        vec!["host-local".to_string()]
    }

    fn fields(issues: &[SwitcherConfigIssue]) -> Vec<&str> {
        issues.iter().map(|i| i.field.as_str()).collect()
    }

    #[test]
    fn empty_fields_are_reported_per_field() {
        let issues = validate_with(&cfg(true, "  ", "", None), &hosts(), |_| false, |_| false);
        assert_eq!(fields(&issues), vec!["pythonPath", "dashboardDir"]);
    }

    #[test]
    fn bare_python_command_is_accepted_but_a_missing_path_is_not() {
        let fs_ok = |p: &Path| p.ends_with(SWITCHER_MARKER_FILE);
        assert!(validate_with(&cfg(true, "python", "/opt/switcher", None), &hosts(), fs_ok, |_| true).is_empty());

        let issues = validate_with(&cfg(true, "/opt/missing/python", "/opt/switcher", None), &hosts(), fs_ok, |_| true);
        assert_eq!(fields(&issues), vec!["pythonPath"]);
    }

    #[test]
    fn folder_must_exist_and_contain_the_switcher() {
        let issues = validate_with(&cfg(true, "python", "/opt/nowhere", None), &hosts(), |_| false, |_| false);
        assert_eq!(issues[0].message, "This folder does not exist.");

        let issues = validate_with(&cfg(true, "python", "/opt/other", None), &hosts(), |_| false, |_| true);
        assert_eq!(fields(&issues), vec!["dashboardDir"]);
        assert!(issues[0].message.contains(SWITCHER_MARKER_FILE));
    }

    #[test]
    fn host_must_be_configured_when_set() {
        let ok = |p: &Path| p.ends_with(SWITCHER_MARKER_FILE);
        let issues = validate_with(&cfg(true, "python", "/opt/switcher", Some("host-gone")), &hosts(), ok, |_| true);
        assert_eq!(fields(&issues), vec!["hostId"]);
        assert!(validate_with(&cfg(true, "python", "/opt/switcher", Some(" host-local ")), &hosts(), ok, |_| true).is_empty());
        assert!(validate_with(&cfg(true, "python", "/opt/switcher", Some("  ")), &hosts(), ok, |_| true).is_empty());
    }

    #[test]
    fn enabled_config_with_issues_is_refused_but_a_disabled_draft_is_kept() {
        let draft = cfg(false, " python ", "", Some(" "));
        let issues = validate_with(&draft, &hosts(), |_| false, |_| false);
        let saved = prepare_save(&draft, &issues).expect("draft saves");
        assert_eq!(saved, cfg(false, "python", "", None));

        let err = prepare_save(&cfg(true, "python", "", None), &issues).unwrap_err();
        assert!(err.contains("cannot be enabled"));
    }

    #[test]
    fn validates_against_the_real_filesystem() {
        let dir = tempdir().expect("tempdir");
        let switcher = dir.path().join("switcher");
        std::fs::create_dir_all(&switcher).unwrap();
        let python = dir.path().join("python-demo");
        std::fs::write(&python, b"").unwrap();
        let iris = IrisConfig::default();

        let candidate = cfg(
            true,
            &python.display().to_string(),
            &switcher.display().to_string(),
            Some(&iris.hosts[0].id),
        );
        assert_eq!(fields(&validate(&candidate, &iris)), vec!["dashboardDir"]);

        std::fs::write(switcher.join(SWITCHER_MARKER_FILE), b"").unwrap();
        assert!(validate(&candidate, &iris).is_empty());
    }

    #[test]
    fn saving_changes_only_the_account_switcher_block() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut original = IrisConfig::default();
        original.ui.project_order = vec!["demo-app".to_string()];
        save_config(&path, &original).unwrap();

        let written =
            write_account_switcher(&path, Some(cfg(false, "python", "/workspace/switcher", None))).unwrap();
        let reloaded = load_or_init_config(&path).unwrap();
        assert_eq!(reloaded, written);
        assert_eq!(reloaded.hosts, original.hosts);
        assert_eq!(reloaded.agents, original.agents);
        assert_eq!(reloaded.ui, original.ui);
        assert_eq!(reloaded.account_switcher.as_ref().map(|c| c.enabled), Some(false));
        assert!(!path.with_extension("json.tmp").exists(), "temp file is renamed into place");

        write_account_switcher(&path, None).unwrap();
        assert_eq!(load_or_init_config(&path).unwrap().account_switcher, None);
    }

    #[test]
    fn saving_keeps_a_change_made_to_the_file_since_startup() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        save_config(&path, &IrisConfig::default()).unwrap();

        // Another part of the app saves a preference after this one loaded its copy.
        let mut later = load_or_init_config(&path).unwrap();
        later.ui.density = "compact".to_string();
        save_config(&path, &later).unwrap();

        write_account_switcher(&path, Some(cfg(false, "python", "", None))).unwrap();
        let reloaded = load_or_init_config(&path).unwrap();
        assert_eq!(reloaded.ui.density, "compact");
        assert!(reloaded.account_switcher.is_some());
    }

    #[test]
    fn config_files_without_an_account_switcher_block_still_load() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        std::fs::write(&path, r#"{"version":1,"hosts":[],"agents":[],"projects":[]}"#).unwrap();
        assert_eq!(load_or_init_config(&path).unwrap().account_switcher, None);

        // A block written before `enabled` existed defaults to enabled, as it always has.
        std::fs::write(
            &path,
            r#"{"version":1,"hosts":[],"agents":[],"projects":[],"accountSwitcher":{"pythonPath":"python","dashboardDir":"/workspace/switcher","hostId":null}}"#,
        )
        .unwrap();
        let loaded = load_or_init_config(&path).unwrap().account_switcher.expect("block");
        assert!(loaded.enabled);
    }
}
