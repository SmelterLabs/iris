//! Gateway bridge plugin (`iris-gateway-bridge`) version and code-fingerprint comparison.
//!
//! Compares what each connected gateway profile reports (via `GET /api/iris/approvals` on HTTP
//! hosts or `plugin.iris-gateway-bridge.approvals` on native WebSocket hosts) against the plugin
//! version and code fingerprint stamped into this Iris build at compile time.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fs;
use std::path::{Path, PathBuf};

/// Subdirectory inside Tauri's resource directory carrying the bundled `iris-gateway-bridge`
/// runtime files in packaged installer builds.
pub const BUNDLED_BRIDGE_PLUGIN_RESOURCE_DIR: &str = "bridge-plugin";

const REQUIRED_PLUGIN_FILES: &[&str] = &["plugin.yaml", "__init__.py", "bridge_info.py"];

/// True when `dir` is a real directory containing the required top-level non-symlink runtime
/// files of `iris-gateway-bridge`.
pub fn is_valid_plugin_source_dir(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    REQUIRED_PLUGIN_FILES.iter().all(|name| {
        fs::symlink_metadata(dir.join(name)).is_ok_and(|meta| meta.file_type().is_file())
    })
}

/// Resolve the directory holding `iris-gateway-bridge` runtime files for this Iris process.
///
/// Resolution order:
/// 1. Checkout source (`<repo_dir>/plugins/iris-gateway-bridge`) when running from a git checkout.
/// 2. Tauri bundled resource directory (`<resource_dir>/bridge-plugin`) in packaged builds.
/// 3. Portable/sibling resource fallback next to the running executable (`<exe_dir>/bridge-plugin`,
///    and `<exe_dir>/../Resources/bridge-plugin` on macOS).
pub fn resolve_bundled_plugin_dir(
    repo_dir: Option<&Path>,
    resource_dir: Option<&Path>,
    running_exe: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(repo) = repo_dir {
        let candidate = repo.join("plugins").join("iris-gateway-bridge");
        if is_valid_plugin_source_dir(&candidate) {
            return Some(candidate);
        }
    }
    if let Some(res) = resource_dir {
        let candidate = res.join(BUNDLED_BRIDGE_PLUGIN_RESOURCE_DIR);
        if is_valid_plugin_source_dir(&candidate) {
            return Some(candidate);
        }
    }
    if let Some(exe_dir) = running_exe.and_then(Path::parent) {
        let sibling = exe_dir.join(BUNDLED_BRIDGE_PLUGIN_RESOURCE_DIR);
        if is_valid_plugin_source_dir(&sibling) {
            return Some(sibling);
        }
        #[cfg(target_os = "macos")]
        if let Some(contents_dir) = exe_dir.parent() {
            let mac_res = contents_dir
                .join("Resources")
                .join(BUNDLED_BRIDGE_PLUGIN_RESOURCE_DIR);
            if is_valid_plugin_source_dir(&mac_res) {
                return Some(mac_res);
            }
        }
    }
    None
}

/// Version and code fingerprint of `plugins/iris-gateway-bridge` carried by this Iris build.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundledBridgePlugin {
    pub version: String,
    pub fingerprint: String,
}

impl BundledBridgePlugin {
    pub fn compiled() -> Self {
        Self {
            version: option_env!("IRIS_BUNDLED_PLUGIN_VERSION")
                .unwrap_or("")
                .trim()
                .to_string(),
            fingerprint: option_env!("IRIS_BUNDLED_PLUGIN_FINGERPRINT")
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase(),
        }
    }

    pub fn resolve_source_dir(
        repo_dir: Option<&Path>,
        resource_dir: Option<&Path>,
        running_exe: Option<&Path>,
    ) -> Option<PathBuf> {
        resolve_bundled_plugin_dir(repo_dir, resource_dir, running_exe)
    }
}

/// Bridge plugin state for a single profile or aggregated across a host.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BridgePluginState {
    Current,
    Behind,
    NotInstalled,
    Unknown,
}

/// Durable self-update job state reported by a gateway's bridge plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeUpdateJobState {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_sessions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_tasks: Option<u32>,
    #[serde(default)]
    pub can_interrupt: bool,
    #[serde(default)]
    pub can_cancel: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<u64>,
}

/// Raw result of probing one profile's bridge endpoint/RPC.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProfileBridgeProbe {
    /// The bridge route/RPC answered successfully. `version` is `None` for older plugins
    /// that predate `plugin_version` reporting.
    Installed {
        version: Option<String>,
        fingerprint: Option<String>,
        self_update: bool,
        self_update_reason: Option<String>,
        update_state: Option<BridgeUpdateJobState>,
    },
    /// The gateway answered cleanly that the bridge route/RPC is absent (404/405/501 or -32601).
    NotInstalled,
    /// Host/profile was offline, unreachable, unauthenticated, or errored.
    Unknown,
}

/// Evaluated bridge plugin status for one configured agent on a host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentBridgePluginStatus {
    pub agent_id: String,
    pub agent_name: String,
    pub profile: Option<String>,
    pub state: BridgePluginState,
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(default)]
    pub fingerprint_mismatch: bool,
}

/// Aggregated bridge plugin status for a host, attached to `HostHealthStatus`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostBridgePluginStatus {
    pub state: BridgePluginState,
    pub version: Option<String>,
    pub expected_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(default)]
    pub fingerprint_mismatch: bool,
    #[serde(default)]
    pub behind_agents: Vec<String>,
    #[serde(default)]
    pub agents: Vec<AgentBridgePluginStatus>,
    /// True when the installed bridge plugin advertises verified in-app self-update support.
    #[serde(default)]
    pub self_update_supported: bool,
    /// Plain-English explanation when the plugin cannot restart its gateway automatically.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub self_update_reason: Option<String>,
    /// Durable state of the most recent bridge self-update job on this host, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_state: Option<BridgeUpdateJobState>,
    /// True when this Iris installation carries bundled `iris-gateway-bridge` files
    /// that can be installed onto a local gateway without a git checkout.
    #[serde(default)]
    pub bundled_available: bool,
}

impl HostBridgePluginStatus {
    pub fn unknown(bundled: &BundledBridgePlugin) -> Self {
        Self {
            state: BridgePluginState::Unknown,
            version: None,
            expected_version: bundled.version.clone(),
            fingerprint: None,
            fingerprint_mismatch: false,
            behind_agents: Vec::new(),
            agents: Vec::new(),
            self_update_supported: false,
            self_update_reason: None,
            update_state: None,
            bundled_available: false,
        }
    }
}

/// Parse the top-level `version:` scalar from `plugin.yaml` text.
pub fn parse_plugin_yaml_version(text: &str) -> Option<String> {
    for raw_line in text.lines() {
        if raw_line.starts_with(char::is_whitespace) {
            continue;
        }
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("version:") {
            let value = rest.split('#').next().unwrap_or("").trim();
            let unquoted = value
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .or_else(|| value.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
                .unwrap_or(value)
                .trim();
            if !unquoted.is_empty() {
                return Some(unquoted.to_string());
            }
        }
    }
    None
}

/// Compute the canonical line-ending-insensitive SHA-256 code fingerprint over `(filename, bytes)`
/// pairs of top-level non-hidden `.py` files, matching `bridge_info.py` and `build.rs`.
pub fn compute_code_fingerprint_from_entries(entries: &[(String, Vec<u8>)]) -> Option<String> {
    let mut py_files: Vec<(&str, &[u8])> = entries
        .iter()
        .filter(|(name, _)| !name.starts_with('.') && name.ends_with(".py"))
        .map(|(name, data)| (name.as_str(), data.as_slice()))
        .collect();
    if py_files.is_empty() {
        return None;
    }
    py_files.sort_by(|a, b| a.0.cmp(b.0));

    let mut hasher = Sha256::new();
    for (name, raw) in py_files {
        let mut normalized = Vec::with_capacity(raw.len());
        let mut i = 0;
        while i < raw.len() {
            if raw[i] == b'\r' {
                normalized.push(b'\n');
                if i + 1 < raw.len() && raw[i + 1] == b'\n' {
                    i += 2;
                } else {
                    i += 1;
                }
            } else {
                normalized.push(raw[i]);
                i += 1;
            }
        }
        hasher.update(name.as_bytes());
        hasher.update([0u8]);
        hasher.update(normalized.len().to_string().as_bytes());
        hasher.update([0u8]);
        hasher.update(&normalized);
        hasher.update([0u8]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Some(hex)
}

/// Parse the `update_state` object from a gateway bridge response.
pub fn parse_update_job_state(raw: &Value) -> Option<BridgeUpdateJobState> {
    let obj = raw.as_object()?;
    let status = obj
        .get("status")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let str_field = |k: &str| {
        obj.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    Some(BridgeUpdateJobState {
        status,
        job_id: str_field("job_id").or_else(|| str_field("jobId")),
        channel: str_field("channel"),
        from_version: str_field("from_version").or_else(|| str_field("fromVersion")),
        to_version: str_field("to_version").or_else(|| str_field("toVersion")),
        message: str_field("message"),
        live_sessions: obj
            .get("live_sessions")
            .or_else(|| obj.get("liveSessions"))
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok()),
        background_tasks: obj
            .get("background_tasks")
            .or_else(|| obj.get("backgroundTasks"))
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok()),
        can_interrupt: obj
            .get("can_interrupt")
            .or_else(|| obj.get("canInterrupt"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        can_cancel: obj
            .get("can_cancel")
            .or_else(|| obj.get("canCancel"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        updated_at: obj
            .get("updated_at")
            .or_else(|| obj.get("updatedAt"))
            .and_then(Value::as_u64),
    })
}

/// Extract bridge version, fingerprint, and self-update capability/state from an approvals
/// JSON response (either HTTP `GET /api/iris/approvals` or native WS
/// `plugin.iris-gateway-bridge.approvals`).
pub fn extract_bridge_probe(raw: &Value) -> ProfileBridgeProbe {
    let bridge = raw.get("bridge");
    let version = bridge
        .and_then(|b| b.get("plugin_version"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let fingerprint = bridge
        .and_then(|b| b.get("fingerprint"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    let self_update = bridge
        .and_then(|b| b.get("self_update"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let self_update_reason = bridge
        .and_then(|b| b.get("self_update_reason"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let update_state = bridge
        .and_then(|b| b.get("update_state"))
        .and_then(parse_update_job_state)
        .filter(|st| st.status != "idle");
    ProfileBridgeProbe::Installed {
        version,
        fingerprint,
        self_update,
        self_update_reason,
        update_state,
    }
}

/// Parse a semantic version string (`MAJOR.MINOR.PATCH`, optional leading `v`, optional suffix).
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let core = stripped
        .split(['-', '+'])
        .next()
        .unwrap_or(stripped)
        .trim();
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// Evaluate one profile's bridge probe against the bundled plugin and active update channel.
///
/// Rules:
/// - `Unknown` -> `Unknown`
/// - `NotInstalled` -> `NotInstalled`
/// - Missing or unparseable `plugin_version` on an answering bridge -> `Behind`
/// - Installed version `<` bundled -> `Behind`
/// - Installed version `>` bundled -> `Current` (a gateway newer than Iris is fine)
/// - Installed version `==` bundled:
///   - On `stable` -> `Current`
///   - On `main` -> `Current` only when the code fingerprint matches; otherwise `Behind`
pub fn evaluate_profile(
    probe: &ProfileBridgeProbe,
    bundled: &BundledBridgePlugin,
    update_channel: &str,
) -> (BridgePluginState, Option<String>, bool) {
    match probe {
        ProfileBridgeProbe::Unknown => (BridgePluginState::Unknown, None, false),
        ProfileBridgeProbe::NotInstalled => (BridgePluginState::NotInstalled, None, false),
        ProfileBridgeProbe::Installed {
            version,
            fingerprint,
            ..
        } => {
            let Some(expected) = parse_semver(&bundled.version) else {
                return (BridgePluginState::Unknown, version.clone(), false);
            };
            let Some(raw_ver) = version.as_deref() else {
                // Bridge route answered, but plugin is too old to report plugin_version.
                return (BridgePluginState::Behind, None, false);
            };
            let Some(installed) = parse_semver(raw_ver) else {
                return (BridgePluginState::Behind, Some(raw_ver.to_string()), false);
            };
            match installed.cmp(&expected) {
                Ordering::Less => (BridgePluginState::Behind, Some(raw_ver.to_string()), false),
                Ordering::Greater => (BridgePluginState::Current, Some(raw_ver.to_string()), false),
                Ordering::Equal => {
                    let is_main = update_channel.trim().eq_ignore_ascii_case("main");
                    if is_main
                        && !bundled.fingerprint.is_empty()
                        && fingerprint.as_deref() != Some(bundled.fingerprint.as_str())
                    {
                        (BridgePluginState::Behind, Some(raw_ver.to_string()), true)
                    } else {
                        (BridgePluginState::Current, Some(raw_ver.to_string()), false)
                    }
                }
            }
        }
    }
}

/// Optional metadata identifying which configured agent a profile probe belongs to.
#[derive(Debug, Clone)]
pub struct AgentProbeTarget<'a> {
    pub agent_id: &'a str,
    pub agent_name: &'a str,
    pub profile: Option<&'a str>,
}

/// Aggregate per-profile probe results into a single `HostBridgePluginStatus`.
///
/// A host is `Behind` if any profile Iris uses there is behind (naming those agents).
/// Otherwise, any unreachable/unknown profile yields `Unknown`, any installed current profile
/// yields `Current`, and all profiles lacking the plugin yields `NotInstalled`.
pub fn evaluate_host(
    probes: &[(Option<AgentProbeTarget<'_>>, ProfileBridgeProbe)],
    bundled: &BundledBridgePlugin,
    update_channel: &str,
) -> HostBridgePluginStatus {
    if probes.is_empty() {
        return HostBridgePluginStatus::unknown(bundled);
    }

    let mut evaluated = Vec::with_capacity(probes.len());
    let mut agents = Vec::new();
    let mut self_update_supported = false;
    let mut self_update_reason: Option<String> = None;
    let mut update_state: Option<BridgeUpdateJobState> = None;
    let mut installed_fingerprints: Vec<Option<String>> = Vec::new();
    for (target, probe) in probes {
        let mut probe_fp: Option<String> = None;
        if let ProfileBridgeProbe::Installed {
            fingerprint,
            self_update,
            self_update_reason: reason,
            update_state: job_state,
            ..
        } = probe
        {
            probe_fp = fingerprint.clone();
            installed_fingerprints.push(fingerprint.clone());
            if *self_update {
                self_update_supported = true;
            } else if self_update_reason.is_none() && reason.is_some() {
                self_update_reason = reason.clone();
            }
            if let Some(st) = job_state {
                let replace = update_state
                    .as_ref()
                    .is_none_or(|prev| st.updated_at.unwrap_or(0) >= prev.updated_at.unwrap_or(0));
                if replace {
                    update_state = Some(st.clone());
                }
            }
        }
        let (state, version, fp_mismatch) = evaluate_profile(probe, bundled, update_channel);
        if let Some(t) = target {
            agents.push(AgentBridgePluginStatus {
                agent_id: t.agent_id.to_string(),
                agent_name: t.agent_name.to_string(),
                profile: t.profile.map(str::to_string),
                state,
                version: version.clone(),
                fingerprint: probe_fp,
                fingerprint_mismatch: fp_mismatch,
            });
        }
        evaluated.push((target.as_ref().map(|t| t.agent_name), state, version, fp_mismatch));
    }
    if self_update_supported {
        self_update_reason = None;
    }
    // Report a host-wide fingerprint only when every installed profile agrees on the same digest.
    let host_fingerprint = match installed_fingerprints.first().and_then(|f| f.as_deref()) {
        Some(first)
            if installed_fingerprints
                .iter()
                .all(|f| f.as_deref() == Some(first)) =>
        {
            Some(first.to_string())
        }
        _ => None,
    };

    let behind_entries: Vec<_> = evaluated
        .iter()
        .filter(|(_, state, _, _)| *state == BridgePluginState::Behind)
        .collect();
    if !behind_entries.is_empty() {
        let behind_agents: Vec<String> = behind_entries
            .iter()
            .filter_map(|(name, _, _, _)| name.map(str::to_string))
            .collect();
        // Prefer reporting the oldest semver version behind, or `None` if all behind entries
        // are too old to report a version, or the matching version when only fingerprints differ.
        let non_fp_behind: Vec<_> = behind_entries
            .iter()
            .filter(|(_, _, _, fp)| !*fp)
            .collect();
        let (version, fingerprint_mismatch) = if non_fp_behind.is_empty() {
            let ver = behind_entries
                .iter()
                .find_map(|(_, _, v, _)| v.clone());
            (ver, true)
        } else {
            let lowest = non_fp_behind
                .iter()
                .filter_map(|(_, _, v, _)| v.as_deref().and_then(|s| parse_semver(s).map(|sv| (sv, s))))
                .min_by_key(|(sv, _)| *sv)
                .map(|(_, s)| s.to_string());
            (lowest, false)
        };
        return HostBridgePluginStatus {
            state: BridgePluginState::Behind,
            version,
            expected_version: bundled.version.clone(),
            fingerprint: host_fingerprint,
            fingerprint_mismatch,
            behind_agents,
            agents,
            self_update_supported,
            self_update_reason,
            update_state,
            bundled_available: false,
        };
    }

    if evaluated
        .iter()
        .any(|(_, state, _, _)| *state == BridgePluginState::Unknown)
    {
        return HostBridgePluginStatus {
            state: BridgePluginState::Unknown,
            version: None,
            expected_version: bundled.version.clone(),
            fingerprint: None,
            fingerprint_mismatch: false,
            behind_agents: Vec::new(),
            agents,
            self_update_supported,
            self_update_reason,
            update_state,
            bundled_available: false,
        };
    }

    let current_entries: Vec<_> = evaluated
        .iter()
        .filter(|(_, state, _, _)| *state == BridgePluginState::Current)
        .collect();
    if !current_entries.is_empty() {
        let version = current_entries
            .iter()
            .filter_map(|(_, _, v, _)| v.as_deref().and_then(|s| parse_semver(s).map(|sv| (sv, s))))
            .min_by_key(|(sv, _)| *sv)
            .map(|(_, s)| s.to_string())
            .or_else(|| current_entries.iter().find_map(|(_, _, v, _)| v.clone()));
        return HostBridgePluginStatus {
            state: BridgePluginState::Current,
            version,
            expected_version: bundled.version.clone(),
            fingerprint: host_fingerprint,
            fingerprint_mismatch: false,
            behind_agents: Vec::new(),
            agents,
            self_update_supported,
            self_update_reason,
            update_state,
            bundled_available: false,
        };
    }

    HostBridgePluginStatus {
        state: BridgePluginState::NotInstalled,
        version: None,
        expected_version: bundled.version.clone(),
        fingerprint: None,
        fingerprint_mismatch: false,
        behind_agents: Vec::new(),
        agents,
        self_update_supported: false,
        self_update_reason: None,
        update_state: None,
        bundled_available: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge_fingerprint;
    use serde_json::json;
    use sha2::{Digest, Sha256};

    fn bundled() -> BundledBridgePlugin {
        BundledBridgePlugin {
            version: "0.14.0".to_string(),
            fingerprint: "a".repeat(64),
        }
    }

    #[test]
    fn compiled_stamps_match_repo_plugin_dir() {
        let compiled = BundledBridgePlugin::compiled();
        let plugin_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("plugins")
            .join("iris-gateway-bridge");
        let expected_ver = bridge_fingerprint::read_plugin_version(&plugin_dir).unwrap();
        let expected_fp = bridge_fingerprint::compute_code_fingerprint(&plugin_dir).unwrap();
        assert_eq!(compiled.version, expected_ver);
        assert_eq!(compiled.fingerprint, expected_fp);
        assert_eq!(compiled.fingerprint.len(), 64);
    }

    #[test]
    fn fingerprint_matches_sha2_crate_and_ignores_line_endings() {
        let dir_lf = tempfile::tempdir().unwrap();
        let dir_crlf = tempfile::tempdir().unwrap();
        std::fs::write(dir_lf.path().join("a.py"), b"x = 1\ny = 2\n").unwrap();
        std::fs::write(dir_lf.path().join("b.py"), b"z = 3\n").unwrap();
        std::fs::write(dir_lf.path().join("plugin.yaml"), b"version: 0.14.0\n").unwrap();
        std::fs::write(dir_lf.path().join("README.md"), b"hello\n").unwrap();

        std::fs::write(dir_crlf.path().join("a.py"), b"x = 1\r\ny = 2\r\n").unwrap();
        std::fs::write(dir_crlf.path().join("b.py"), b"z = 3\r").unwrap();
        std::fs::write(dir_crlf.path().join("plugin.yaml"), b"version: 0.99.0\r\n").unwrap();
        std::fs::write(dir_crlf.path().join("README.md"), b"different\r\n").unwrap();
        std::fs::write(dir_crlf.path().join(".hidden.py"), b"ignored\n").unwrap();

        let fp_lf = bridge_fingerprint::compute_code_fingerprint(dir_lf.path()).unwrap();
        let fp_crlf = bridge_fingerprint::compute_code_fingerprint(dir_crlf.path()).unwrap();
        assert_eq!(fp_lf, fp_crlf);

        // Cross-check against the `sha2` crate on the exact framing.
        let mut h = Sha256::new();
        for (name, body) in [("a.py", b"x = 1\ny = 2\n".as_slice()), ("b.py", b"z = 3\n".as_slice())] {
            h.update(name.as_bytes());
            h.update([0u8]);
            h.update(body.len().to_string().as_bytes());
            h.update([0u8]);
            h.update(body);
            h.update([0u8]);
        }
        let expected = format!("{:x}", h.finalize());
        assert_eq!(fp_lf, expected);

        // Code edit changes the fingerprint.
        std::fs::write(dir_crlf.path().join("b.py"), b"z = 4\n").unwrap();
        assert_ne!(
            bridge_fingerprint::compute_code_fingerprint(dir_crlf.path()).unwrap(),
            fp_lf
        );
    }

    fn installed(version: Option<&str>, fingerprint: Option<&str>) -> ProfileBridgeProbe {
        ProfileBridgeProbe::Installed {
            version: version.map(str::to_string),
            fingerprint: fingerprint.map(str::to_string),
            self_update: false,
            self_update_reason: None,
            update_state: None,
        }
    }

    #[test]
    fn evaluates_current_newer_behind_missing_version_and_main_fingerprint() {
        let b = bundled();
        let same_fp = installed(Some("0.14.0"), Some(&"a".repeat(64)));
        let other_fp = installed(Some("0.14.0"), Some(&"b".repeat(64)));
        let older = installed(Some("0.13.0"), Some(&"b".repeat(64)));
        let newer = installed(Some("0.15.0"), Some(&"c".repeat(64)));
        let missing_ver = installed(None, None);

        // Current on both channels when version and fingerprint match.
        assert_eq!(evaluate_profile(&same_fp, &b, "stable"), (BridgePluginState::Current, Some("0.14.0".into()), false));
        assert_eq!(evaluate_profile(&same_fp, &b, "main"), (BridgePluginState::Current, Some("0.14.0".into()), false));

        // Same version with different fingerprint: current on Stable, behind on Main.
        assert_eq!(evaluate_profile(&other_fp, &b, "stable"), (BridgePluginState::Current, Some("0.14.0".into()), false));
        assert_eq!(evaluate_profile(&other_fp, &b, "main"), (BridgePluginState::Behind, Some("0.14.0".into()), true));

        // Older version is behind on both channels.
        assert_eq!(evaluate_profile(&older, &b, "stable"), (BridgePluginState::Behind, Some("0.13.0".into()), false));
        assert_eq!(evaluate_profile(&older, &b, "main"), (BridgePluginState::Behind, Some("0.13.0".into()), false));

        // Newer version is fine on both channels even with a different fingerprint.
        assert_eq!(evaluate_profile(&newer, &b, "stable"), (BridgePluginState::Current, Some("0.15.0".into()), false));
        assert_eq!(evaluate_profile(&newer, &b, "main"), (BridgePluginState::Current, Some("0.15.0".into()), false));

        // Missing plugin_version (older plugin before version reporting) is behind.
        assert_eq!(evaluate_profile(&missing_ver, &b, "stable"), (BridgePluginState::Behind, None, false));
        assert_eq!(evaluate_profile(&missing_ver, &b, "main"), (BridgePluginState::Behind, None, false));

        // Not installed and unknown stay distinct.
        assert_eq!(evaluate_profile(&ProfileBridgeProbe::NotInstalled, &b, "stable"), (BridgePluginState::NotInstalled, None, false));
        assert_eq!(evaluate_profile(&ProfileBridgeProbe::Unknown, &b, "stable"), (BridgePluginState::Unknown, None, false));
    }

    #[test]
    fn aggregates_multi_profile_host_and_names_behind_agents() {
        let b = bundled();
        let root = Some(AgentProbeTarget {
            agent_id: "agent-alpha",
            agent_name: "Atlas",
            profile: None,
        });
        let named = Some(AgentProbeTarget {
            agent_id: "agent-beta",
            agent_name: "Juniper",
            profile: Some("research"),
        });

        let current_probe = installed(Some("0.14.0"), Some(&"a".repeat(64)));
        let behind_probe = installed(Some("0.13.0"), Some(&"b".repeat(64)));

        // One profile behind -> host is behind and names that agent.
        let status = evaluate_host(
            &[(root.clone(), current_probe.clone()), (named.clone(), behind_probe)],
            &b,
            "stable",
        );
        assert_eq!(status.state, BridgePluginState::Behind);
        assert_eq!(status.version.as_deref(), Some("0.13.0"));
        assert_eq!(status.behind_agents, vec!["Juniper"]);
        assert_eq!(status.agents.len(), 2);

        // One profile current, one not installed -> current (not installed is allowed).
        let mixed = evaluate_host(
            &[(root.clone(), current_probe), (named.clone(), ProfileBridgeProbe::NotInstalled)],
            &b,
            "stable",
        );
        assert_eq!(mixed.state, BridgePluginState::Current);
        assert!(mixed.behind_agents.is_empty());

        // All not installed -> not_installed.
        let none = evaluate_host(
            &[(root, ProfileBridgeProbe::NotInstalled), (named, ProfileBridgeProbe::NotInstalled)],
            &b,
            "stable",
        );
        assert_eq!(none.state, BridgePluginState::NotInstalled);
    }

    #[test]
    fn extracts_bridge_probe_with_or_without_fields() {
        let full = extract_bridge_probe(&json!({
            "bridge": {
                "version": 1,
                "plugin_version": "0.14.0",
                "fingerprint": "ABCD",
                "self_update": true,
                "update_state": {
                    "status": "waiting_for_idle",
                    "live_sessions": 2,
                    "background_tasks": 1,
                    "can_interrupt": true,
                    "can_cancel": true,
                    "message": "Waiting for 2 running chats"
                }
            },
            "approvals": []
        }));
        assert_eq!(
            full,
            ProfileBridgeProbe::Installed {
                version: Some("0.14.0".into()),
                fingerprint: Some("abcd".into()),
                self_update: true,
                self_update_reason: None,
                update_state: Some(BridgeUpdateJobState {
                    status: "waiting_for_idle".into(),
                    job_id: None,
                    channel: None,
                    from_version: None,
                    to_version: None,
                    message: Some("Waiting for 2 running chats".into()),
                    live_sessions: Some(2),
                    background_tasks: Some(1),
                    can_interrupt: true,
                    can_cancel: true,
                    updated_at: None,
                }),
            }
        );

        let legacy = extract_bridge_probe(&json!({ "approvals": [] }));
        assert_eq!(
            legacy,
            ProfileBridgeProbe::Installed {
                version: None,
                fingerprint: None,
                self_update: false,
                self_update_reason: None,
                update_state: None,
            }
        );
    }

    fn populate_valid_plugin_dir(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("plugin.yaml"), "name: iris-gateway-bridge\nversion: 0.16.0\n").unwrap();
        fs::write(dir.join("__init__.py"), "def register(ctx):\n    pass\n").unwrap();
        fs::write(dir.join("bridge_info.py"), "PLUGIN_VERSION = '0.16.0'\n").unwrap();
    }

    #[test]
    fn resolves_bundled_plugin_dir_from_checkout_or_packaged_resources() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("checkout");
        let repo_plugin = repo.join("plugins").join("iris-gateway-bridge");
        let resource_root = tmp.path().join("installed-app");
        let resource_plugin = resource_root.join(BUNDLED_BRIDGE_PLUGIN_RESOURCE_DIR);
        let exe_dir = tmp.path().join("portable");
        let exe = exe_dir.join("iris.exe");
        let sibling_plugin = exe_dir.join(BUNDLED_BRIDGE_PLUGIN_RESOURCE_DIR);

        // Missing everywhere -> None.
        assert_eq!(
            resolve_bundled_plugin_dir(Some(&repo), Some(&resource_root), Some(&exe)),
            None
        );

        // Packaged build with no repo_dir resolves from Tauri resource_dir/bridge-plugin.
        populate_valid_plugin_dir(&resource_plugin);
        assert_eq!(
            resolve_bundled_plugin_dir(None, Some(&resource_root), Some(&exe)).as_deref(),
            Some(resource_plugin.as_path())
        );

        // Portable sibling fallback works when neither repo_dir nor resource_dir is set.
        populate_valid_plugin_dir(&sibling_plugin);
        assert_eq!(
            resolve_bundled_plugin_dir(None, None, Some(&exe)).as_deref(),
            Some(sibling_plugin.as_path())
        );

        // Dev/checkout build prefers <repo>/plugins/iris-gateway-bridge over packaged resources.
        populate_valid_plugin_dir(&repo_plugin);
        assert_eq!(
            resolve_bundled_plugin_dir(Some(&repo), Some(&resource_root), Some(&exe)).as_deref(),
            Some(repo_plugin.as_path())
        );

        // Incomplete resource directory (missing bridge_info.py) is rejected.
        fs::remove_file(resource_plugin.join("bridge_info.py")).unwrap();
        assert!(!is_valid_plugin_source_dir(&resource_plugin));
        assert_eq!(resolve_bundled_plugin_dir(None, Some(&resource_root), None), None);
    }
}
