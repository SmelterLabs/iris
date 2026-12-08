use crate::config::{HostConfig, IrisConfig};
use crate::gateway::{GatewayClient, HostHealthStatus};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tauri::AppHandle;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const DETACHED_PROCESS: u32 = 0x0000_0008;

/// Build-time metadata stamped by `src-tauri/build.rs`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildStamps {
    pub build_sha: String,
    pub build_date: String,
    pub ui_source_sha: String,
    pub rust_source_sha: String,
    pub plugin_source_sha: String,
    pub repo_dir: Option<PathBuf>,
}

impl BuildStamps {
    pub fn compiled() -> Self {
        let repo_dir = option_env!("IRIS_REPO_DIR")
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "unstamped")
            .map(PathBuf::from);
        Self {
            build_sha: option_env!("IRIS_BUILD_SHA")
                .unwrap_or("unstamped")
                .to_string(),
            build_date: option_env!("IRIS_BUILD_DATE")
                .unwrap_or("unstamped")
                .to_string(),
            ui_source_sha: option_env!("IRIS_UI_SOURCE_SHA")
                .unwrap_or("unstamped")
                .to_string(),
            rust_source_sha: option_env!("IRIS_RUST_SOURCE_SHA")
                .unwrap_or("unstamped")
                .to_string(),
            plugin_source_sha: option_env!("IRIS_PLUGIN_SOURCE_SHA")
                .unwrap_or("unstamped")
                .to_string(),
            repo_dir,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RepoShas {
    pub head_sha: Option<String>,
    pub ui_source_sha: Option<String>,
    pub rust_source_sha: Option<String>,
    pub plugin_source_sha: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StalenessFlags {
    pub app_stale: bool,
    pub ui_only_stale: bool,
    pub rust_stale: bool,
    pub plugin_stale: bool,
    pub gateway_needs_restart: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployStatus {
    pub running_build_sha: String,
    pub running_build_date: String,
    pub repo_head_sha: Option<String>,
    pub is_dev_mode: bool,
    pub repo_available: bool,
    pub app_stale: bool,
    pub ui_only_stale: bool,
    pub rust_stale: bool,
    pub binary_newer_on_disk: bool,
    pub plugin_stale: bool,
    pub gateway_needs_restart: bool,
    pub local_gateway_host_id: Option<String>,
    pub local_gateway_online: bool,
    pub local_gateway_status: Option<String>,
    pub building_app: bool,
    pub restarting_gateway: bool,
    pub build_stage: Option<String>,
    pub last_error: Option<String>,
    pub active_runs: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployActionResult {
    pub action: String,
    pub message: String,
}

#[derive(Debug, Default)]
struct DeployRuntimeState {
    building_app: bool,
    restarting_gateway: bool,
    build_stage: Option<String>,
    last_error: Option<String>,
    synced_plugin_sha: Option<String>,
}

pub struct DeployManager {
    stamps: BuildStamps,
    process_started_at: SystemTime,
    runtime: Mutex<DeployRuntimeState>,
}

impl Default for DeployManager {
    fn default() -> Self {
        Self::new(BuildStamps::compiled())
    }
}

impl DeployManager {
    pub fn new(stamps: BuildStamps) -> Self {
        Self {
            stamps,
            process_started_at: SystemTime::now(),
            runtime: Mutex::new(DeployRuntimeState::default()),
        }
    }

    pub fn dismiss_error(&self) {
        if let Ok(mut rt) = self.runtime.lock() {
            rt.last_error = None;
        }
    }

    fn effective_repo_dir(&self) -> Option<PathBuf> {
        let dir = self.stamps.repo_dir.as_ref()?;
        if dir.is_dir() && dir.join(".git").exists() {
            Some(dir.clone())
        } else {
            None
        }
    }

    /// Compute the current deploy/reload status without ever panicking or failing
    /// when git or the source checkout is unavailable.
    pub async fn get_status(
        &self,
        cfg: &IrisConfig,
        gateway: &Arc<GatewayClient>,
        local_active_streams: u32,
    ) -> DeployStatus {
        let stamps = self.stamps.clone();
        let repo_dir = self.effective_repo_dir();
        let started_at = self.process_started_at;
        let local_host = find_local_host(cfg).cloned();

        // Check local gateway health (only if a local host is configured).
        let local_health: Option<HostHealthStatus> = if let Some(ref host) = local_host {
            let single_cfg = IrisConfig {
                version: cfg.version,
                hosts: vec![host.clone()],
                agents: Vec::new(),
                projects: Vec::new(),
                ui: cfg.ui.clone(),
                account_switcher: None,
            };
            gateway.all_hosts_health(&single_cfg).await.into_iter().next()
        } else {
            None
        };

        let (building_app, restarting_gateway, build_stage, last_error, synced_plugin_sha) =
            match self.runtime.lock() {
                Ok(rt) => (
                    rt.building_app,
                    rt.restarting_gateway,
                    rt.build_stage.clone(),
                    rt.last_error.clone(),
                    rt.synced_plugin_sha.clone(),
                ),
                Err(_) => (false, false, None, None, None),
            };

        let hermes_home = local_host
            .as_ref()
            .and_then(|h| resolve_hermes_home(h.hermes_home.as_deref()));

        let repo_dir_clone = repo_dir.clone();
        let (repo_shas, binary_newer_on_disk, installed_plugin_differs) =
            tokio::task::spawn_blocking(move || {
                let Some(ref dir) = repo_dir_clone else {
                    return (RepoShas::default(), false, false);
                };
                let shas = read_repo_shas(dir);
                let newer_bin = is_release_binary_newer(dir, started_at);
                let plugin_diff = hermes_home
                    .as_deref()
                    .map(|home| installed_plugin_differs_from_repo(dir, home))
                    .unwrap_or(false);
                (shas, newer_bin, plugin_diff)
            })
            .await
            .unwrap_or_else(|_| (RepoShas::default(), false, false));

        let local_gateway_online = local_health.as_ref().map(|h| h.online).unwrap_or(true);
        let local_gateway_status = local_health.as_ref().map(|h| {
            h.gateway_state
                .clone()
                .unwrap_or_else(|| h.status.clone())
        });
        let local_gateway_unhealthy = local_health
            .as_ref()
            .map(is_gateway_unhealthy)
            .unwrap_or(false);

        let flags = evaluate_staleness(
            &stamps,
            &repo_shas,
            binary_newer_on_disk,
            installed_plugin_differs,
            local_gateway_unhealthy,
            synced_plugin_sha.as_deref(),
        );

        let gateway_active_runs = local_health
            .as_ref()
            .map(|h| h.active_runs as u32)
            .unwrap_or(0);
        let active_runs = local_active_streams.max(gateway_active_runs);

        DeployStatus {
            running_build_sha: stamps.build_sha,
            running_build_date: stamps.build_date,
            repo_head_sha: repo_shas.head_sha,
            is_dev_mode: cfg!(debug_assertions),
            repo_available: repo_dir.is_some(),
            app_stale: flags.app_stale,
            ui_only_stale: flags.ui_only_stale,
            rust_stale: flags.rust_stale,
            binary_newer_on_disk,
            plugin_stale: flags.plugin_stale,
            gateway_needs_restart: flags.gateway_needs_restart,
            local_gateway_host_id: local_host.map(|h| h.id),
            local_gateway_online,
            local_gateway_status,
            building_app,
            restarting_gateway,
            build_stage,
            last_error,
            active_runs,
        }
    }

    /// Trigger a WebView reload (dev UI-only), direct relaunch (newer binary on disk),
    /// or background `pnpm run tauri build --no-bundle` + relaunch.
    pub async fn reload_or_restart_app(
        self: &Arc<Self>,
        app: AppHandle,
        cfg: &IrisConfig,
        gateway: &Arc<GatewayClient>,
        local_active_streams: u32,
    ) -> Result<DeployActionResult, String> {
        let status = self.get_status(cfg, gateway, local_active_streams).await;

        if status.is_dev_mode && status.ui_only_stale && !status.rust_stale && !status.binary_newer_on_disk {
            return Ok(DeployActionResult {
                action: "reload_webview".to_string(),
                message: "Reloading Iris UI…".to_string(),
            });
        }

        {
            let mut rt = self
                .runtime
                .lock()
                .map_err(|_| "deploy state lock poisoned".to_string())?;
            if rt.building_app {
                return Ok(DeployActionResult {
                    action: "already_in_progress".to_string(),
                    message: "Iris rebuild is already in progress.".to_string(),
                });
            }
            rt.last_error = None;
        }

        let repo_dir = self.effective_repo_dir().ok_or_else(|| {
            "Source repository checkout is not available on this machine.".to_string()
        })?;

        // Fast path: a freshly compiled binary is already sitting on disk and no newer source commits exist.
        let ui_or_rust_source_stale = status.ui_only_stale || status.rust_stale;
        if status.binary_newer_on_disk && !ui_or_rust_source_stale {
            let exe = release_binary_path(&repo_dir);
            if exe.is_file() {
                if let Ok(mut rt) = self.runtime.lock() {
                    rt.building_app = true;
                    rt.build_stage = Some("Restarting Iris…".to_string());
                }
                spawn_delayed_relaunch_and_exit(app, exe)?;
                return Ok(DeployActionResult {
                    action: "restarting_app".to_string(),
                    message: "Launching updated Iris binary…".to_string(),
                });
            }
        }

        // Full rebuild path: run `pnpm run tauri build --no-bundle` in background, then relaunch.
        {
            let mut rt = self
                .runtime
                .lock()
                .map_err(|_| "deploy state lock poisoned".to_string())?;
            rt.building_app = true;
            rt.build_stage = Some("Building Iris…".to_string());
            rt.last_error = None;
        }

        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            let build_dir = repo_dir.clone();
            let build_res = tokio::task::spawn_blocking(move || run_tauri_build(&build_dir)).await;

            match build_res {
                Ok(Ok(())) => {
                    let exe = release_binary_path(&repo_dir);
                    if !exe.is_file() {
                        if let Ok(mut rt) = mgr.runtime.lock() {
                            rt.building_app = false;
                            rt.build_stage = None;
                            rt.last_error = Some(format!(
                                "Build succeeded, but compiled binary was not found at {}",
                                exe.display()
                            ));
                        }
                        return;
                    }
                    if let Ok(mut rt) = mgr.runtime.lock() {
                        rt.build_stage = Some("Restarting Iris…".to_string());
                    }
                    if let Err(err) = spawn_delayed_relaunch_and_exit(app, exe) {
                        if let Ok(mut rt) = mgr.runtime.lock() {
                            rt.building_app = false;
                            rt.build_stage = None;
                            rt.last_error = Some(err);
                        }
                    }
                }
                Ok(Err(err)) => {
                    if let Ok(mut rt) = mgr.runtime.lock() {
                        rt.building_app = false;
                        rt.build_stage = None;
                        rt.last_error = Some(err);
                    }
                }
                Err(join_err) => {
                    if let Ok(mut rt) = mgr.runtime.lock() {
                        rt.building_app = false;
                        rt.build_stage = None;
                        rt.last_error = Some(format!("Build task panicked: {join_err}"));
                    }
                }
            }
        });

        Ok(DeployActionResult {
            action: "building_and_restarting".to_string(),
            message: "Building Iris and restarting automatically when complete…".to_string(),
        })
    }

    /// Sync the optional `iris-gateway-bridge` plugin (when present) and restart the local Hermes gateway.
    pub async fn restart_local_gateway(
        self: &Arc<Self>,
        cfg: &IrisConfig,
        gateway: &Arc<GatewayClient>,
    ) -> Result<DeployActionResult, String> {
        let local_host = find_local_host(cfg)
            .cloned()
            .ok_or_else(|| "No local Hermes gateway host is configured.".to_string())?;

        {
            let mut rt = self
                .runtime
                .lock()
                .map_err(|_| "deploy state lock poisoned".to_string())?;
            if rt.restarting_gateway {
                return Ok(DeployActionResult {
                    action: "already_in_progress".to_string(),
                    message: "Local gateway restart is already in progress.".to_string(),
                });
            }
            rt.restarting_gateway = true;
            rt.build_stage = Some("Restarting local gateway…".to_string());
            rt.last_error = None;
        }

        let repo_dir = self.effective_repo_dir();
        let mgr = Arc::clone(self);
        let gw = Arc::clone(gateway);
        let host_cfg = local_host.clone();
        let cfg_version = cfg.version;
        let cfg_ui = cfg.ui.clone();

        tokio::spawn(async move {
            let repo_for_sync = repo_dir.clone();
            let host_for_cmd = host_cfg.clone();

            let sync_and_restart = tokio::task::spawn_blocking(move || -> Result<Option<String>, String> {
                let mut synced_sha: Option<String> = None;

                if let Some(ref dir) = repo_for_sync {
                    let plugin_src = dir.join("plugins").join("iris-gateway-bridge");
                    if plugin_src.is_dir() {
                        if let Some(hermes_home) =
                            resolve_hermes_home(host_for_cmd.hermes_home.as_deref())
                        {
                            let plugin_dst = hermes_home.join("plugins").join("iris-gateway-bridge");
                            if host_for_cmd.hermes_home.is_some() || plugin_dst.is_dir() {
                                sync_plugin_dir(&plugin_src, &plugin_dst)?;
                                synced_sha = read_repo_shas(dir).plugin_source_sha;
                            }
                        }
                    }
                }

                run_gateway_restart_command(host_for_cmd.gateway_restart_command.as_deref())?;
                Ok(synced_sha)
            })
            .await;

            match sync_and_restart {
                Ok(Ok(synced_sha)) => {
                    if let Ok(mut rt) = mgr.runtime.lock() {
                        if let Some(sha) = synced_sha {
                            rt.synced_plugin_sha = Some(sha);
                        }
                        rt.build_stage = Some("Waiting for local gateway…".to_string());
                    }

                    // Poll local gateway health up to 15s until it responds healthy.
                    let single_cfg = IrisConfig {
                        version: cfg_version,
                        hosts: vec![host_cfg],
                        agents: Vec::new(),
                        projects: Vec::new(),
                        ui: cfg_ui,
                        account_switcher: None,
                    };
                    let mut healthy = false;
                    for _ in 0..20 {
                        tokio::time::sleep(Duration::from_millis(750)).await;
                        if let Some(h) = gw.all_hosts_health(&single_cfg).await.into_iter().next() {
                            if h.online && !is_gateway_unhealthy(&h) {
                                healthy = true;
                                break;
                            }
                        }
                    }

                    if let Ok(mut rt) = mgr.runtime.lock() {
                        rt.restarting_gateway = false;
                        rt.build_stage = None;
                        if !healthy {
                            rt.last_error = Some(
                                "Gateway restart command ran, but the local gateway did not report healthy within 15s."
                                    .to_string(),
                            );
                        }
                    }
                }
                Ok(Err(err)) => {
                    if let Ok(mut rt) = mgr.runtime.lock() {
                        rt.restarting_gateway = false;
                        rt.build_stage = None;
                        rt.last_error = Some(err);
                    }
                }
                Err(join_err) => {
                    if let Ok(mut rt) = mgr.runtime.lock() {
                        rt.restarting_gateway = false;
                        rt.build_stage = None;
                        rt.last_error = Some(format!("Gateway restart task failed: {join_err}"));
                    }
                }
            }
        });

        Ok(DeployActionResult {
            action: "restarting_gateway".to_string(),
            message: "Restarting local Hermes gateway…".to_string(),
        })
    }
}

/// Pure staleness evaluation logic (unit-tested independently of git/filesystem).
pub fn evaluate_staleness(
    stamps: &BuildStamps,
    repo: &RepoShas,
    binary_newer_on_disk: bool,
    installed_plugin_differs: bool,
    local_gateway_unhealthy: bool,
    synced_plugin_sha: Option<&str>,
) -> StalenessFlags {
    let ui_stale = is_sha_newer(&stamps.ui_source_sha, repo.ui_source_sha.as_deref());
    let rust_stale = is_sha_newer(&stamps.rust_source_sha, repo.rust_source_sha.as_deref());
    let app_stale = ui_stale || rust_stale || binary_newer_on_disk;
    let ui_only_stale = ui_stale && !rust_stale && !binary_newer_on_disk;

    let effective_plugin_sha = synced_plugin_sha.unwrap_or(&stamps.plugin_source_sha);
    let plugin_commit_stale = is_sha_newer(effective_plugin_sha, repo.plugin_source_sha.as_deref());
    let plugin_stale = plugin_commit_stale || installed_plugin_differs;
    let gateway_needs_restart = plugin_stale || local_gateway_unhealthy;

    StalenessFlags {
        app_stale,
        ui_only_stale,
        rust_stale,
        plugin_stale,
        gateway_needs_restart,
    }
}

fn is_sha_newer(stamped: &str, current: Option<&str>) -> bool {
    let Some(curr) = current.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let stamped = stamped.trim();
    if stamped.is_empty() || stamped == "unstamped" {
        return false;
    }
    stamped != curr
}

pub fn is_local_base_url(url: &str) -> bool {
    let lower = url.trim().to_lowercase();
    let without_scheme = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"))
        .unwrap_or(&lower);
    let authority = without_scheme.split('/').next().unwrap_or("");
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

fn find_local_host(cfg: &IrisConfig) -> Option<&HostConfig> {
    cfg.hosts
        .iter()
        .find(|h| is_local_base_url(&h.base_url))
}

fn is_gateway_unhealthy(h: &HostHealthStatus) -> bool {
    if !h.online {
        return true;
    }
    if h.status.eq_ignore_ascii_case("ok") || h.status.eq_ignore_ascii_case("healthy") {
        if let Some(ref gs) = h.gateway_state {
            let low = gs.to_lowercase();
            if low.contains("restart") || low.contains("degraded") || low.contains("error") {
                return true;
            }
        }
        return false;
    }
    true
}

fn run_git(repo_dir: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    cmd.current_dir(repo_dir).args(args);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn read_repo_shas(repo_dir: &Path) -> RepoShas {
    RepoShas {
        head_sha: run_git(repo_dir, &["rev-parse", "--short=12", "HEAD"]),
        ui_source_sha: run_git(
            repo_dir,
            &[
                "log",
                "-n",
                "1",
                "--format=%h",
                "--abbrev=12",
                "--",
                "src",
                "index.html",
                "package.json",
                "vite.config.ts",
            ],
        ),
        rust_source_sha: run_git(
            repo_dir,
            &["log", "-n", "1", "--format=%h", "--abbrev=12", "--", "src-tauri"],
        ),
        plugin_source_sha: run_git(
            repo_dir,
            &[
                "log",
                "-n",
                "1",
                "--format=%h",
                "--abbrev=12",
                "--",
                "plugins/iris-gateway-bridge",
            ],
        ),
    }
}

pub fn release_binary_path(repo_dir: &Path) -> PathBuf {
    let bin_name = if cfg!(windows) { "iris.exe" } else { "iris" };
    repo_dir
        .join("src-tauri")
        .join("target")
        .join("release")
        .join(bin_name)
}

fn is_release_binary_newer(repo_dir: &Path, process_started_at: SystemTime) -> bool {
    let release_bin = release_binary_path(repo_dir);
    let Ok(release_meta) = fs::metadata(&release_bin) else {
        return false;
    };
    let Ok(release_mtime) = release_meta.modified() else {
        return false;
    };

    // Compare against the running executable's mtime when available; fall back to process_started_at.
    let baseline = std::env::current_exe()
        .ok()
        .and_then(|p| fs::metadata(p).ok())
        .and_then(|m| m.modified().ok())
        .unwrap_or(process_started_at);

    // Require a 2-second lead so clock granularity or self-startup never false-triggers.
    release_mtime
        .duration_since(baseline)
        .map(|d| d > Duration::from_secs(2))
        .unwrap_or(false)
}

fn resolve_hermes_home(configured: Option<&str>) -> Option<PathBuf> {
    if let Some(raw) = configured.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(raw));
    }
    let home = directories::BaseDirs::new()?.home_dir().to_path_buf();
    let candidate = home.join(".hermes");
    if candidate.is_dir() {
        Some(candidate)
    } else {
        None
    }
}

fn installed_plugin_differs_from_repo(repo_dir: &Path, hermes_home: &Path) -> bool {
    let src_dir = repo_dir.join("plugins").join("iris-gateway-bridge");
    let dst_dir = hermes_home.join("plugins").join("iris-gateway-bridge");
    if !src_dir.is_dir() || !dst_dir.is_dir() {
        return false;
    }

    for rel in ["__init__.py", "plugin.yaml"] {
        let src_file = src_dir.join(rel);
        let dst_file = dst_dir.join(rel);
        if !src_file.is_file() {
            continue;
        }
        let Ok(src_bytes) = fs::read(&src_file) else {
            continue;
        };
        let Ok(dst_bytes) = fs::read(&dst_file) else {
            return true;
        };
        if src_bytes != dst_bytes {
            return true;
        }
    }
    false
}

/// Sync non-test top-level files of `plugins/iris-gateway-bridge/` to the Hermes plugins directory.
pub fn sync_plugin_dir(src_dir: &Path, dst_dir: &Path) -> Result<usize, String> {
    if !src_dir.is_dir() {
        return Err(format!(
            "Plugin source directory not found: {}",
            src_dir.display()
        ));
    }
    fs::create_dir_all(dst_dir)
        .map_err(|e| format!("Failed creating plugin dir {}: {e}", dst_dir.display()))?;

    let mut copied = 0usize;
    let entries = fs::read_dir(src_dir)
        .map_err(|e| format!("Failed reading plugin source dir {}: {e}", src_dir.display()))?;

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let target = dst_dir.join(name);
        fs::copy(&path, &target).map_err(|e| {
            format!(
                "Failed copying plugin file {} to {}: {e}",
                path.display(),
                target.display()
            )
        })?;
        copied += 1;
    }
    Ok(copied)
}

fn run_tauri_build(repo_dir: &Path) -> Result<(), String> {
    #[cfg(windows)]
    let output = {
        let mut cmd = Command::new("cmd");
        cmd.current_dir(repo_dir)
            .args(["/C", "pnpm", "run", "tauri", "build", "--no-bundle"])
            .creation_flags(CREATE_NO_WINDOW);
        cmd.output()
            .map_err(|e| format!("Failed spawning pnpm build: {e}"))?
    };

    #[cfg(not(windows))]
    let output = Command::new("pnpm")
        .current_dir(repo_dir)
        .args(["run", "tauri", "build", "--no-bundle"])
        .output()
        .map_err(|e| format!("Failed spawning pnpm build: {e}"))?;

    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let combined = if !stderr.trim().is_empty() {
        stderr.trim()
    } else {
        stdout.trim()
    };
    let tail: String = combined
        .lines()
        .rev()
        .take(6)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(" | ");
    Err(if tail.is_empty() {
        format!("Build failed with exit status {}", output.status)
    } else {
        format!("Build failed: {tail}")
    })
}

fn run_gateway_restart_command(custom_command: Option<&str>) -> Result<(), String> {
    let command_str = custom_command
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("hermes gateway restart");

    // Redirect stdout/stderr to a temp file instead of pipes (`cmd.output()`), because on Windows
    // `hermes gateway restart` spawns a long-lived background daemon that inherits pipe handles
    // and would otherwise cause `cmd.output()` to block forever waiting for pipe EOF.
    let log_path = std::env::temp_dir().join(format!(
        "iris-gw-restart-{}.log",
        std::process::id()
    ));
    let log_file = fs::File::create(&log_path)
        .map_err(|e| format!("Failed creating restart log file: {e}"))?;
    let log_file_err = log_file
        .try_clone()
        .map_err(|e| format!("Failed cloning restart log handle: {e}"))?;

    #[cfg(windows)]
    let mut child = {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", command_str])
            .stdin(Stdio::null())
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(log_file_err))
            .creation_flags(CREATE_NO_WINDOW);
        cmd.spawn()
            .map_err(|e| format!("Failed running gateway restart command: {e}"))?
    };

    #[cfg(not(windows))]
    let mut child = {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", command_str])
            .stdin(Stdio::null())
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(log_file_err));
        cmd.spawn()
            .map_err(|e| format!("Failed running gateway restart command: {e}"))?
    };

    let deadline = std::time::Instant::now() + Duration::from_secs(25);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(150));
            }
            Err(e) => {
                let _ = fs::remove_file(&log_path);
                return Err(format!("Failed waiting on gateway restart command: {e}"));
            }
        }
    };

    let output_text = fs::read_to_string(&log_path).unwrap_or_default();
    let _ = fs::remove_file(&log_path);

    match status {
        Some(st) if st.success() => Ok(()),
        Some(st) => {
            let msg = output_text.trim();
            Err(if msg.is_empty() {
                format!("Gateway restart failed (exit status {st})")
            } else {
                format!("Gateway restart failed: {msg}")
            })
        }
        None => Err("Gateway restart command timed out after 25s.".to_string()),
    }
}

fn spawn_delayed_relaunch_and_exit(app: AppHandle, exe_path: PathBuf) -> Result<(), String> {
    #[cfg(windows)]
    {
        let exe_escaped = exe_path.display().to_string().replace('\'', "''");
        let ps_cmd = format!(
            "Start-Sleep -Milliseconds 900; Start-Process -FilePath '{exe_escaped}'"
        );
        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps_cmd])
            .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
        cmd.spawn()
            .map_err(|e| format!("Failed spawning relaunch helper: {e}"))?;
    }

    #[cfg(not(windows))]
    {
        let exe_str = exe_path.display().to_string();
        Command::new("sh")
            .args(["-c", "sleep 0.9 && exec \"$1\"", "iris-relaunch", &exe_str])
            .spawn()
            .map_err(|e| format!("Failed spawning relaunch helper: {e}"))?;
    }

    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(250)).await;
        app.exit(0);
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_stamps() -> BuildStamps {
        BuildStamps {
            build_sha: "aaaa1111bbbb".to_string(),
            build_date: "2026-12-08T00:00:00Z".to_string(),
            ui_source_sha: "111111111111".to_string(),
            rust_source_sha: "222222222222".to_string(),
            plugin_source_sha: "333333333333".to_string(),
            repo_dir: None,
        }
    }

    #[test]
    fn clean_repo_reports_nothing_stale() {
        let stamps = sample_stamps();
        let repo = RepoShas {
            head_sha: Some("aaaa1111bbbb".to_string()),
            ui_source_sha: Some("111111111111".to_string()),
            rust_source_sha: Some("222222222222".to_string()),
            plugin_source_sha: Some("333333333333".to_string()),
        };
        let flags = evaluate_staleness(&stamps, &repo, false, false, false, None);
        assert!(!flags.app_stale);
        assert!(!flags.ui_only_stale);
        assert!(!flags.rust_stale);
        assert!(!flags.plugin_stale);
        assert!(!flags.gateway_needs_restart);
    }

    #[test]
    fn ui_only_commit_sets_ui_only_stale() {
        let stamps = sample_stamps();
        let repo = RepoShas {
            head_sha: Some("cccc3333dddd".to_string()),
            ui_source_sha: Some("cccc3333dddd".to_string()),
            rust_source_sha: Some("222222222222".to_string()),
            plugin_source_sha: Some("333333333333".to_string()),
        };
        let flags = evaluate_staleness(&stamps, &repo, false, false, false, None);
        assert!(flags.app_stale);
        assert!(flags.ui_only_stale);
        assert!(!flags.rust_stale);
        assert!(!flags.plugin_stale);
        assert!(!flags.gateway_needs_restart);
    }

    #[test]
    fn rust_commit_sets_rust_stale_and_clears_ui_only() {
        let stamps = sample_stamps();
        let repo = RepoShas {
            head_sha: Some("dddd4444eeee".to_string()),
            ui_source_sha: Some("cccc3333dddd".to_string()),
            rust_source_sha: Some("dddd4444eeee".to_string()),
            plugin_source_sha: Some("333333333333".to_string()),
        };
        let flags = evaluate_staleness(&stamps, &repo, false, false, false, None);
        assert!(flags.app_stale);
        assert!(!flags.ui_only_stale);
        assert!(flags.rust_stale);
    }

    #[test]
    fn newer_binary_on_disk_marks_app_stale_not_ui_only() {
        let stamps = sample_stamps();
        let repo = RepoShas {
            head_sha: Some("aaaa1111bbbb".to_string()),
            ui_source_sha: Some("111111111111".to_string()),
            rust_source_sha: Some("222222222222".to_string()),
            plugin_source_sha: Some("333333333333".to_string()),
        };
        let flags = evaluate_staleness(&stamps, &repo, true, false, false, None);
        assert!(flags.app_stale);
        assert!(!flags.ui_only_stale);
    }

    #[test]
    fn plugin_commit_or_file_diff_marks_gateway_needs_restart() {
        let stamps = sample_stamps();
        let repo = RepoShas {
            head_sha: Some("eeee5555ffff".to_string()),
            ui_source_sha: Some("111111111111".to_string()),
            rust_source_sha: Some("222222222222".to_string()),
            plugin_source_sha: Some("eeee5555ffff".to_string()),
        };
        let flags = evaluate_staleness(&stamps, &repo, false, false, false, None);
        assert!(flags.plugin_stale);
        assert!(flags.gateway_needs_restart);

        // Once synced to the new plugin SHA, plugin_stale clears.
        let after_sync =
            evaluate_staleness(&stamps, &repo, false, false, false, Some("eeee5555ffff"));
        assert!(!after_sync.plugin_stale);
        assert!(!after_sync.gateway_needs_restart);
    }

    #[test]
    fn unstamped_binary_degrades_gracefully_to_all_false() {
        let stamps = BuildStamps {
            build_sha: "unstamped".to_string(),
            build_date: "unstamped".to_string(),
            ui_source_sha: "unstamped".to_string(),
            rust_source_sha: "unstamped".to_string(),
            plugin_source_sha: "unstamped".to_string(),
            repo_dir: None,
        };
        let repo = RepoShas::default();
        let flags = evaluate_staleness(&stamps, &repo, false, false, false, None);
        assert!(!flags.app_stale);
        assert!(!flags.ui_only_stale);
        assert!(!flags.plugin_stale);
        assert!(!flags.gateway_needs_restart);
    }

    #[test]
    fn detects_local_urls_accurately() {
        assert!(is_local_base_url("http://127.0.0.1:8642"));
        assert!(is_local_base_url("http://localhost:8642"));
        assert!(is_local_base_url("https://[::1]:8642/p/main"));
        assert!(!is_local_base_url("http://10.0.0.5:8642"));
        assert!(!is_local_base_url("https://gateway.example.com"));
    }

    #[test]
    fn syncs_plugin_files_and_detects_diff() {
        let dir = tempdir().expect("tempdir");
        let repo = dir.path().join("repo");
        let src = repo.join("plugins").join("iris-gateway-bridge");
        let home = dir.path().join("hermes-home");
        let dst = home.join("plugins").join("iris-gateway-bridge");

        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();
        fs::write(src.join("__init__.py"), "VERSION = 2\n").unwrap();
        fs::write(src.join("plugin.yaml"), "name: iris-gateway-bridge\n").unwrap();
        fs::write(dst.join("__init__.py"), "VERSION = 1\n").unwrap();
        fs::write(dst.join("plugin.yaml"), "name: iris-gateway-bridge\n").unwrap();

        assert!(installed_plugin_differs_from_repo(&repo, &home));
        let count = sync_plugin_dir(&src, &dst).expect("sync plugin");
        assert_eq!(count, 2);
        assert!(!installed_plugin_differs_from_repo(&repo, &home));
    }
}
