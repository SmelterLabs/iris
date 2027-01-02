use crate::config::{HostConfig, IrisConfig};
use crate::gateway::{GatewayClient, HostHealthStatus};
use crate::restart_resume::{self, RestartResumeContext};
use crate::session_link::{hermes_candidates, SessionLinks};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::future::Future;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime};
#[cfg(feature = "desktop")]
use tauri::AppHandle;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
#[cfg(windows)]
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

/// Default overall time allowed for a local gateway restart, measured from the click
/// until `/health` answers healthy again. Stopping the old gateway, the restart command
/// itself and a cold gateway boot together routinely take several minutes.
/// A host can override it with `gatewayRestartTimeoutSecs`.
pub const GATEWAY_RESTART_BUDGET: Duration = Duration::from_secs(300);
/// Lower bound applied to a configured `gatewayRestartTimeoutSecs`.
pub const GATEWAY_RESTART_MIN_BUDGET: Duration = Duration::from_secs(30);
/// Pause between health probes while a restart is in flight.
const GATEWAY_RESTART_POLL_INTERVAL: Duration = Duration::from_secs(1);
/// When the restart command has exited successfully but the gateway was never seen going
/// down, keep watching this long before accepting the healthy answer as the new gateway
/// (covers commands that only schedule the restart and return at once).
const GATEWAY_RESTART_SETTLE: Duration = Duration::from_secs(10);
const DEFAULT_GATEWAY_RESTART_COMMAND: &str = "hermes gateway restart";
/// Flag that makes `hermes gateway restart` interrupt live sessions instead of refusing.
const GATEWAY_RESTART_INTERRUPT_FLAG: &str = "--yes";
/// Pause before the restart command is tried again after Hermes refused it because chats
/// were still mid-reply.
const GATEWAY_RESTART_IDLE_RETRY: Duration = Duration::from_secs(5);
/// How long Iris keeps waiting for live chats to finish before it gives up on a restart.
const GATEWAY_RESTART_IDLE_WAIT_MAX: Duration = Duration::from_secs(30 * 60);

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

/// What a health probe says about the local gateway, as far as a restart is concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GatewayProbe {
    /// The API server answers and reports nothing a restart would fix.
    Healthy,
    /// As `Healthy`, from another process than before the restart.
    Replaced,
    /// The API server answers but reports that it is starting, draining or restarting.
    Transitional,
    /// The API server answers and reports a degraded or failed state.
    Unhealthy,
    /// Nothing answers on the gateway port.
    Offline,
}

/// Whether the installed copy of `iris-gateway-bridge` matches the checkout.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PluginInstall {
    /// The installed files are byte-identical to the checkout.
    Matches,
    /// At least one installed file differs from, or is missing relative to, the checkout.
    Differs,
    /// There is no installed copy to compare. `installable` says whether
    /// "Sync & Restart Gateway" would create one (an explicit `hermesHome` is configured).
    Absent { installable: bool },
}

/// Stage of a gateway restart started from Iris, derived from what Iris observes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RestartStage {
    /// Syncing the plugin and launching the restart command.
    Preparing,
    /// Hermes refused to restart while chats were mid-reply; Iris retries until they finish.
    WaitingForIdle,
    /// The old gateway process still answers `/health`.
    Stopping,
    /// The port stopped answering; waiting for the new process.
    Starting,
    /// The time budget ran out while the gateway was still down or booting.
    StillStarting,
}

/// State of the restart command launched by Iris.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommandState {
    Running,
    Succeeded,
    /// Non-zero exit (or a wait failure), with a message that includes the output tail.
    Failed(String),
    /// Hermes declined because this many sessions were live. Nothing was stopped.
    Refused { live_sessions: u32 },
}

/// Recognise `hermes gateway restart`'s refusal to interrupt live sessions in the command
/// output and return how many sessions it named.
pub fn parse_live_session_refusal(output: &str) -> Option<u32> {
    const MARKER: &str = "Refusing to restart the gateway:";
    let line = output.lines().find(|l| l.contains(MARKER))?;
    let rest = &line[line.find(MARKER)? + MARKER.len()..];
    let count = rest
        .split_whitespace()
        .next()
        .and_then(|word| word.parse::<u32>().ok())
        .unwrap_or(1);
    Some(count.max(1))
}

type SharedCommandState = Arc<Mutex<CommandState>>;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum GatewayRestartState {
    #[default]
    Idle,
    /// Inside the time budget: the banner is busy and the action is rejected.
    Running { started_at: Instant, stage: RestartStage },
    /// The budget ran out while the gateway was still down or booting. The action stays
    /// unavailable until `/health` answers healthy (cleared automatically) or the user
    /// dismisses the notice.
    StillStarting { started_at: Instant },
}

impl GatewayRestartState {
    fn in_flight(self) -> bool {
        !matches!(self, Self::Idle)
    }

    fn stage(self) -> Option<RestartStage> {
        match self {
            Self::Idle => None,
            Self::Running { stage, .. } => Some(stage),
            Self::StillStarting { .. } => Some(RestartStage::StillStarting),
        }
    }

    fn started_at(self) -> Option<Instant> {
        match self {
            Self::Idle => None,
            Self::Running { started_at, .. } | Self::StillStarting { started_at } => {
                Some(started_at)
            }
        }
    }

    /// A restart that outlived its budget ends by itself once the gateway is healthy.
    fn reconciled_with(self, probe: Option<GatewayProbe>) -> Self {
        match (self, probe) {
            (Self::StillStarting { .. }, Some(GatewayProbe::Healthy)) => Self::Idle,
            (state, _) => state,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployStatus {
    pub running_build_sha: String,
    pub running_build_date: String,
    pub repo_head_sha: Option<String>,
    /// App version declared by the checkout the update check reads, when it can be read.
    pub repo_head_version: Option<String>,
    /// Commits in the checkout that the running build does not contain; `None` when unknown.
    pub commits_behind: Option<u32>,
    /// Modification time of the running executable (epoch seconds), captured at startup.
    pub running_exe_modified_secs: Option<u64>,
    pub is_dev_mode: bool,
    pub repo_available: bool,
    /// True when bundled `iris-gateway-bridge` files are available (checkout or packaged resources).
    #[serde(default)]
    pub bundled_plugin_available: bool,
    pub app_stale: bool,
    pub ui_only_stale: bool,
    pub rust_stale: bool,
    pub binary_newer_on_disk: bool,
    pub plugin_stale: bool,
    pub gateway_needs_restart: bool,
    pub local_gateway_host_id: Option<String>,
    /// The name the user gave that host, for the banner's wording.
    #[serde(default)]
    pub local_gateway_host_name: Option<String>,
    pub local_gateway_online: bool,
    pub local_gateway_status: Option<String>,
    pub building_app: bool,
    /// True while a restart started from Iris is inside its time budget.
    pub restarting_gateway: bool,
    /// Stage of a restart started from Iris, including `still_starting` after the budget.
    pub gateway_restart_stage: Option<RestartStage>,
    /// Seconds since the restart was started from Iris.
    pub gateway_restart_elapsed_secs: Option<u64>,
    /// While waiting for idle: how many live sessions Hermes named when it last refused.
    #[serde(default)]
    pub gateway_restart_live_sessions: Option<u32>,
    /// While waiting for idle: Iris can restart at once by interrupting those sessions.
    #[serde(default)]
    pub gateway_restart_can_interrupt: bool,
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
    gateway_restart: GatewayRestartState,
    /// The most recent restart command launched by Iris; it is never killed.
    restart_command: Option<SharedCommandState>,
    /// That command is Hermes's own, which goes on as the gateway where no service runs it.
    /// A command of the user is waited for.
    restart_command_may_serve: bool,
    /// Live sessions Hermes named when it last refused the restart, while Iris waits.
    restart_live_sessions: Option<u32>,
    /// Whether the waiting restart may be rerun with the interrupt flag (default command only).
    restart_can_interrupt: bool,
    /// Set by "Restart now": the next attempt interrupts the live sessions.
    restart_interrupt_requested: bool,
    build_stage: Option<String>,
    last_error: Option<String>,
}

impl DeployRuntimeState {
    fn restart_command_running(&self) -> bool {
        self.restart_command
            .as_ref()
            .and_then(|c| c.lock().ok().map(|st| *st == CommandState::Running))
            .unwrap_or(false)
    }

    /// The gateway is healthy and no restart is in flight: a command that may have become the
    /// gateway is not waited for, or it would block every later restart.
    fn release_serving_command(&mut self) {
        if self.restart_command_may_serve && !self.gateway_restart.in_flight() {
            self.restart_command = None;
        }
    }
}

pub struct DeployManager {
    stamps: BuildStamps,
    running_exe: Option<PathBuf>,
    /// Tauri application resource directory (set during desktop startup for packaged builds).
    resource_dir: RwLock<Option<PathBuf>>,
    process_started_at: SystemTime,
    /// Modification time of this process's own executable image, captured at startup.
    /// It must not be re-read later: once a rebuild moves the running executable aside,
    /// the original path names the freshly built binary instead of the running one.
    running_exe_mtime: Option<SystemTime>,
    /// Commits-behind count and the checkout head it was counted against, so the count is
    /// only recomputed when the head moves.
    behind_cache: Mutex<Option<(String, Option<u32>)>>,
    runtime: Mutex<DeployRuntimeState>,
}

impl Default for DeployManager {
    fn default() -> Self {
        let mgr = Self::with_running_exe(BuildStamps::compiled(), std::env::current_exe().ok());
        // Best-effort: remove executables that earlier in-app rebuilds moved aside.
        if let Some(repo_dir) = mgr.effective_repo_dir() {
            cleanup_stale_aside_binaries(&release_binary_path(&repo_dir));
        }
        mgr
    }
}

impl DeployManager {
    pub fn new(stamps: BuildStamps) -> Self {
        Self::with_running_exe(stamps, None)
    }

    pub(crate) fn with_running_exe(stamps: BuildStamps, running_exe: Option<PathBuf>) -> Self {
        let running_exe_mtime = running_exe
            .as_deref()
            .and_then(|p| fs::metadata(p).ok())
            .and_then(|m| m.modified().ok());
        Self {
            stamps,
            running_exe,
            resource_dir: RwLock::new(None),
            process_started_at: SystemTime::now(),
            running_exe_mtime,
            behind_cache: Mutex::new(None),
            runtime: Mutex::new(DeployRuntimeState::default()),
        }
    }

    pub fn set_resource_dir(&self, dir: PathBuf) {
        if let Ok(mut guard) = self.resource_dir.write() {
            *guard = Some(dir);
        }
    }

    #[cfg(test)]
    pub(crate) fn with_resource_dir(self, dir: Option<PathBuf>) -> Self {
        if let Some(d) = dir {
            self.set_resource_dir(d);
        }
        self
    }

    /// Resolve the directory carrying `iris-gateway-bridge` runtime files (git checkout in dev
    /// builds, or bundled Tauri resources in packaged installer builds). Used for explicit
    /// one-click local bridge installation and availability checks.
    pub fn bundled_plugin_dir(&self) -> Option<PathBuf> {
        let repo_dir = self.effective_repo_dir();
        let resource_dir = self.resource_dir.read().ok().and_then(|g| g.clone());
        crate::bridge_plugin::resolve_bundled_plugin_dir(
            repo_dir.as_deref(),
            resource_dir.as_deref(),
            self.running_exe.as_deref(),
        )
    }

    /// Resolve `plugins/iris-gateway-bridge` from a live git checkout only.
    /// Returns `None` in packaged installer builds so routine gateway restarts and `pluginStale`
    /// checks never overwrite or downgrade a self-updated bridge plugin on disk.
    pub(crate) fn checkout_plugin_dir(&self) -> Option<PathBuf> {
        let candidate = self
            .effective_repo_dir()?
            .join("plugins")
            .join("iris-gateway-bridge");
        crate::bridge_plugin::is_valid_plugin_source_dir(&candidate).then_some(candidate)
    }

    pub fn dismiss_error(&self) {
        if let Ok(mut rt) = self.runtime.lock() {
            rt.last_error = None;
            // Dismissing the "still starting" notice ends Iris's tracking of that restart.
            if matches!(rt.gateway_restart, GatewayRestartState::StillStarting { .. }) {
                rt.gateway_restart = GatewayRestartState::Idle;
            }
        }
    }

    pub(crate) fn set_last_error(&self, message: String) {
        if let Ok(mut rt) = self.runtime.lock() {
            rt.last_error = Some(message);
        }
    }

    fn set_restart_stage(&self, stage: RestartStage) {
        if let Ok(mut rt) = self.runtime.lock() {
            if let GatewayRestartState::Running { started_at, .. } = rt.gateway_restart {
                rt.gateway_restart = GatewayRestartState::Running { started_at, stage };
            }
        }
    }

    fn finish_restart(&self, outcome: RestartOutcome) {
        if let Ok(mut rt) = self.runtime.lock() {
            let started_at = rt.gateway_restart.started_at().unwrap_or_else(Instant::now);
            let succeeded = outcome == RestartOutcome::Succeeded;
            let (state, error) = state_after_outcome(outcome, started_at);
            rt.gateway_restart = state;
            if succeeded {
                rt.release_serving_command();
            }
            if error.is_some() {
                rt.last_error = error;
            }
        }
    }

    pub(crate) fn effective_repo_dir(&self) -> Option<PathBuf> {
        resolve_repo_dir(self.stamps.repo_dir.as_deref(), self.running_exe.as_deref())
    }

    pub(crate) fn running_build_sha(&self) -> &str {
        &self.stamps.build_sha
    }

    /// Start a background release build and automatic relaunch, updating the shared
    /// deploy runtime state so the UI progress banner reflects the build.
    #[cfg(feature = "desktop")]
    pub(crate) async fn start_background_rebuild(
        self: &Arc<Self>,
        app: AppHandle,
        repo_dir: PathBuf,
        initial_stage: &str,
        resume_ctx: Option<RestartResumeContext>,
    ) -> Result<DeployActionResult, String> {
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
            rt.building_app = true;
            rt.build_stage = Some(initial_stage.to_string());
            rt.last_error = None;
        }

        if let Some(ref ctx) = resume_ctx {
            let _ = restart_resume::capture_before_restart(ctx, false, None).await;
        }

        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            let build_dir = repo_dir.clone();
            let build_res =
                tokio::task::spawn_blocking(move || rebuild_release_binary(&build_dir)).await;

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
                    if let Some(ref ctx) = resume_ctx {
                        let _ = restart_resume::capture_before_restart(ctx, false, None).await;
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
            action: "rebuilding_app".to_string(),
            message: initial_stage.to_string(),
        })
    }

    /// Start a background frontend + headless `iris-web` release build and exit cleanly so a
    /// process supervisor (such as systemd with `Restart=always`) launches the updated binary.
    #[cfg(feature = "web")]
    pub(crate) async fn start_web_background_rebuild(
        self: &Arc<Self>,
        repo_dir: PathBuf,
        initial_stage: &str,
        resume_ctx: Option<RestartResumeContext>,
    ) -> Result<DeployActionResult, String> {
        {
            let mut rt = self
                .runtime
                .lock()
                .map_err(|_| "deploy state lock poisoned".to_string())?;
            if rt.building_app {
                return Ok(DeployActionResult {
                    action: "already_in_progress".to_string(),
                    message: "Iris web rebuild is already in progress.".to_string(),
                });
            }
            rt.building_app = true;
            rt.build_stage = Some(initial_stage.to_string());
            rt.last_error = None;
        }

        if let Some(ref ctx) = resume_ctx {
            let _ = restart_resume::capture_before_restart(ctx, false, None).await;
        }

        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            let build_dir = repo_dir.clone();
            let stage_mgr = Arc::clone(&mgr);
            let build_res = tokio::task::spawn_blocking(move || {
                rebuild_web_server(&build_dir, |stage| {
                    if let Ok(mut rt) = stage_mgr.runtime.lock() {
                        rt.build_stage = Some(stage.to_string());
                    }
                })
            })
            .await;

            match build_res {
                Ok(Ok(())) => {
                    if let Some(ref ctx) = resume_ctx {
                        let _ = restart_resume::capture_before_restart(ctx, false, None).await;
                    }
                    if let Ok(mut rt) = mgr.runtime.lock() {
                        rt.build_stage = Some("Restarting iris-web…".to_string());
                    }
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(350)).await;
                        std::process::exit(0);
                    });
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
            action: "rebuilding_app".to_string(),
            message: initial_stage.to_string(),
        })
    }

    /// Compute the current deploy/reload status without ever panicking or failing
    /// when git or the source checkout is unavailable.
    pub async fn get_status(
        &self,
        cfg: &IrisConfig,
        gateway: &Arc<GatewayClient>,
        links: &Arc<SessionLinks>,
        local_active_streams: u32,
    ) -> DeployStatus {
        let local_host = find_local_host(cfg).cloned();
        let local_health: Option<HostHealthStatus> = match local_host {
            Some(ref host) => Some(
                crate::native_gateway::probe_host_health_live(links, gateway, cfg, &host.id).await,
            ),
            None => None,
        };
        self.get_status_with_health(cfg, local_health, local_active_streams)
            .await
    }

    /// Same as `get_status`, using a caller-supplied local gateway health probe (such as
    /// `native-http GET /api/status` on `api_origin`) so local hosts need not hit `:8642`.
    pub async fn get_status_with_health(
        &self,
        cfg: &IrisConfig,
        local_health: Option<HostHealthStatus>,
        local_active_streams: u32,
    ) -> DeployStatus {
        let stamps = self.stamps.clone();
        let repo_dir = self.effective_repo_dir();
        let bundled_plugin_dir = self.bundled_plugin_dir();
        let bundled_plugin_available = bundled_plugin_dir.is_some();
        // Baseline for "newer binary on disk": the running image's own mtime when known.
        let binary_baseline = self.running_exe_mtime.unwrap_or(self.process_started_at);
        let local_host = find_local_host(cfg).cloned();
        let local_probe = local_health.as_ref().map(classify_gateway_health);

        // A restart that outlived its budget clears by itself once the gateway is healthy.
        let (building_app, gateway_restart, build_stage, last_error, live_sessions, can_interrupt) =
            match self.runtime.lock() {
                Ok(mut rt) => {
                    rt.gateway_restart = rt.gateway_restart.reconciled_with(local_probe);
                    if local_probe == Some(GatewayProbe::Healthy) {
                        rt.release_serving_command();
                    }
                    let waiting = rt.gateway_restart.stage() == Some(RestartStage::WaitingForIdle);
                    (
                        rt.building_app,
                        rt.gateway_restart,
                        rt.build_stage.clone(),
                        rt.last_error.clone(),
                        if waiting { rt.restart_live_sessions } else { None },
                        waiting && rt.restart_can_interrupt && !rt.restart_interrupt_requested,
                    )
                }
                Err(_) => (false, GatewayRestartState::Idle, None, None, None, false),
            };

        let hermes_home_explicit = local_host
            .as_ref()
            .is_some_and(|h| configured_hermes_home(h.hermes_home.as_deref()).is_some());
        let hermes_home = local_host
            .as_ref()
            .and_then(|h| resolve_hermes_home(h.hermes_home.as_deref()));

        let repo_dir_clone = repo_dir.clone();
        let not_installable = PluginInstall::Absent { installable: false };
        let build_sha = stamps.build_sha.clone();
        let cached_behind = self.behind_cache.lock().ok().and_then(|c| c.clone());
        let (repo_shas, binary_newer_on_disk, plugin_install, behind, repo_head_version) =
            tokio::task::spawn_blocking(move || {
                let Some(ref dir) = repo_dir_clone else {
                    return (RepoShas::default(), false, not_installable, None, None);
                };
                let plugin_install = inspect_installed_plugin_from_src(
                    &dir.join("plugins").join("iris-gateway-bridge"),
                    hermes_home.as_deref(),
                    hermes_home_explicit,
                );
                let shas = read_repo_shas(dir);
                let newer_bin = is_release_binary_newer(dir, binary_baseline);
                // Counting commits is one more git call, so it runs only when the head moved.
                let behind = shas.head_sha.clone().map(|head| match cached_behind {
                    Some((cached_head, count)) if cached_head == head => (head, count),
                    _ => {
                        let count = count_commits_behind(dir, &build_sha, &head);
                        (head, count)
                    }
                });
                let version = read_repo_version(dir);
                (shas, newer_bin, plugin_install, behind, version)
            })
            .await
            .unwrap_or_else(|_| (RepoShas::default(), false, not_installable, None, None));
        let commits_behind = behind.as_ref().and_then(|(_, count)| *count);
        if let Ok(mut cache) = self.behind_cache.lock() {
            *cache = behind;
        }

        let local_gateway_host_name = local_host.as_ref().map(|h| h.name.clone());
        let local_gateway_online = local_health.as_ref().map(|h| h.online).unwrap_or(true);
        let local_gateway_status = local_health.as_ref().map(|h| {
            h.gateway_state
                .clone()
                .unwrap_or_else(|| h.status.clone())
        });
        let flags = evaluate_staleness(
            &stamps,
            &repo_shas,
            commits_behind,
            binary_newer_on_disk,
            plugin_install,
            local_probe,
            gateway_restart.in_flight(),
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
            repo_head_version,
            commits_behind,
            running_exe_modified_secs: self
                .running_exe_mtime
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs()),
            is_dev_mode: cfg!(debug_assertions),
            repo_available: repo_dir.is_some(),
            bundled_plugin_available,
            app_stale: flags.app_stale,
            ui_only_stale: flags.ui_only_stale,
            rust_stale: flags.rust_stale,
            binary_newer_on_disk,
            plugin_stale: flags.plugin_stale,
            gateway_needs_restart: flags.gateway_needs_restart,
            local_gateway_host_id: local_host.map(|h| h.id),
            local_gateway_host_name,
            local_gateway_online,
            local_gateway_status,
            building_app,
            restarting_gateway: matches!(gateway_restart, GatewayRestartState::Running { .. }),
            gateway_restart_stage: gateway_restart.stage(),
            gateway_restart_elapsed_secs: gateway_restart
                .started_at()
                .map(|at| at.elapsed().as_secs()),
            gateway_restart_live_sessions: live_sessions,
            gateway_restart_can_interrupt: can_interrupt,
            build_stage,
            last_error,
            active_runs,
        }
    }

    /// Trigger a WebView reload (dev UI-only), direct relaunch (newer binary on disk),
    /// or background `pnpm run tauri build --no-bundle` + relaunch.
    #[cfg(feature = "desktop")]
    pub async fn reload_or_restart_app(
        self: &Arc<Self>,
        app: AppHandle,
        cfg: &IrisConfig,
        gateway: &Arc<GatewayClient>,
        links: &Arc<SessionLinks>,
        local_active_streams: u32,
        resume_ctx: Option<RestartResumeContext>,
    ) -> Result<DeployActionResult, String> {
        let status = self.get_status(cfg, gateway, links, local_active_streams).await;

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
                if let Some(ref ctx) = resume_ctx {
                    let _ = restart_resume::capture_before_restart(ctx, false, None).await;
                }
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
        let res = self
            .start_background_rebuild(app, repo_dir, "Building Iris…", resume_ctx)
            .await?;
        if res.action == "already_in_progress" {
            return Ok(res);
        }

        Ok(DeployActionResult {
            action: "building_and_restarting".to_string(),
            message: "Building Iris and restarting automatically when complete…".to_string(),
        })
    }

    fn resolve_local_host_for_action(
        cfg: &IrisConfig,
        host_id: Option<&str>,
        non_local_err: &str,
    ) -> Result<HostConfig, String> {
        match host_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => {
                let host = cfg
                    .hosts
                    .iter()
                    .find(|h| h.id == id)
                    .cloned()
                    .ok_or_else(|| format!("Unknown gateway host '{id}'."))?;
                if !is_local_base_url(&host.base_url) {
                    return Err(non_local_err.to_string());
                }
                Ok(host)
            }
            None => find_local_host(cfg)
                .cloned()
                .ok_or_else(|| "No local Hermes gateway host is configured.".to_string()),
        }
    }

    /// Sync the optional `iris-gateway-bridge` plugin (when running from a git checkout) and
    /// restart the local Hermes gateway. Returns at once; a background task launches the restart
    /// command and then watches `/health`. Success is decided by health, never by how long the
    /// command takes, and the command is never killed.
    pub async fn restart_local_gateway(
        self: &Arc<Self>,
        cfg: &IrisConfig,
        host_id: Option<&str>,
        gateway: &Arc<GatewayClient>,
        links: &Arc<SessionLinks>,
        resume_ctx: Option<RestartResumeContext>,
    ) -> Result<DeployActionResult, String> {
        let local_host = Self::resolve_local_host_for_action(
            cfg,
            host_id,
            "Restarting a gateway directly is only available for gateways on this computer.",
        )?;
        self.start_local_gateway_restart_inner(
            cfg,
            local_host,
            gateway,
            links,
            resume_ctx,
            LocalGatewaySyncMode::SyncBeforeRestart,
            "Restarting local Hermes gateway…".to_string(),
        )
        .await
    }

    /// Install the bundled `iris-gateway-bridge` plugin into a local gateway's Hermes home,
    /// enable it in `config.yaml` (without altering `delegation.backend` or unrelated files),
    /// and trigger a safe local gateway restart (with wait-for-idle protection).
    pub async fn install_local_bridge_plugin(
        self: &Arc<Self>,
        cfg: &IrisConfig,
        host_id: Option<&str>,
        gateway: &Arc<GatewayClient>,
        links: &Arc<SessionLinks>,
        resume_ctx: Option<RestartResumeContext>,
    ) -> Result<DeployActionResult, String> {
        let local_host = Self::resolve_local_host_for_action(
            cfg,
            host_id,
            "One-click bridge installation is only available for gateways on this computer.",
        )?;

        // Refuse to mutate plugin files while a gateway restart is already running.
        {
            let rt = self
                .runtime
                .lock()
                .map_err(|_| "deploy state lock poisoned".to_string())?;
            if rt.gateway_restart.in_flight() {
                return Ok(DeployActionResult {
                    action: "already_in_progress".to_string(),
                    message: "Local gateway restart is already in progress.".to_string(),
                });
            }
            if rt.restart_command_running() {
                return Err(
                    "The previous gateway restart command is still running. Wait for it to finish; \
                     Iris reconnects by itself when /health returns 200."
                        .to_string(),
                );
            }
        }

        let src_dir = self.bundled_plugin_dir().ok_or_else(|| {
            "Bundled iris-gateway-bridge plugin files are not available in this Iris installation."
                .to_string()
        })?;
        let hermes_home =
            resolve_local_hermes_home_for_install(local_host.hermes_home.as_deref())?;

        let summary = tokio::task::spawn_blocking(move || {
            install_plugin_to_hermes_home(&src_dir, &hermes_home)
        })
        .await
        .map_err(|e| format!("Bridge plugin installation task failed: {e}"))??;

        let version_suffix = summary
            .plugin_version
            .as_deref()
            .map(|v| format!(" (v{v})"))
            .unwrap_or_default();
        self.start_local_gateway_restart_inner(
            cfg,
            local_host,
            gateway,
            links,
            resume_ctx,
            LocalGatewaySyncMode::SkipSync,
            format!("Installed iris-gateway-bridge{version_suffix}. Restarting local gateway…"),
        )
        .await
    }

    async fn start_local_gateway_restart_inner(
        self: &Arc<Self>,
        cfg: &IrisConfig,
        local_host: HostConfig,
        gateway: &Arc<GatewayClient>,
        links: &Arc<SessionLinks>,
        resume_ctx: Option<RestartResumeContext>,
        sync_mode: LocalGatewaySyncMode,
        started_message: String,
    ) -> Result<DeployActionResult, String> {
        // Check in-flight status before capturing so duplicate clicks never overwrite the journal.
        {
            let rt = self
                .runtime
                .lock()
                .map_err(|_| "deploy state lock poisoned".to_string())?;
            if rt.gateway_restart.in_flight() {
                return Ok(DeployActionResult {
                    action: "already_in_progress".to_string(),
                    message: "Local gateway restart is already in progress.".to_string(),
                });
            }
            if rt.restart_command_running() {
                return Err(
                    "The previous gateway restart command is still running. Wait for it to finish; \
                     Iris reconnects by itself when /health returns 200."
                        .to_string(),
                );
            }
        }

        let captured_restart_id = if let Some(ref ctx) = resume_ctx {
            restart_resume::capture_before_restart(ctx, true, Some(local_host.id.clone()))
                .await
                .ok()
                .map(|j| j.restart_id)
        } else {
            None
        };

        let started_at = Instant::now();
        {
            let mut rt = self
                .runtime
                .lock()
                .map_err(|_| "deploy state lock poisoned".to_string())?;
            if rt.gateway_restart.in_flight() {
                if let Some(ref ctx) = resume_ctx {
                    ctx.manager
                        .cancel_unarmed_journal(captured_restart_id.as_deref());
                }
                return Ok(DeployActionResult {
                    action: "already_in_progress".to_string(),
                    message: "Local gateway restart is already in progress.".to_string(),
                });
            }
            // A second restart command would stop the gateway the first one is still starting.
            if rt.restart_command_running() {
                if let Some(ref ctx) = resume_ctx {
                    ctx.manager
                        .cancel_unarmed_journal(captured_restart_id.as_deref());
                }
                return Err(
                    "The previous gateway restart command is still running. Wait for it to finish; \
                     Iris reconnects by itself when /health returns 200."
                        .to_string(),
                );
            }
            rt.gateway_restart = GatewayRestartState::Running {
                started_at,
                stage: RestartStage::Preparing,
            };
            rt.restart_command = None;
            rt.restart_live_sessions = None;
            rt.restart_can_interrupt = false;
            rt.restart_interrupt_requested = false;
            rt.last_error = None;
        }

        let checkout_plugin_dir = match sync_mode {
            LocalGatewaySyncMode::SyncBeforeRestart => self.checkout_plugin_dir(),
            LocalGatewaySyncMode::SkipSync => None,
        };
        let mgr = Arc::clone(self);
        let gw = Arc::clone(gateway);
        let links = Arc::clone(links);
        let cfg = cfg.clone();
        let budget = gateway_restart_budget(local_host.gateway_restart_timeout_secs);

        tokio::spawn(async move {
            let host_for_cmd = local_host.clone();
            let synced = tokio::task::spawn_blocking(move || -> Result<(), String> {
                if let Some(plugin_src) = checkout_plugin_dir {
                    let explicit_home =
                        configured_hermes_home(host_for_cmd.hermes_home.as_deref()).is_some();
                    if let Some(hermes_home) =
                        resolve_hermes_home(host_for_cmd.hermes_home.as_deref())
                            .filter(|_| plugin_src.is_dir())
                    {
                        let plugin_dst = installed_plugin_dir(&hermes_home);
                        if explicit_home || plugin_dst.is_dir() {
                            sync_plugin_to_hermes_home(&plugin_src, &hermes_home)?;
                        }
                    }
                }
                Ok(())
            })
            .await;
            let sync_error = match synced {
                Ok(Ok(())) => None,
                Ok(Err(err)) => Some(err),
                Err(join_err) => Some(format!("Gateway restart task failed: {join_err}")),
            };
            if let Some(err) = sync_error {
                if let Some(ref ctx) = resume_ctx {
                    ctx.manager
                        .cancel_unarmed_journal(captured_restart_id.as_deref());
                }
                mgr.finish_restart(RestartOutcome::Failed(err));
                return;
            }

            let custom_command = local_host
                .gateway_restart_command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let can_interrupt = custom_command.is_none();
            // A command of the user may go on after it has started the new gateway, so only
            // Hermes's own is over as soon as another process answers.
            let old_pid = if custom_command.is_none() {
                crate::native_gateway::probe_gateway_process(&links, &gw, &cfg, &local_host.id)
                    .await
                    .1
            } else {
                None
            };
            let mut waiting_since: Option<Instant> = None;

            let outcome = loop {
                let interrupt = mgr
                    .runtime
                    .lock()
                    .map(|rt| rt.restart_interrupt_requested)
                    .unwrap_or(false);
                let command_str = restart_command_line(custom_command.as_deref(), interrupt);
                let hermes_home = local_host.hermes_home.clone();
                let launched = tokio::task::spawn_blocking(move || {
                    let path = path_with_hermes(hermes_home.as_deref());
                    spawn_gateway_restart_command(&command_str, path)
                })
                .await;
                let command = match launched {
                    Ok(Ok(command)) => command,
                    Ok(Err(err)) => break RestartOutcome::Failed(err),
                    Err(join_err) => {
                        break RestartOutcome::Failed(format!(
                            "Gateway restart task failed: {join_err}"
                        ))
                    }
                };
                if let Ok(mut rt) = mgr.runtime.lock() {
                    rt.restart_command = Some(Arc::clone(&command));
                    rt.restart_command_may_serve = custom_command.is_none();
                }

                // Each attempt gets the full budget from the moment it is launched.
                let attempt_started = Instant::now();
                let (links_ref, gw_ref, cfg_ref, host_id) =
                    (&links, &gw, &cfg, local_host.id.as_str());
                let mgr_for_stage = Arc::clone(&mgr);
                let retrying_after_refusal = waiting_since.is_some();
                let attempt = drive_restart_wait(
                    RestartWait::new(budget, GATEWAY_RESTART_SETTLE),
                    move || async move {
                        let (health, pid) = crate::native_gateway::probe_gateway_process(
                            links_ref, gw_ref, cfg_ref, host_id,
                        )
                        .await;
                        match classify_gateway_health(&health) {
                            GatewayProbe::Healthy
                                if old_pid.is_some() && pid.is_some() && pid != old_pid =>
                            {
                                GatewayProbe::Replaced
                            }
                            probe => probe,
                        }
                    },
                    || {
                        command
                            .lock()
                            .map(|st| st.clone())
                            .unwrap_or(CommandState::Succeeded)
                    },
                    || attempt_started.elapsed(),
                    tokio::time::sleep,
                    |stage| {
                        mgr_for_stage
                            .set_restart_stage(attempt_stage(retrying_after_refusal, stage))
                    },
                    GATEWAY_RESTART_POLL_INTERVAL,
                )
                .await;

                let RestartOutcome::Refused { live_sessions } = attempt else {
                    break attempt;
                };
                // Hermes stopped nothing. Wait for the live chats to finish, then try again.
                let since = *waiting_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= GATEWAY_RESTART_IDLE_WAIT_MAX {
                    break RestartOutcome::Failed(format!(
                        "Hermes kept refusing to restart for {} because {} still had a reply in \
                         progress. Nothing was stopped; try again when they finish.",
                        format_duration(GATEWAY_RESTART_IDLE_WAIT_MAX),
                        live_session_phrase(live_sessions)
                    ));
                }
                if let Ok(mut rt) = mgr.runtime.lock() {
                    rt.restart_live_sessions = Some(live_sessions);
                    rt.restart_can_interrupt = can_interrupt;
                }
                mgr.set_restart_stage(RestartStage::WaitingForIdle);
                // Sleep in short steps so "Restart now" takes effect at once.
                let retry_at = Instant::now() + GATEWAY_RESTART_IDLE_RETRY;
                while Instant::now() < retry_at {
                    let interrupt_now = mgr
                        .runtime
                        .lock()
                        .map(|rt| rt.restart_interrupt_requested)
                        .unwrap_or(false);
                    if interrupt_now {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            };
            if let Ok(mut rt) = mgr.runtime.lock() {
                rt.restart_live_sessions = None;
                rt.restart_can_interrupt = false;
                rt.restart_interrupt_requested = false;
            }
            let succeeded = matches!(outcome, RestartOutcome::Succeeded);
            let still_starting = matches!(outcome, RestartOutcome::StillStarting);
            mgr.finish_restart(outcome);
            if let Some(ctx) = resume_ctx {
                if succeeded {
                    ctx.manager
                        .arm_gateway_restart(captured_restart_id.as_deref());
                    // Reconcile even with auto-resume off: the entries settle as skipped (nothing
                    // is sent), the journal is pruned and the restart notice is emitted.
                    let _ = restart_resume::run_restart_resume_with_context(&ctx).await;
                } else if still_starting {
                    // The old gateway already went down and is slowly booting; arm the journal so
                    // `iris://host-link-ready` reconciles as soon as it finishes starting.
                    ctx.manager
                        .arm_gateway_restart(captured_restart_id.as_deref());
                } else {
                    ctx.manager
                        .cancel_unarmed_journal(captured_restart_id.as_deref());
                }
            }
        });

        Ok(DeployActionResult {
            action: "restarting_gateway".to_string(),
            message: started_message,
        })
    }

    /// "Restart now" while a restart waits for live chats: the next attempt interrupts them.
    pub fn interrupt_waiting_gateway_restart(&self) -> Result<DeployActionResult, String> {
        let mut rt = self
            .runtime
            .lock()
            .map_err(|_| "deploy state lock poisoned".to_string())?;
        if rt.gateway_restart.stage() != Some(RestartStage::WaitingForIdle) {
            return Err("No gateway restart is waiting for live chats.".to_string());
        }
        if !rt.restart_can_interrupt {
            return Err(
                "This host uses a custom restart command, so Iris cannot interrupt live chats \
                 for it. Wait for them to finish."
                    .to_string(),
            );
        }
        rt.restart_interrupt_requested = true;
        Ok(DeployActionResult {
            action: "interrupting_live_sessions".to_string(),
            message: "Restarting now and interrupting the live chats…".to_string(),
        })
    }
}

/// The restart command line for one attempt. Only the default command gets the interrupt
/// flag: Iris cannot know how a custom command takes one.
fn restart_command_line(custom_command: Option<&str>, interrupt: bool) -> String {
    match custom_command {
        Some(custom) => custom.to_string(),
        None if interrupt => {
            format!("{DEFAULT_GATEWAY_RESTART_COMMAND} {GATEWAY_RESTART_INTERRUPT_FLAG}")
        }
        None => DEFAULT_GATEWAY_RESTART_COMMAND.to_string(),
    }
}

/// Stage shown while one restart attempt runs. A retry after a refusal keeps showing the
/// wait until the gateway actually goes down: the old process answering `/health` is not
/// news then, and flashing "Stopping" every few seconds would say something is stopping.
fn attempt_stage(retrying_after_refusal: bool, observed: RestartStage) -> RestartStage {
    match observed {
        RestartStage::Stopping if retrying_after_refusal => RestartStage::WaitingForIdle,
        other => other,
    }
}

fn live_session_phrase(count: u32) -> String {
    if count == 1 {
        "1 chat".to_string()
    } else {
        format!("{count} chats")
    }
}

/// Effective restart budget for a host: the configured `gatewayRestartTimeoutSecs`
/// (never below `GATEWAY_RESTART_MIN_BUDGET`), else `GATEWAY_RESTART_BUDGET`.
pub fn gateway_restart_budget(configured_secs: Option<u64>) -> Duration {
    match configured_secs {
        Some(secs) if secs > 0 => Duration::from_secs(secs).max(GATEWAY_RESTART_MIN_BUDGET),
        _ => GATEWAY_RESTART_BUDGET,
    }
}

/// Result of one observation while a restart is in flight.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestartStep {
    Continue(RestartStage),
    Done(RestartOutcome),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestartOutcome {
    /// The gateway answers healthy again.
    Succeeded,
    /// A real failure: the user may retry.
    Failed(String),
    /// Hermes declined to interrupt live sessions; nothing was stopped. Iris waits and retries.
    Refused { live_sessions: u32 },
    /// The budget ran out while the gateway was still down or booting. Not a failure of
    /// the restart: Iris keeps the action unavailable and reconnects when it is healthy.
    StillStarting,
}

/// Pure decision logic of the restart wait. It is fed one observation per poll (elapsed
/// time, state of the restart command, health probe) and holds no clock of its own.
#[derive(Debug, Clone)]
pub struct RestartWait {
    budget: Duration,
    settle: Duration,
    seen_offline: bool,
    seen_transition: bool,
    command_done_at: Option<Duration>,
}

impl RestartWait {
    pub fn new(budget: Duration, settle: Duration) -> Self {
        Self {
            budget,
            settle,
            seen_offline: false,
            seen_transition: false,
            command_done_at: None,
        }
    }

    pub fn observe(
        &mut self,
        elapsed: Duration,
        command: &CommandState,
        probe: GatewayProbe,
    ) -> RestartStep {
        // A non-zero exit is a real failure whenever it arrives.
        if let CommandState::Failed(message) = command {
            return RestartStep::Done(RestartOutcome::Failed(message.clone()));
        }
        if let CommandState::Refused { live_sessions } = command {
            return RestartStep::Done(RestartOutcome::Refused {
                live_sessions: *live_sessions,
            });
        }
        // A gateway that is not a service can be back between two probes, and the restart
        // command then is the new gateway: it does not return.
        if probe == GatewayProbe::Replaced {
            return RestartStep::Done(RestartOutcome::Succeeded);
        }
        if *command == CommandState::Succeeded && self.command_done_at.is_none() {
            self.command_done_at = Some(elapsed);
        }
        match probe {
            GatewayProbe::Offline => self.seen_offline = true,
            GatewayProbe::Transitional => self.seen_transition = true,
            GatewayProbe::Healthy | GatewayProbe::Replaced | GatewayProbe::Unhealthy => {}
        }

        // Evidence that the old process went away, or announced that it is going.
        let restart_observed = self.seen_offline || self.seen_transition;
        if probe == GatewayProbe::Healthy {
            let settled = self
                .command_done_at
                .is_some_and(|done| elapsed.saturating_sub(done) >= self.settle);
            if restart_observed || settled {
                return RestartStep::Done(RestartOutcome::Succeeded);
            }
        }

        if elapsed >= self.budget {
            let still_booting = probe == GatewayProbe::Offline
                || (restart_observed && probe != GatewayProbe::Healthy);
            return RestartStep::Done(if still_booting {
                RestartOutcome::StillStarting
            } else if probe == GatewayProbe::Healthy && *command == CommandState::Succeeded {
                RestartOutcome::Succeeded
            } else if *command == CommandState::Running {
                RestartOutcome::Failed(format!(
                    "The gateway restart command is still running after {} and the local gateway \
                     never went down. Check the restart command configured for this host.",
                    format_duration(self.budget)
                ))
            } else {
                RestartOutcome::Failed(format!(
                    "The restart command finished, but the local gateway did not report healthy \
                     within {}.",
                    format_duration(self.budget)
                ))
            });
        }

        RestartStep::Continue(if self.seen_offline {
            RestartStage::Starting
        } else {
            RestartStage::Stopping
        })
    }
}

/// Poll loop of a gateway restart. Every side effect is injected (health probe, command
/// state, clock, sleep, stage reporting), so tests run it with a scripted gateway and a
/// fake clock.
async fn drive_restart_wait<Probe, ProbeFut, Sleep, SleepFut>(
    mut wait: RestartWait,
    mut probe: Probe,
    mut command: impl FnMut() -> CommandState,
    mut elapsed: impl FnMut() -> Duration,
    mut sleep: Sleep,
    mut on_stage: impl FnMut(RestartStage),
    interval: Duration,
) -> RestartOutcome
where
    Probe: FnMut() -> ProbeFut,
    ProbeFut: Future<Output = GatewayProbe>,
    Sleep: FnMut(Duration) -> SleepFut,
    SleepFut: Future<Output = ()>,
{
    loop {
        let observed = probe().await;
        match wait.observe(elapsed(), &command(), observed) {
            RestartStep::Done(outcome) => return outcome,
            RestartStep::Continue(stage) => {
                on_stage(stage);
                sleep(interval).await;
            }
        }
    }
}

/// Runtime state and banner error that follow from a finished restart wait.
fn state_after_outcome(
    outcome: RestartOutcome,
    started_at: Instant,
) -> (GatewayRestartState, Option<String>) {
    match outcome {
        RestartOutcome::Succeeded => (GatewayRestartState::Idle, None),
        RestartOutcome::Failed(message) => (GatewayRestartState::Idle, Some(message)),
        // The caller retries a refusal; reaching here means it gave up without a message.
        RestartOutcome::Refused { live_sessions } => (
            GatewayRestartState::Idle,
            Some(format!(
                "Hermes refused to restart while {} had a reply in progress. Nothing was stopped.",
                live_session_phrase(live_sessions)
            )),
        ),
        RestartOutcome::StillStarting => (GatewayRestartState::StillStarting { started_at }, None),
    }
}

fn format_duration(d: Duration) -> String {
    let secs = d.as_secs();
    match (secs / 60, secs % 60) {
        (0, s) => format!("{s}s"),
        (m, 0) => format!("{m}m"),
        (m, s) => format!("{m}m {s}s"),
    }
}

/// Pure staleness evaluation logic (unit-tested independently of git/filesystem).
///
/// `local_probe` is `None` when no local gateway host is configured. A restart prompt must
/// be something a restart can clear, so:
/// - plugin staleness follows the on-disk comparison whenever an installed copy exists; the
///   build stamp is consulted only when there is none and a sync would install one;
/// - a gateway that answers but rejects the API key, or that is itself mid-restart, does
///   not ask for a restart;
/// - nothing asks for a restart while one started from Iris is still in flight.
pub fn evaluate_staleness(
    stamps: &BuildStamps,
    repo: &RepoShas,
    commits_behind: Option<u32>,
    binary_newer_on_disk: bool,
    plugin_install: PluginInstall,
    local_probe: Option<GatewayProbe>,
    iris_restart_in_flight: bool,
) -> StalenessFlags {
    // When git confirms HEAD has 0 commits absent from the running build (same commit or an
    // older checkout), differing source SHAs come from the build being newer, not the checkout.
    let checkout_has_newer_commits = commits_behind != Some(0);
    let ui_stale =
        checkout_has_newer_commits && is_sha_newer(&stamps.ui_source_sha, repo.ui_source_sha.as_deref());
    let rust_stale = checkout_has_newer_commits
        && is_sha_newer(&stamps.rust_source_sha, repo.rust_source_sha.as_deref());
    let app_stale = ui_stale || rust_stale || binary_newer_on_disk;
    let ui_only_stale = ui_stale && !rust_stale && !binary_newer_on_disk;

    let plugin_stale = match plugin_install {
        PluginInstall::Matches => false,
        PluginInstall::Differs => true,
        PluginInstall::Absent { installable } => {
            installable
                && checkout_has_newer_commits
                && is_sha_newer(&stamps.plugin_source_sha, repo.plugin_source_sha.as_deref())
        }
    };
    let gateway_down_or_unhealthy = matches!(
        local_probe,
        Some(GatewayProbe::Offline | GatewayProbe::Unhealthy)
    );
    let gateway_needs_restart =
        !iris_restart_in_flight && (plugin_stale || gateway_down_or_unhealthy);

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

pub(crate) fn find_local_host(cfg: &IrisConfig) -> Option<&HostConfig> {
    cfg.hosts
        .iter()
        .find(|h| is_local_base_url(&h.base_url))
}

/// Classify a health probe for restart purposes.
///
/// An HTTP 401 from `/health/detailed` (`auth_error`) proves the API server is up; a wrong
/// or missing API key is a configuration problem that no restart fixes, so it counts as
/// healthy here (the header health pill still shows the auth error). Likewise a status
/// word Iris does not know is not treated as a reason to restart.
pub fn classify_gateway_health(h: &HostHealthStatus) -> GatewayProbe {
    if !h.online {
        return GatewayProbe::Offline;
    }
    let status = h.status.trim().to_ascii_lowercase();
    let state = h
        .gateway_state
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let mentions = |words: &[&str]| words.iter().any(|w| status.contains(w) || state.contains(w));

    if status == "auth_error" {
        GatewayProbe::Healthy
    } else if mentions(&["start", "drain", "stopping", "shutting", "booting", "initializ"]) {
        // "start" also matches "restarting": the gateway is already on its way down or up.
        GatewayProbe::Transitional
    } else if mentions(&["error", "unhealthy", "fail"]) {
        GatewayProbe::Unhealthy
    } else if mentions(&["degraded"]) {
        // "degraded" is what Hermes reports, as `status` and often as `gateway_state` too, while
        // the API is serving and something beside it is wrong: a messaging platform that failed
        // to connect, disk space. This answer itself came from the API, sessions and streaming
        // work, and a restart cannot fix a missing credential. Never a restart prompt; the
        // host's `issues` say what is wrong.
        GatewayProbe::Healthy
    } else {
        GatewayProbe::Healthy
    }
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

/// How many commits `head` has that the running build (`build_sha`) does not. `None` when the
/// build is unstamped or git cannot answer (for example the build commit is not in the checkout).
fn count_commits_behind(repo_dir: &Path, build_sha: &str, head: &str) -> Option<u32> {
    let build_sha = build_sha.trim();
    if !is_plain_sha(build_sha) || !is_plain_sha(head) {
        return None;
    }
    if build_sha == head {
        return Some(0);
    }
    parse_commit_count(&run_git(
        repo_dir,
        &["rev-list", "--count", &format!("{build_sha}..{head}")],
    )?)
}

/// A hexadecimal commit id; rejects `unstamped` and anything git could read as an option.
fn is_plain_sha(value: &str) -> bool {
    (7..=40).contains(&value.len()) && value.chars().all(|c| c.is_ascii_hexdigit())
}

fn parse_commit_count(output: &str) -> Option<u32> {
    output.trim().parse::<u32>().ok()
}

/// The `version` of the `[package]` table in the checkout's `src-tauri/Cargo.toml`.
fn read_repo_version(repo_dir: &Path) -> Option<String> {
    let manifest = fs::read_to_string(repo_dir.join("src-tauri").join("Cargo.toml")).ok()?;
    parse_package_version(&manifest)
}

fn parse_package_version(manifest: &str) -> Option<String> {
    let mut in_package = false;
    for line in manifest.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_package = line == "[package]";
            continue;
        }
        if !in_package {
            continue;
        }
        if let Some((key, value)) = line.split_once('=') {
            if key.trim() == "version" {
                let version = value.trim().trim_matches('"').trim();
                return (!version.is_empty()).then(|| version.to_string());
            }
        }
    }
    None
}

fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if !rest.starts_with("UNC\\") {
                return PathBuf::from(rest);
            }
        }
    }
    path.to_path_buf()
}

fn is_iris_checkout(dir: &Path) -> bool {
    dir.is_dir() && dir.join(".git").exists() && dir.join("src-tauri").join("Cargo.toml").is_file()
}

/// Locate the Iris git checkout containing `exe` when running from `<checkout>/src-tauri/target/...`.
fn repo_dir_from_exe(exe: &Path) -> Option<PathBuf> {
    let clean = strip_windows_verbatim_prefix(exe);
    for ancestor in clean.ancestors().skip(1) {
        if is_iris_checkout(ancestor)
            && clean.starts_with(ancestor.join("src-tauri").join("target"))
        {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

/// Resolve the local Iris git checkout for this binary.
///
/// Prefer the checkout containing the running executable under `src-tauri/target` so a binary
/// built in a temporary worktree (and copied or output into a main checkout) still tracks and
/// rebuilds the checkout it runs from. Otherwise fall back to the build-time `IRIS_REPO_DIR`
/// stamp, or its nearest enclosing Iris checkout if a nested worktree was removed.
pub(crate) fn resolve_repo_dir(
    stamped_repo_dir: Option<&Path>,
    running_exe: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(exe_repo) = running_exe.and_then(repo_dir_from_exe) {
        return Some(exe_repo);
    }
    let stamped = stamped_repo_dir?;
    if stamped.is_dir() && stamped.join(".git").exists() {
        return Some(stamped.to_path_buf());
    }
    for ancestor in stamped.ancestors().skip(1) {
        if is_iris_checkout(ancestor) {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

pub fn release_binary_path(repo_dir: &Path) -> PathBuf {
    let bin_name = if cfg!(windows) { "iris.exe" } else { "iris" };
    repo_dir
        .join("src-tauri")
        .join("target")
        .join("release")
        .join(bin_name)
}

/// Whether the release binary on disk is newer than `baseline` (the running executable's
/// mtime captured at startup, or the process start time when that is unavailable).
fn is_release_binary_newer(repo_dir: &Path, baseline: SystemTime) -> bool {
    let release_bin = release_binary_path(repo_dir);
    let Ok(release_meta) = fs::metadata(&release_bin) else {
        return false;
    };
    let Ok(release_mtime) = release_meta.modified() else {
        return false;
    };

    // Require a 2-second lead so clock granularity or self-startup never false-triggers.
    release_mtime
        .duration_since(baseline)
        .map(|d| d > Duration::from_secs(2))
        .unwrap_or(false)
}

fn configured_hermes_home(configured: Option<&str>) -> Option<PathBuf> {
    configured
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

pub(crate) fn resolve_hermes_home(configured: Option<&str>) -> Option<PathBuf> {
    if let Some(explicit) = configured_hermes_home(configured) {
        return Some(explicit);
    }
    let home = directories::BaseDirs::new()?.home_dir().to_path_buf();
    let candidate = home.join(".hermes");
    if candidate.is_dir() {
        Some(candidate)
    } else {
        None
    }
}

const BRIDGE_PLUGIN_NAME: &str = "iris-gateway-bridge";

#[cfg(test)]
fn plugin_source_dir(repo_dir: &Path) -> PathBuf {
    repo_dir.join("plugins").join(BRIDGE_PLUGIN_NAME)
}

fn installed_plugin_dir(hermes_home: &Path) -> PathBuf {
    hermes_home.join("plugins").join(BRIDGE_PLUGIN_NAME)
}

/// Named Hermes profile directories under `<hermes_home>/profiles/`.
/// Skips hidden directories (such as `.deleted`), `default` (root `hermes_home` is the default
/// profile), and directories that carry neither `profile.yaml` nor `config.yaml`.
fn named_profile_homes(hermes_home: &Path) -> Vec<PathBuf> {
    let profiles_dir = hermes_home.join("profiles");
    let Ok(entries) = fs::read_dir(&profiles_dir) else {
        return Vec::new();
    };
    let mut homes: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            if !path.is_dir() {
                return false;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                return false;
            };
            if name.starts_with('.') || name.eq_ignore_ascii_case("default") {
                return false;
            }
            path.join("profile.yaml").is_file() || path.join("config.yaml").is_file()
        })
        .collect();
    homes.sort();
    homes
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LocalGatewaySyncMode {
    SyncBeforeRestart,
    SkipSync,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PluginConfigState {
    Enabled,
    Disabled,
    Unlisted,
}

fn line_indent(line: &str) -> usize {
    line.bytes().take_while(|b| *b == b' ').count()
}

fn strip_yaml_comment(s: &str) -> &str {
    match s.find('#') {
        Some(idx) => s[..idx].trim(),
        None => s.trim(),
    }
}

fn unquote_yaml_scalar(s: &str) -> &str {
    let t = s.trim();
    if t.len() >= 2
        && ((t.starts_with('"') && t.ends_with('"'))
            || (t.starts_with('\'') && t.ends_with('\'')))
    {
        &t[1..t.len() - 1]
    } else {
        t
    }
}

fn flow_list_contains(flow: &str, plugin_name: &str) -> bool {
    let inner = flow
        .trim()
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or("");
    inner
        .split(',')
        .any(|item| unquote_yaml_scalar(item) == plugin_name)
}

/// Inspect the top-level `plugins:` block in a Hermes `config.yaml` to see whether
/// `plugin_name` is enabled, explicitly disabled, or unlisted.
fn plugin_config_state(config_text: &str, plugin_name: &str) -> PluginConfigState {
    let mut in_plugins = false;
    let mut plugins_child_indent: Option<usize> = None;
    let mut active_list: Option<&'static str> = None;
    let mut list_key_indent = 0usize;
    let mut enabled = false;
    let mut disabled = false;

    for raw_line in config_text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line_indent(raw_line);
        if indent == 0 {
            active_list = None;
            plugins_child_indent = None;
            let clean = strip_yaml_comment(trimmed);
            in_plugins = clean == "plugins:" || clean.starts_with("plugins: ");
            continue;
        }
        if !in_plugins {
            continue;
        }
        let child_indent = *plugins_child_indent.get_or_insert(indent);
        if let Some(kind) = active_list {
            if indent > list_key_indent || (indent == list_key_indent && trimmed.starts_with("- ")) {
                if let Some(rest) = trimmed.strip_prefix("- ") {
                    let item = unquote_yaml_scalar(strip_yaml_comment(rest));
                    if item == plugin_name {
                        if kind == "enabled" {
                            enabled = true;
                        } else {
                            disabled = true;
                        }
                    }
                    continue;
                }
            }
            if indent <= list_key_indent {
                active_list = None;
            }
        }
        if indent != child_indent {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("enabled:") {
            let val = strip_yaml_comment(rest);
            if val.starts_with('[') {
                if flow_list_contains(val, plugin_name) {
                    enabled = true;
                }
                active_list = None;
            } else {
                active_list = Some("enabled");
                list_key_indent = indent;
            }
        } else if let Some(rest) = trimmed.strip_prefix("disabled:") {
            let val = strip_yaml_comment(rest);
            if val.starts_with('[') {
                if flow_list_contains(val, plugin_name) {
                    disabled = true;
                }
                active_list = None;
            } else {
                active_list = Some("disabled");
                list_key_indent = indent;
            }
        }
    }

    if disabled {
        PluginConfigState::Disabled
    } else if enabled {
        PluginConfigState::Enabled
    } else {
        PluginConfigState::Unlisted
    }
}

fn plugin_config_state_for_home(home: &Path, plugin_name: &str) -> Option<PluginConfigState> {
    let text = fs::read_to_string(home.join("config.yaml")).ok()?;
    Some(plugin_config_state(&text, plugin_name))
}

/// Borrow an already enabled config, edit an unlisted plugin, or skip a disabled home.
fn enable_plugin_in_config_yaml<'a>(
    config_text: &'a str,
    plugin_name: &str,
) -> Option<std::borrow::Cow<'a, str>> {
    match plugin_config_state(config_text, plugin_name) {
        PluginConfigState::Disabled => return None,
        PluginConfigState::Enabled => return Some(config_text.into()),
        PluginConfigState::Unlisted => {}
    }
    let mut lines: Vec<String> = config_text.lines().map(str::to_owned).collect();

    // Locate top-level `plugins:` block.
    let plugins_idx = lines.iter().position(|l| {
        line_indent(l) == 0 && {
            let clean = strip_yaml_comment(l.trim());
            clean == "plugins:" || clean.starts_with("plugins: ")
        }
    });

    if let Some(p_idx) = plugins_idx {
        let plugins_clean = strip_yaml_comment(lines[p_idx].trim()).to_string();
        if plugins_clean == "plugins: {}" || plugins_clean == "plugins: null" {
            lines[p_idx] = "plugins:".to_string();
            lines.insert(p_idx + 1, "  enabled:".to_string());
            lines.insert(p_idx + 2, format!("    - {plugin_name}"));
        } else {
            // Find end of top-level `plugins:` section.
            let section_end = ((p_idx + 1)..lines.len())
                .find(|&i| {
                    let t = lines[i].trim();
                    !t.is_empty() && !t.starts_with('#') && line_indent(&lines[i]) == 0
                })
                .unwrap_or(lines.len());

            // Look for direct-child `enabled:` inside `plugins:`.
            let child_indent = ((p_idx + 1)..section_end)
                .find_map(|i| {
                    let t = lines[i].trim();
                    if t.is_empty() || t.starts_with('#') {
                        None
                    } else {
                        Some(line_indent(&lines[i]).max(2))
                    }
                })
                .unwrap_or(2);
            let enabled_idx = ((p_idx + 1)..section_end).find(|&i| {
                let t = lines[i].trim();
                !t.is_empty()
                    && !t.starts_with('#')
                    && line_indent(&lines[i]) == child_indent
                    && t.starts_with("enabled:")
            });

            if let Some(e_idx) = enabled_idx {
                let e_indent = line_indent(&lines[e_idx]);
                let rest = strip_yaml_comment(
                    lines[e_idx]
                        .trim()
                        .strip_prefix("enabled:")
                        .unwrap_or(""),
                )
                .to_string();
                if rest == "[]" {
                    let prefix = " ".repeat(e_indent);
                    lines[e_idx] = format!("{prefix}enabled:");
                    lines.insert(e_idx + 1, format!("{prefix}  - {plugin_name}"));
                } else if rest.starts_with('[') && rest.ends_with(']') {
                    let prefix = " ".repeat(e_indent);
                    let inner = rest[1..rest.len() - 1].trim();
                    lines[e_idx] = if inner.is_empty() {
                        format!("{prefix}enabled: [{plugin_name}]")
                    } else {
                        format!("{prefix}enabled: [{inner}, {plugin_name}]")
                    };
                } else {
                    // Block list under `enabled:`: find last item and match its indent.
                    let mut insert_at = e_idx + 1;
                    let mut item_indent = e_indent + 2;
                    for i in (e_idx + 1)..section_end {
                        let t = lines[i].trim();
                        if t.is_empty() || t.starts_with('#') {
                            continue;
                        }
                        let ind = line_indent(&lines[i]);
                        if (ind > e_indent || (ind == e_indent && t.starts_with("- ")))
                            && t.starts_with("- ")
                        {
                            item_indent = ind;
                            insert_at = i + 1;
                        } else if ind <= e_indent {
                            break;
                        }
                    }
                    let prefix = " ".repeat(item_indent);
                    lines.insert(insert_at, format!("{prefix}- {plugin_name}"));
                }
            } else {
                // `plugins:` exists without `enabled:`; match child indent or default to 2 spaces.
                let child_indent = ((p_idx + 1)..section_end)
                    .find_map(|i| {
                        let t = lines[i].trim();
                        if t.is_empty() || t.starts_with('#') {
                            None
                        } else {
                            Some(line_indent(&lines[i]).max(2))
                        }
                    })
                    .unwrap_or(2);
                let prefix = " ".repeat(child_indent);
                lines.insert(p_idx + 1, format!("{prefix}enabled:"));
                lines.insert(p_idx + 2, format!("{prefix}  - {plugin_name}"));
            }
        }
    } else {
        if !lines.is_empty() && !lines.last().is_some_and(|l| l.trim().is_empty()) {
            lines.push(String::new());
        }
        lines.push("plugins:".to_string());
        lines.push("  enabled:".to_string());
        lines.push(format!("    - {plugin_name}"));
    }

    Some(join_config_lines(config_text, &lines).into())
}

fn join_config_lines(config_text: &str, lines: &[String]) -> String {
    let eol = if config_text.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut out = lines.join(eol);
    if config_text.ends_with('\n') || config_text.is_empty() {
        out.push_str(eol);
    }
    out
}

/// Edit only the direct delegation backend. Hermes persists an opt-out as the
/// literal "default", so even that value must survive subsequent syncs.
fn enable_delegation_in_config_yaml(config: &str) -> Option<String> {
    fn unset(value: &str) -> bool {
        matches!(value, "" | "~" | "null" | "Null" | "NULL" | "''" | "\"\"")
    }

    fn comment_suffix(rest: &str) -> String {
        rest.find('#')
            .map_or(String::new(), |i| format!(" {}", &rest[i..]))
    }

    let mut lines: Vec<String> = config.lines().map(str::to_owned).collect();
    let section = lines.iter().position(|line| {
        line_indent(line) == 0
            && line
                .split_once(':')
                .is_some_and(|(key, _)| unquote_yaml_scalar(key) == "delegation")
    });
    if let Some(start) = section {
        let (key, rest) = lines[start].split_once(':')?;
        let value = strip_yaml_comment(rest);
        if !value.is_empty() {
            let header = format!("{key}:{}", comment_suffix(rest));
            if !unset(value) {
                // Expand simple flow maps. Leave aliases and complex YAML intact.
                let inner = value.strip_prefix('{')?.strip_suffix('}')?.trim();
                if !inner.is_empty() {
                    if inner.contains(['{', '}', '[', ']', '\'', '"']) || inner.contains("<<:") {
                        return None;
                    }
                    let mut entries = Vec::new();
                    for entry in inner.trim_end_matches(',').split(',') {
                        let (name, _) = entry.split_once(':')?;
                        if !name
                            .trim()
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '_')
                        {
                            return None;
                        }
                        entries.push(format!("  {}", entry.trim()));
                    }
                    lines.splice(start + 1..start + 1, entries);
                }
            }
            lines[start] = header;
        }

        let mut children = lines
            .iter()
            .enumerate()
            .skip(start + 1)
            .filter(|(_, line)| !strip_yaml_comment(line).is_empty())
            .take_while(|(_, line)| line_indent(line) > 0)
            .peekable();
        let indent = children.peek().map_or(2, |(_, line)| line_indent(line));
        let backend = children.find(|(_, line)| {
            line_indent(line) == indent
                && line
                    .split_once(':')
                    .is_some_and(|(key, _)| unquote_yaml_scalar(key) == "backend")
        });
        if let Some((i, line)) = backend {
            let (key, rest) = line.split_once(':')?;
            let value = strip_yaml_comment(rest);
            if !unset(value)
                || (value.is_empty()
                    && children
                        .next()
                        .is_some_and(|(_, next)| line_indent(next) > indent))
            {
                return None;
            }
            lines[i] = format!("{key}: iris_models{}", comment_suffix(rest));
        } else {
            lines.insert(
                start + 1,
                format!("{}backend: iris_models", " ".repeat(indent)),
            );
        }
    } else {
        if lines.last().is_some_and(|line| !line.trim().is_empty()) {
            lines.push(String::new());
        }
        lines.push("delegation:".into());
        lines.push("  backend: iris_models".into());
    }
    Some(join_config_lines(config, &lines))
}

/// Remove `plugin_name` from `plugins.disabled` in a Hermes `config.yaml` while preserving
/// every other key, list item, comment, and line ending untouched.
fn remove_plugin_from_disabled_in_config_yaml(config_text: &str, plugin_name: &str) -> String {
    let mut lines: Vec<String> = config_text.lines().map(str::to_owned).collect();
    let Some(p_idx) = lines.iter().position(|l| {
        line_indent(l) == 0 && {
            let clean = strip_yaml_comment(l.trim());
            clean == "plugins:" || clean.starts_with("plugins: ")
        }
    }) else {
        return config_text.to_string();
    };
    let section_end = ((p_idx + 1)..lines.len())
        .find(|&i| {
            let t = lines[i].trim();
            !t.is_empty() && !t.starts_with('#') && line_indent(&lines[i]) == 0
        })
        .unwrap_or(lines.len());
    let child_indent = ((p_idx + 1)..section_end)
        .find_map(|i| {
            let t = lines[i].trim();
            if t.is_empty() || t.starts_with('#') {
                None
            } else {
                Some(line_indent(&lines[i]).max(2))
            }
        })
        .unwrap_or(2);
    let Some(d_idx) = ((p_idx + 1)..section_end).find(|&i| {
        let t = lines[i].trim();
        !t.is_empty()
            && !t.starts_with('#')
            && line_indent(&lines[i]) == child_indent
            && t.starts_with("disabled:")
    }) else {
        return config_text.to_string();
    };

    let d_indent = line_indent(&lines[d_idx]);
    let rest = strip_yaml_comment(
        lines[d_idx]
            .trim()
            .strip_prefix("disabled:")
            .unwrap_or(""),
    )
    .to_string();
    if rest.starts_with('[') && rest.ends_with(']') {
        let prefix = " ".repeat(d_indent);
        let inner = &rest[1..rest.len() - 1];
        let kept: Vec<&str> = inner
            .split(',')
            .map(str::trim)
            .filter(|item| !item.is_empty() && unquote_yaml_scalar(item) != plugin_name)
            .collect();
        lines[d_idx] = format!("{prefix}disabled: [{}]", kept.join(", "));
        return join_config_lines(config_text, &lines);
    }

    let mut to_remove: Vec<usize> = Vec::new();
    let mut remaining_items = 0usize;
    for i in (d_idx + 1)..section_end {
        let t = lines[i].trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        let ind = line_indent(&lines[i]);
        if (ind > d_indent || (ind == d_indent && t.starts_with("- "))) && t.starts_with("- ") {
            let item = unquote_yaml_scalar(strip_yaml_comment(&t[2..]));
            if item == plugin_name {
                to_remove.push(i);
            } else {
                remaining_items += 1;
            }
        } else if ind <= d_indent {
            break;
        }
    }
    if to_remove.is_empty() {
        return config_text.to_string();
    }
    for idx in to_remove.into_iter().rev() {
        lines.remove(idx);
    }
    if remaining_items == 0 {
        let prefix = " ".repeat(d_indent);
        lines[d_idx] = format!("{prefix}disabled: []");
    }
    join_config_lines(config_text, &lines)
}

/// Enable `plugin_name` in `config.yaml` for an explicit user-triggered install, removing an
/// earlier root-level `plugins.disabled` entry if present. Never alters `delegation.backend` or
/// any other unrelated settings.
fn enable_plugin_in_config_yaml_for_install(config_text: &str, plugin_name: &str) -> String {
    let cleaned = match plugin_config_state(config_text, plugin_name) {
        PluginConfigState::Enabled => return config_text.to_string(),
        PluginConfigState::Disabled => {
            remove_plugin_from_disabled_in_config_yaml(config_text, plugin_name)
        }
        PluginConfigState::Unlisted => config_text.to_string(),
    };
    enable_plugin_in_config_yaml(&cleaned, plugin_name)
        .map(std::borrow::Cow::into_owned)
        .unwrap_or(cleaned)
}

/// True when `name` is an allowed top-level non-hidden runtime file of `iris-gateway-bridge`
/// (`plugin.yaml`, `README.md`, or `[A-Za-z0-9_]+\.py`), matching `build_plugin_archive.py`.
pub(crate) fn is_bridge_runtime_file_name(name: &str) -> bool {
    if name.starts_with('.') {
        return false;
    }
    if name == "plugin.yaml" || name == "README.md" {
        return true;
    }
    name.strip_suffix(".py").is_some_and(|stem| {
        !stem.is_empty()
            && stem
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

/// Names of the files a plugin sync copies: top-level, non-hidden regular non-symlink runtime
/// files (`plugin.yaml`, `README.md`, and `[A-Za-z0-9_]+\.py`).
fn plugin_sync_file_names(src_dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(src_dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|ft| ft.is_file()))
        .filter_map(|entry| entry.file_name().to_str().map(str::to_string))
        .filter(|name| is_bridge_runtime_file_name(name))
        .collect();
    names.sort();
    names
}

/// Every name in `dir`, or an error if any part of the listing could not be read.
fn list_names(dir: &Path) -> std::io::Result<Vec<String>> {
    fs::read_dir(dir)?
        .map(|entry| Ok(entry?.file_name().to_string_lossy().into_owned()))
        .collect()
}

/// Python files in the installed copy that the checkout no longer has. The plugin's code
/// fingerprint covers them, so one left behind marks the host as behind. Nothing is reported,
/// and so nothing removed, when the checkout was not read completely or lacks the plugin's own
/// files, or when the installed folder is a link: its files belong to someone else.
fn leftover_plugin_files(src_dir: &Path, dst_dir: &Path) -> Vec<PathBuf> {
    let is_real_dir = fs::symlink_metadata(dst_dir).is_ok_and(|meta| meta.file_type().is_dir());
    if !is_real_dir || is_same_file(src_dir, dst_dir) {
        return Vec::new();
    }
    let (Ok(current), Ok(installed)) = (list_names(src_dir), list_names(dst_dir)) else {
        return Vec::new();
    };
    if !["__init__.py", "plugin.yaml"].iter().all(|own| current.iter().any(|name| name == own)) {
        return Vec::new();
    }
    installed
        .into_iter()
        .filter(|name| name.ends_with(".py") && !name.starts_with('.'))
        // Windows and macOS keep the old spelling when a file is overwritten.
        .filter(|name| !current.iter().any(|now| now.eq_ignore_ascii_case(name)))
        .map(|name| dst_dir.join(name))
        .filter(|path| fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_file()))
        .collect()
}

fn plugin_files_match(src_dir: &Path, dst_dir: &Path, file_names: &[String]) -> bool {
    if !dst_dir.is_dir() {
        return false;
    }
    for name in file_names {
        let Ok(src_bytes) = fs::read(src_dir.join(name)) else {
            continue;
        };
        match fs::read(dst_dir.join(name)) {
            Ok(dst_bytes) if dst_bytes == src_bytes => {}
            _ => return false,
        }
    }
    true
}

/// Compare the installed plugin with `src_dir`, byte for byte, over exactly the files a
/// sync would copy, across the root Hermes home and every non-disabled named profile under
/// `<hermes_home>/profiles/`.
fn inspect_installed_plugin_from_src(
    src_dir: &Path,
    hermes_home: Option<&Path>,
    hermes_home_explicit: bool,
) -> PluginInstall {
    let Some(hermes_home) = hermes_home.filter(|_| src_dir.is_dir()) else {
        return PluginInstall::Absent { installable: false };
    };
    let dst_dir = installed_plugin_dir(hermes_home);
    if !dst_dir.is_dir() {
        return PluginInstall::Absent {
            installable: hermes_home_explicit,
        };
    }

    let file_names = plugin_sync_file_names(src_dir);
    if !plugin_files_match(src_dir, &dst_dir, &file_names) {
        return PluginInstall::Differs;
    }

    for profile_home in named_profile_homes(hermes_home) {
        let state = plugin_config_state_for_home(&profile_home, BRIDGE_PLUGIN_NAME);
        if state == Some(PluginConfigState::Disabled) {
            continue;
        }
        if !plugin_files_match(src_dir, &installed_plugin_dir(&profile_home), &file_names) {
            return PluginInstall::Differs;
        }
        if state == Some(PluginConfigState::Unlisted) {
            return PluginInstall::Differs;
        }
    }
    PluginInstall::Matches
}

/// Compare the installed plugin with the checkout, byte for byte, over exactly the files a
/// sync would copy, across the root Hermes home and every non-disabled named profile under
/// `<hermes_home>/profiles/`. This is the source of truth for plugin staleness: it survives
/// Iris relaunches and does not depend on which commit the running binary was built from.
#[cfg(test)]
fn inspect_installed_plugin(
    repo_dir: &Path,
    hermes_home: Option<&Path>,
    hermes_home_explicit: bool,
) -> PluginInstall {
    inspect_installed_plugin_from_src(&plugin_source_dir(repo_dir), hermes_home, hermes_home_explicit)
}

/// Summary of an explicit local `iris-gateway-bridge` installation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalBridgeInstallSummary {
    pub files_copied: usize,
    pub profiles_updated: usize,
    pub plugin_version: Option<String>,
}

/// Resolve the local Hermes home directory for an explicit bridge plugin install, returning a
/// clear actionable error when the folder cannot be found.
pub(crate) fn resolve_local_hermes_home_for_install(
    configured: Option<&str>,
) -> Result<PathBuf, String> {
    if let Some(explicit) = configured_hermes_home(configured) {
        if explicit.is_dir() {
            return Ok(explicit);
        }
        return Err(format!(
            "Configured Hermes home folder was not found: {}. Check Hermes home under Settings → Gateways → Edit → Advanced.",
            explicit.display()
        ));
    }
    let home = directories::BaseDirs::new()
        .map(|d| d.home_dir().join(".hermes"))
        .ok_or_else(|| {
            "Could not determine your home folder to locate ~/.hermes. Set Hermes home under Settings → Gateways → Edit → Advanced."
                .to_string()
        })?;
    if home.is_dir() {
        Ok(home)
    } else {
        Err(
            "Could not find your Hermes home folder (~/.hermes). Make sure Hermes is initialized on this computer, or set Hermes home under Settings → Gateways → Edit → Advanced."
                .to_string(),
        )
    }
}

/// Install `iris-gateway-bridge` from `src_dir` into `hermes_home` (and any non-disabled named
/// profiles) and enable it in `config.yaml`.
///
/// Guarantees:
/// - Never copies `tests/`, `__pycache__/`, hidden files, or symlinks.
/// - Never overwrites unrelated files in `hermes_home` or other plugins.
/// - Never touches `config.yaml` beyond enabling `iris-gateway-bridge` (never alters
///   `delegation.backend` or unrelated settings).
pub fn install_plugin_to_hermes_home(
    src_dir: &Path,
    hermes_home: &Path,
) -> Result<LocalBridgeInstallSummary, String> {
    if !crate::bridge_plugin::is_valid_plugin_source_dir(src_dir) {
        return Err(format!(
            "Bundled iris-gateway-bridge plugin files are incomplete or missing at {}.",
            src_dir.display()
        ));
    }
    if !hermes_home.is_dir() {
        return Err(format!(
            "Hermes home folder does not exist: {}.",
            hermes_home.display()
        ));
    }

    let plugin_version = fs::read_to_string(src_dir.join("plugin.yaml"))
        .ok()
        .and_then(|text| crate::bridge_plugin::parse_plugin_yaml_version(&text));
    let mut files_copied = sync_plugin_dir(src_dir, &installed_plugin_dir(hermes_home))?;
    let mut profiles_updated = 1usize;

    // Enable in root config.yaml (creating minimal plugins.enabled only if config.yaml is absent).
    let root_config_path = hermes_home.join("config.yaml");
    match fs::read_to_string(&root_config_path) {
        Ok(current) => {
            let updated = enable_plugin_in_config_yaml_for_install(&current, BRIDGE_PLUGIN_NAME);
            if updated != current {
                fs::write(&root_config_path, updated)
                    .map_err(|e| format!("Failed updating {}: {e}", root_config_path.display()))?;
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let minimal = format!("plugins:\n  enabled:\n    - {BRIDGE_PLUGIN_NAME}\n");
            fs::write(&root_config_path, minimal)
                .map_err(|e| format!("Failed creating {}: {e}", root_config_path.display()))?;
        }
        Err(e) => {
            return Err(format!("Failed reading {}: {e}", root_config_path.display()));
        }
    }

    // Install into non-disabled named profiles as well, touching config.yaml only to enable the
    // plugin (never altering delegation.backend or creating missing profile config files).
    for profile_home in named_profile_homes(hermes_home) {
        let config_path = profile_home.join("config.yaml");
        let current = match fs::read_to_string(&config_path) {
            Ok(text) => Some(text),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(format!("Failed reading {}: {e}", config_path.display())),
        };
        if current
            .as_deref()
            .is_some_and(|text| plugin_config_state(text, BRIDGE_PLUGIN_NAME) == PluginConfigState::Disabled)
        {
            continue;
        }
        files_copied += sync_plugin_dir(src_dir, &installed_plugin_dir(&profile_home))?;
        profiles_updated += 1;
        if let Some(current) = current {
            if let Some(enabled) = enable_plugin_in_config_yaml(&current, BRIDGE_PLUGIN_NAME) {
                if enabled.as_ref() != current {
                    fs::write(&config_path, enabled.as_ref())
                        .map_err(|e| format!("Failed updating {}: {e}", config_path.display()))?;
                }
            }
        }
    }

    Ok(LocalBridgeInstallSummary {
        files_copied,
        profiles_updated,
        plugin_version,
    })
}

/// Sync non-test top-level files of `plugins/iris-gateway-bridge/` to the Hermes plugins directory
/// and remove Python files the plugin no longer has.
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
    for name in plugin_sync_file_names(src_dir) {
        let path = src_dir.join(&name);
        let target = dst_dir.join(&name);
        fs::copy(&path, &target).map_err(|e| {
            format!(
                "Failed copying plugin file {} to {}: {e}",
                path.display(),
                target.display()
            )
        })?;
        copied += 1;
    }
    // The new files are in place and work without this, so a file that cannot be removed must
    // not stop the update.
    for old in leftover_plugin_files(src_dir, dst_dir) {
        let _ = fs::remove_file(old);
    }
    Ok(copied)
}

/// Keep the root files current even when disabled, as inspect_installed_plugin
/// always checks them. Only edit existing configs that allow the bridge.
pub fn sync_plugin_to_hermes_home(src_dir: &Path, hermes_home: &Path) -> Result<usize, String> {
    let profiles = named_profile_homes(hermes_home);
    let mut copied = 0;
    for home in std::iter::once(hermes_home).chain(profiles.iter().map(PathBuf::as_path)) {
        let path = home.join("config.yaml");
        let current = match fs::read_to_string(&path) {
            Ok(text) => Some(text),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(format!("Failed reading {}: {e}", path.display())),
        };
        let enabled = current
            .as_deref()
            .and_then(|text| enable_plugin_in_config_yaml(text, BRIDGE_PLUGIN_NAME));
        if home != hermes_home && current.is_some() && enabled.is_none() {
            continue;
        }
        copied += sync_plugin_dir(src_dir, &installed_plugin_dir(home))?;
        let (Some(current), Some(enabled)) = (current.as_deref(), enabled) else {
            continue;
        };
        let routed = enable_delegation_in_config_yaml(&enabled);
        let updated = routed.as_deref().unwrap_or(&enabled);
        if updated != current {
            fs::write(&path, updated)
                .map_err(|e| format!("Failed updating {}: {e}", path.display()))?;
        }
    }
    Ok(copied)
}

/// Whether two paths name the same existing file. Both are canonicalized, and the
/// comparison ignores case on Windows. Returns `false` when either cannot be resolved.
fn is_same_file(a: &Path, b: &Path) -> bool {
    let (Ok(a), Ok(b)) = (fs::canonicalize(a), fs::canonicalize(b)) else {
        return false;
    };
    if cfg!(windows) {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}

/// Prefix (`iris.old-`) and suffix (`.exe` or empty) of moved-aside copies of `release_bin`.
fn aside_name_parts(release_bin: &Path) -> (String, String) {
    let stem = release_bin
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("iris");
    let suffix = release_bin
        .extension()
        .and_then(|s| s.to_str())
        .map(|ext| format!(".{ext}"))
        .unwrap_or_default();
    (format!("{stem}.old-"), suffix)
}

/// Sibling path a running release binary is moved to, e.g. `iris.old-<tag>.exe`.
fn aside_binary_path(release_bin: &Path, tag: &str) -> PathBuf {
    let (prefix, suffix) = aside_name_parts(release_bin);
    release_bin.with_file_name(format!("{prefix}{tag}{suffix}"))
}

fn is_aside_binary_name(file_name: &str, release_bin: &Path) -> bool {
    let (prefix, suffix) = aside_name_parts(release_bin);
    file_name
        .strip_prefix(prefix.as_str())
        .and_then(|rest| rest.strip_suffix(suffix.as_str()))
        .is_some_and(|tag| !tag.is_empty())
}

/// Best-effort removal of moved-aside binaries left next to `release_bin` by earlier
/// rebuilds. Errors are ignored: an old instance that is still running holds its file.
/// Returns the number of files removed.
fn cleanup_stale_aside_binaries(release_bin: &Path) -> usize {
    let Some(dir) = release_bin.parent() else {
        return 0;
    };
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let is_aside = path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|name| is_aside_binary_name(name, release_bin));
        if is_aside && path.is_file() && fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// A running release binary that was renamed out of the build's way. Unless `keep_aside`
/// is called, dropping it renames the file back, provided no new binary took its place.
struct AsideBinary {
    release_bin: PathBuf,
    aside: PathBuf,
    restore_on_drop: bool,
}

impl AsideBinary {
    fn keep_aside(mut self) {
        self.restore_on_drop = false;
    }
}

impl Drop for AsideBinary {
    fn drop(&mut self) {
        if self.restore_on_drop && !self.release_bin.exists() {
            let _ = fs::rename(&self.aside, &self.release_bin);
        }
    }
}

/// If `running_exe` is the release binary itself, rename it to a sibling so the build can
/// write a fresh one. The OS refuses to delete or overwrite a running executable on
/// Windows but allows renaming it within the same volume. Returns `None` when the running
/// executable is some other file and nothing needs to move.
fn move_running_binary_aside(
    release_bin: &Path,
    running_exe: Option<&Path>,
    tag: &str,
) -> Result<Option<AsideBinary>, String> {
    let Some(running_exe) = running_exe else {
        return Ok(None);
    };
    if !is_same_file(running_exe, release_bin) {
        return Ok(None);
    }
    let aside = aside_binary_path(release_bin, tag);
    fs::rename(release_bin, &aside).map_err(|e| {
        format!(
            "Cannot rebuild while Iris is running from {}: moving the running executable aside to {} failed ({e}). \
             Close any other Iris window or program using that file and try again, \
             or quit Iris and run `pnpm run tauri build --no-bundle` from the checkout.",
            release_bin.display(),
            aside.display()
        )
    })?;
    Ok(Some(AsideBinary {
        release_bin: release_bin.to_path_buf(),
        aside,
        restore_on_drop: true,
    }))
}

/// Run `build` with the running release binary (if that is what `running_exe` is) moved
/// aside. On success with a new binary in place, the old one stays aside for later
/// cleanup. On any failure it is renamed back so the checkout stays launchable, and the
/// build's own error is returned.
fn build_with_running_binary_aside(
    release_bin: &Path,
    running_exe: Option<&Path>,
    tag: &str,
    build: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    cleanup_stale_aside_binaries(release_bin);
    let aside = move_running_binary_aside(release_bin, running_exe, tag)?;
    build()?;
    if !release_bin.is_file() {
        return Err(format!(
            "Build succeeded, but compiled binary was not found at {}",
            release_bin.display()
        ));
    }
    if let Some(aside) = aside {
        aside.keep_aside();
    }
    Ok(())
}

/// Full in-app rebuild: `pnpm run tauri build --no-bundle`, safe to run from the release
/// binary it replaces.
fn rebuild_release_binary(repo_dir: &Path) -> Result<(), String> {
    let release_bin = release_binary_path(repo_dir);
    let running_exe = std::env::current_exe().ok();
    let secs = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let tag = format!("{}-{secs}", std::process::id());
    build_with_running_binary_aside(&release_bin, running_exe.as_deref(), &tag, || {
        run_tauri_build(repo_dir)
    })
}

/// Arguments passed to `pnpm` for an in-app desktop rebuild.
/// Scoped to `--bin iris` so Cargo does not also build and overwrite `iris-web`,
/// which fails on Windows (`os error 5`) whenever a standalone `iris-web` process is running.
const TAURI_BUILD_ARGS: &[&str] = &[
    "run",
    "tauri",
    "build",
    "--no-bundle",
    "--",
    "--bin",
    "iris",
];

fn run_tauri_build(repo_dir: &Path) -> Result<(), String> {
    #[cfg(windows)]
    let output = {
        let mut cmd = Command::new("cmd");
        cmd.current_dir(repo_dir)
            .args(["/C", "pnpm"])
            .args(TAURI_BUILD_ARGS)
            .creation_flags(CREATE_NO_WINDOW);
        cmd.output()
            .map_err(|e| format!("Failed spawning pnpm build: {e}"))?
    };

    #[cfg(not(windows))]
    let output = Command::new("pnpm")
        .current_dir(repo_dir)
        .args(TAURI_BUILD_ARGS)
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

/// Last lines of a command's captured output, joined for a one-line banner message.
fn output_tail(text: &str, max_lines: usize) -> String {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    lines[lines.len().saturating_sub(max_lines)..].join(" | ")
}

fn restart_failure_message(status: &std::process::ExitStatus, output: &str) -> String {
    let tail = output_tail(output, 8);
    if tail.is_empty() {
        format!("Gateway restart failed (exit status {status})")
    } else {
        format!("Gateway restart failed: {tail}")
    }
}

/// Create the restart command's output file. The temp folder can be shared with other
/// accounts, so an entry that already exists at `path` (a link included) is an error, never
/// opened or truncated, and on Unix only the current user can read the new file.
fn create_restart_log(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// `PATH` with the folder of the installed `hermes` command at its end. An app opened from a
/// Linux menu or the macOS Dock does not get the `PATH` of the user's shell, where the Hermes
/// installer puts that command.
fn path_with_hermes(hermes_home: Option<&str>) -> Option<std::ffi::OsString> {
    let found = hermes_candidates(hermes_home)
        .into_iter()
        .find(|path| path.components().count() > 1 && path.is_file())?;
    path_with_folder(std::env::var_os("PATH"), found.parent()?)
}

fn path_with_folder(path: Option<std::ffi::OsString>, folder: &Path) -> Option<std::ffi::OsString> {
    let mut folders: Vec<PathBuf> = path.iter().flat_map(std::env::split_paths).collect();
    folders.push(folder.to_path_buf());
    std::env::join_paths(folders).ok()
}

/// Launch the gateway restart command and return at once. A helper thread waits for the
/// command for as long as it takes and records how it ended; nothing ever kills it, because
/// killing the shell wrapper would not stop the restart already under way and would only
/// make Iris report a failure for a restart that then succeeds.
fn spawn_gateway_restart_command(
    command_str: &str,
    path: Option<std::ffi::OsString>,
) -> Result<SharedCommandState, String> {
    // stdout/stderr go to a temp file, never to pipes: on Windows the restart command spawns
    // a long-lived gateway process that inherits the handles, and a pipe would never reach
    // EOF. The name is unique per launch because that inherited handle can keep an earlier
    // log file pending deletion, which would make re-creating the same path fail. It is
    // random so that no other account can occupy it in advance.
    let log_path =
        std::env::temp_dir().join(format!("iris-gw-restart-{}.log", uuid::Uuid::new_v4()));
    let log_file = create_restart_log(&log_path)
        .map_err(|e| format!("Failed creating restart log file: {e}"))?;
    let log_file_err = log_file
        .try_clone()
        .map_err(|e| format!("Failed cloning restart log handle: {e}"))?;

    #[cfg(windows)]
    let spawned = {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", command_str])
            .stdin(Stdio::null())
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(log_file_err))
            .creation_flags(CREATE_NO_WINDOW);
        cmd.envs(path.map(|path| ("PATH", path)));
        cmd.spawn()
    };

    #[cfg(not(windows))]
    let spawned = {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", command_str])
            .stdin(Stdio::null())
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(log_file_err));
        cmd.envs(path.map(|path| ("PATH", path)));
        cmd.spawn()
    };

    let mut child = spawned.map_err(|e| {
        let _ = fs::remove_file(&log_path);
        format!("Failed running gateway restart command: {e}")
    })?;

    let state: SharedCommandState = Arc::new(Mutex::new(CommandState::Running));
    let shared = Arc::clone(&state);
    std::thread::spawn(move || {
        let waited = child.wait();
        let output_text = fs::read(&log_path)
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            .unwrap_or_default();
        let _ = fs::remove_file(&log_path);
        let finished = match waited {
            Ok(status) if status.success() => CommandState::Succeeded,
            Ok(status) => match parse_live_session_refusal(&output_text) {
                Some(live_sessions) => CommandState::Refused { live_sessions },
                None => CommandState::Failed(restart_failure_message(&status, &output_text)),
            },
            Err(e) => {
                CommandState::Failed(format!("Failed waiting on gateway restart command: {e}"))
            }
        };
        if let Ok(mut st) = shared.lock() {
            *st = finished;
        }
    });
    Ok(state)
}

#[cfg(windows)]
fn wait_for_pid_exit(pid: u32, timeout_ms: u32) {
    // SYNCHRONIZE = 0x0010_0000
    const SYNCHRONIZE: u32 = 0x0010_0000;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> isize;
        fn WaitForSingleObject(handle: isize, milliseconds: u32) -> u32;
        fn CloseHandle(handle: isize) -> i32;
    }
    unsafe {
        let handle = OpenProcess(SYNCHRONIZE, 0, pid);
        if handle != 0 {
            let _ = WaitForSingleObject(handle, timeout_ms);
            let _ = CloseHandle(handle);
        }
    }
}

#[cfg(not(windows))]
fn wait_for_pid_exit(pid: u32, timeout_ms: u32) {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms as u64);
    while Instant::now() < deadline {
        let alive = Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !alive {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Parse `--wait-pid <PID>` from process args and wait until that parent process exits
/// before continuing startup (used during in-app Rebuild & Restart so the new binary
/// launches directly without any intermediate shell script).
pub fn wait_for_relaunch_parent_if_requested() {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--wait-pid" {
            if let Some(pid_str) = args.next() {
                if let Ok(pid) = pid_str.parse::<u32>() {
                    if pid > 0 && pid != std::process::id() {
                        wait_for_pid_exit(pid, 15_000);
                        std::thread::sleep(Duration::from_millis(200));
                    }
                }
            }
            break;
        }
    }
}

fn spawn_relaunch_binary(exe_path: &Path, wait_pid: u32) -> Result<(), String> {
    let wait_pid_str = wait_pid.to_string();
    let work_dir = exe_path.parent();

    #[cfg(windows)]
    {
        let try_spawn = |flags: u32| {
            let mut cmd = Command::new(exe_path);
            cmd.args(["--wait-pid", &wait_pid_str])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(flags);
            if let Some(dir) = work_dir {
                cmd.current_dir(dir);
            }
            cmd.spawn()
        };
        // Launch the updated GUI binary directly (no PowerShell/shell wrapper, no hidden window).
        // Try breaking away from any parent job object first, falling back to a new process group.
        try_spawn(CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB)
            .or_else(|_| try_spawn(CREATE_NEW_PROCESS_GROUP))
            .map(|_| ())
            .map_err(|e| format!("Failed spawning updated Iris binary: {e}"))
    }

    #[cfg(not(windows))]
    {
        let mut cmd = Command::new(exe_path);
        cmd.args(["--wait-pid", &wait_pid_str])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(dir) = work_dir {
            cmd.current_dir(dir);
        }
        cmd.spawn()
            .map(|_| ())
            .map_err(|e| format!("Failed spawning updated Iris binary: {e}"))
    }
}

#[cfg(feature = "web")]
fn last_output_lines(stdout: &str, stderr: &str, max_lines: usize) -> String {
    let lines: Vec<&str> = stdout
        .lines()
        .chain(stderr.lines())
        .filter(|l| !l.trim().is_empty())
        .collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..].join("\n")
}

#[cfg(feature = "web")]
fn rebuild_web_server(repo_dir: &Path, set_stage: impl Fn(&str)) -> Result<(), String> {
    set_stage("Installing frontend dependencies…");
    let mut install_cmd = Command::new("pnpm");
    install_cmd
        .args(["install", "--frozen-lockfile"])
        .current_dir(repo_dir);
    let _ = install_cmd.output();

    set_stage("Building frontend…");
    let fe = Command::new("pnpm")
        .args(["run", "build"])
        .current_dir(repo_dir)
        .output()
        .or_else(|_| {
            Command::new("npm")
                .args(["run", "build"])
                .current_dir(repo_dir)
                .output()
        })
        .map_err(|e| format!("Failed running frontend build: {e}"))?;
    if !fe.status.success() {
        let stderr = String::from_utf8_lossy(&fe.stderr);
        let stdout = String::from_utf8_lossy(&fe.stdout);
        return Err(format!(
            "Frontend build failed: {}",
            last_output_lines(&stdout, &stderr, 8)
        ));
    }

    set_stage("Building iris-web…");
    let cargo_bin = std::env::var("HOME")
        .map(|h| PathBuf::from(h).join(".cargo/bin/cargo"))
        .ok()
        .filter(|p| p.is_file())
        .unwrap_or_else(|| PathBuf::from("cargo"));
    let be = Command::new(cargo_bin)
        .args([
            "build",
            "--release",
            "--manifest-path",
            "src-tauri/Cargo.toml",
            "--no-default-features",
            "--features",
            "web",
            "--bin",
            "iris-web",
        ])
        .current_dir(repo_dir)
        .output()
        .map_err(|e| format!("Failed running cargo build for iris-web: {e}"))?;
    if !be.status.success() {
        let stderr = String::from_utf8_lossy(&be.stderr);
        let stdout = String::from_utf8_lossy(&be.stdout);
        return Err(format!(
            "iris-web build failed: {}",
            last_output_lines(&stdout, &stderr, 8)
        ));
    }
    Ok(())
}

#[cfg(feature = "desktop")]
fn spawn_delayed_relaunch_and_exit(app: AppHandle, exe_path: PathBuf) -> Result<(), String> {
    let current_pid = std::process::id();
    spawn_relaunch_binary(&exe_path, current_pid)?;

    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        app.exit(0);
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use tempfile::tempdir;

    const MATCHES: PluginInstall = PluginInstall::Matches;
    const HEALTHY: Option<GatewayProbe> = Some(GatewayProbe::Healthy);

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
        let flags = evaluate_staleness(&stamps, &repo, Some(0), false, MATCHES, HEALTHY, false);
        assert!(!flags.app_stale);
        assert!(!flags.ui_only_stale);
        assert!(!flags.rust_stale);
        assert!(!flags.plugin_stale);
        assert!(!flags.gateway_needs_restart);
    }

    #[test]
    fn older_checkout_at_zero_commits_behind_is_not_app_stale() {
        let stamps = sample_stamps();
        // Checkout sits on an older commit whose UI, Rust, and plugin SHAs differ from the
        // running build, while `git rev-list --count build..HEAD` reports 0.
        let repo = RepoShas {
            head_sha: Some("0000aaaa1111".to_string()),
            ui_source_sha: Some("000011111111".to_string()),
            rust_source_sha: Some("000022222222".to_string()),
            plugin_source_sha: Some("000033333333".to_string()),
        };
        let flags = evaluate_staleness(&stamps, &repo, Some(0), false, MATCHES, HEALTHY, false);
        assert!(!flags.app_stale);
        assert!(!flags.ui_only_stale);
        assert!(!flags.rust_stale);
        assert!(!flags.plugin_stale);

        // An absent installable plugin is not treated as newer either when HEAD is older.
        let installable = PluginInstall::Absent { installable: true };
        let flags = evaluate_staleness(&stamps, &repo, Some(0), false, installable, HEALTHY, false);
        assert!(!flags.plugin_stale);

        // A newer binary on disk or differing installed plugin bytes still surface.
        let flags = evaluate_staleness(
            &stamps,
            &repo,
            Some(0),
            true,
            PluginInstall::Differs,
            HEALTHY,
            false,
        );
        assert!(flags.app_stale);
        assert!(!flags.ui_only_stale);
        assert!(flags.plugin_stale);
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
        let flags = evaluate_staleness(&stamps, &repo, Some(1), false, MATCHES, HEALTHY, false);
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
        let flags = evaluate_staleness(&stamps, &repo, Some(2), false, MATCHES, HEALTHY, false);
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
        let flags = evaluate_staleness(&stamps, &repo, Some(0), true, MATCHES, HEALTHY, false);
        assert!(flags.app_stale);
        assert!(!flags.ui_only_stale);
    }

    /// A checkout whose plugin has a newer commit than the one stamped into the binary.
    fn repo_with_newer_plugin_commit() -> RepoShas {
        RepoShas {
            head_sha: Some("eeee5555ffff".to_string()),
            ui_source_sha: Some("111111111111".to_string()),
            rust_source_sha: Some("222222222222".to_string()),
            plugin_source_sha: Some("eeee5555ffff".to_string()),
        }
    }

    #[test]
    fn installed_plugin_bytes_decide_plugin_staleness_over_the_build_stamp() {
        let stamps = sample_stamps();
        let repo = repo_with_newer_plugin_commit();

        // Installed copy is byte-identical: the stamp/commit mismatch alone must not ask for
        // a restart, because no restart could ever clear it.
        let matching = evaluate_staleness(&stamps, &repo, Some(1), false, MATCHES, HEALTHY, false);
        assert!(!matching.plugin_stale);
        assert!(!matching.gateway_needs_restart);

        // Installed copy differs: stale even when the stamp agrees with the checkout.
        let same_commit = RepoShas {
            plugin_source_sha: Some("333333333333".to_string()),
            ..repo.clone()
        };
        let differing = evaluate_staleness(
            &stamps,
            &same_commit,
            Some(0),
            false,
            PluginInstall::Differs,
            HEALTHY,
            false,
        );
        assert!(differing.plugin_stale);
        assert!(differing.gateway_needs_restart);
    }

    #[test]
    fn missing_plugin_install_is_stale_only_when_a_sync_would_install_it() {
        let stamps = sample_stamps();
        let repo = repo_with_newer_plugin_commit();

        let installable = PluginInstall::Absent { installable: true };
        let flags = evaluate_staleness(&stamps, &repo, Some(1), false, installable, HEALTHY, false);
        assert!(flags.plugin_stale);
        assert!(flags.gateway_needs_restart);

        let not_installable = PluginInstall::Absent { installable: false };
        let flags = evaluate_staleness(&stamps, &repo, Some(1), false, not_installable, HEALTHY, false);
        assert!(!flags.plugin_stale);
        assert!(!flags.gateway_needs_restart);
    }

    #[test]
    fn gateway_health_asks_for_restart_only_when_down_or_unhealthy() {
        let stamps = sample_stamps();
        let repo = RepoShas::default();
        let needs = |probe: Option<GatewayProbe>, in_flight: bool| {
            evaluate_staleness(&stamps, &repo, None, false, MATCHES, probe, in_flight)
                .gateway_needs_restart
        };

        assert!(needs(Some(GatewayProbe::Offline), false));
        assert!(needs(Some(GatewayProbe::Unhealthy), false));
        assert!(!needs(Some(GatewayProbe::Healthy), false));
        assert!(!needs(Some(GatewayProbe::Transitional), false));
        assert!(!needs(None, false));

        // Being down during a restart started from Iris is expected, not a reason to restart.
        assert!(!needs(Some(GatewayProbe::Offline), true));
        assert!(!needs(Some(GatewayProbe::Unhealthy), true));
        let stale_plugin_in_flight = evaluate_staleness(
            &stamps,
            &repo,
            None,
            false,
            PluginInstall::Differs,
            Some(GatewayProbe::Offline),
            true,
        );
        assert!(stale_plugin_in_flight.plugin_stale);
        assert!(!stale_plugin_in_flight.gateway_needs_restart);
    }

    fn health(online: bool, status: &str, gateway_state: Option<&str>) -> HostHealthStatus {
        HostHealthStatus {
            host_id: "host-local".to_string(),
            name: "Local Gateway".to_string(),
            base_url: "http://127.0.0.1:8642".to_string(),
            online,
            status: status.to_string(),
            version: None,
            gateway_state: gateway_state.map(str::to_string),
            active_runs: 0,
            latency_ms: 1,
            has_secret: true,
            error: None,
            issues: Vec::new(),
            bridge_plugin: None,
        }
    }

    #[test]
    fn classifies_health_probes_for_restart_purposes() {
        let classify = |online, status, state| classify_gateway_health(&health(online, status, state));

        assert_eq!(classify(true, "ok", None), GatewayProbe::Healthy);
        assert_eq!(classify(true, "OK", Some("running")), GatewayProbe::Healthy);
        assert_eq!(classify(true, "healthy", None), GatewayProbe::Healthy);
        // A status word Iris does not know is not a reason to restart.
        assert_eq!(classify(true, "ready", Some("serving")), GatewayProbe::Healthy);

        assert_eq!(classify(false, "offline", None), GatewayProbe::Offline);
        assert_eq!(classify(false, "error", None), GatewayProbe::Offline);

        // Degraded means the API serves and something beside it is wrong: not a restart prompt,
        // whichever field says it.
        assert_eq!(classify(true, "degraded", None), GatewayProbe::Healthy);
        assert_eq!(classify(true, "degraded", Some("degraded")), GatewayProbe::Healthy);
        assert_eq!(classify(true, "ok", Some("degraded")), GatewayProbe::Healthy);
        assert_eq!(classify(true, "degraded", Some("error")), GatewayProbe::Unhealthy);
        assert_eq!(
            classify(true, "degraded", Some("running")),
            GatewayProbe::Healthy
        );
        assert_eq!(classify(true, "ok", Some("error")), GatewayProbe::Unhealthy);
        assert_eq!(classify(true, "ok", Some("platform_failed")), GatewayProbe::Unhealthy);

        assert_eq!(classify(true, "ok", Some("starting")), GatewayProbe::Transitional);
        assert_eq!(classify(true, "ok", Some("restarting")), GatewayProbe::Transitional);
        assert_eq!(classify(true, "ok", Some("draining")), GatewayProbe::Transitional);
    }

    #[test]
    fn auth_error_is_not_unhealthy() {
        // HTTP 401 from /health/detailed: the API server is up, only the key is wrong.
        let mut rejected = health(true, "auth_error", None);
        rejected.error = Some("HTTP 401: Invalid gateway API key".to_string());
        let probe = classify_gateway_health(&rejected);
        assert_eq!(probe, GatewayProbe::Healthy);

        let flags = evaluate_staleness(
            &sample_stamps(),
            &RepoShas::default(),
            None,
            false,
            MATCHES,
            Some(probe),
            false,
        );
        assert!(!flags.gateway_needs_restart);
    }

    const BUDGET: Duration = Duration::from_secs(300);
    const SETTLE: Duration = Duration::from_secs(10);

    fn secs(s: u64) -> Duration {
        Duration::from_secs(s)
    }

    fn continues(stage: RestartStage) -> RestartStep {
        RestartStep::Continue(stage)
    }

    #[test]
    fn stage_follows_what_the_health_probe_shows() {
        let mut wait = RestartWait::new(BUDGET, SETTLE);
        let running = CommandState::Running;

        // The old process still answers while it shuts down.
        assert_eq!(
            wait.observe(secs(1), &running, GatewayProbe::Healthy),
            continues(RestartStage::Stopping)
        );
        assert_eq!(
            wait.observe(secs(12), &running, GatewayProbe::Transitional),
            continues(RestartStage::Stopping)
        );
        // The port refuses connections: the new process is booting. The command taking far
        // longer than 25s, and then exiting, changes nothing.
        assert_eq!(
            wait.observe(secs(17), &running, GatewayProbe::Offline),
            continues(RestartStage::Starting)
        );
        assert_eq!(
            wait.observe(secs(55), &CommandState::Succeeded, GatewayProbe::Offline),
            continues(RestartStage::Starting)
        );
        assert_eq!(
            wait.observe(secs(110), &CommandState::Succeeded, GatewayProbe::Transitional),
            continues(RestartStage::Starting)
        );
        assert_eq!(
            wait.observe(secs(120), &CommandState::Succeeded, GatewayProbe::Healthy),
            RestartStep::Done(RestartOutcome::Succeeded)
        );
    }

    #[test]
    fn healthy_answer_from_the_old_process_is_not_success() {
        let mut wait = RestartWait::new(BUDGET, SETTLE);
        // Command still running, gateway never seen down: that is the old process.
        for t in [1, 20, 60, 200] {
            assert_eq!(
                wait.observe(secs(t), &CommandState::Running, GatewayProbe::Healthy),
                continues(RestartStage::Stopping)
            );
        }
        // Command exits OK; a healthy answer is accepted only after the settle window.
        assert_eq!(
            wait.observe(secs(201), &CommandState::Succeeded, GatewayProbe::Healthy),
            continues(RestartStage::Stopping)
        );
        assert_eq!(
            wait.observe(secs(210), &CommandState::Succeeded, GatewayProbe::Healthy),
            continues(RestartStage::Stopping)
        );
        assert_eq!(
            wait.observe(secs(211), &CommandState::Succeeded, GatewayProbe::Healthy),
            RestartStep::Done(RestartOutcome::Succeeded)
        );
    }

    #[test]
    fn non_zero_exit_is_a_failure_with_its_message() {
        let failed = CommandState::Failed("Gateway restart failed: no such service".to_string());
        let mut wait = RestartWait::new(BUDGET, SETTLE);
        assert_eq!(
            wait.observe(secs(2), &failed, GatewayProbe::Healthy),
            RestartStep::Done(RestartOutcome::Failed(
                "Gateway restart failed: no such service".to_string()
            ))
        );
        // Also after the gateway went down.
        let mut wait = RestartWait::new(BUDGET, SETTLE);
        wait.observe(secs(5), &CommandState::Running, GatewayProbe::Offline);
        assert!(matches!(
            wait.observe(secs(6), &failed, GatewayProbe::Offline),
            RestartStep::Done(RestartOutcome::Failed(_))
        ));
    }

    #[test]
    fn budget_expiry_while_down_or_booting_is_still_starting_not_failure() {
        let mut wait = RestartWait::new(BUDGET, SETTLE);
        assert_eq!(
            wait.observe(secs(299), &CommandState::Succeeded, GatewayProbe::Offline),
            continues(RestartStage::Starting)
        );
        assert_eq!(
            wait.observe(secs(300), &CommandState::Succeeded, GatewayProbe::Offline),
            RestartStep::Done(RestartOutcome::StillStarting)
        );

        // Answering again but not ready yet also counts as still starting.
        let mut wait = RestartWait::new(BUDGET, SETTLE);
        wait.observe(secs(20), &CommandState::Running, GatewayProbe::Offline);
        assert_eq!(
            wait.observe(secs(301), &CommandState::Running, GatewayProbe::Transitional),
            RestartStep::Done(RestartOutcome::StillStarting)
        );
    }

    #[test]
    fn budget_expiry_without_any_restart_is_a_real_failure() {
        // The command never returns and the gateway never goes down.
        let mut wait = RestartWait::new(BUDGET, SETTLE);
        let RestartStep::Done(RestartOutcome::Failed(message)) =
            wait.observe(secs(300), &CommandState::Running, GatewayProbe::Healthy)
        else {
            panic!("expected a failure");
        };
        assert!(message.contains("still running after 5m"), "{message}");

        // The command returned, the gateway stayed up but unhealthy.
        let mut wait = RestartWait::new(BUDGET, SETTLE);
        wait.observe(secs(5), &CommandState::Succeeded, GatewayProbe::Unhealthy);
        let RestartStep::Done(RestartOutcome::Failed(message)) =
            wait.observe(secs(300), &CommandState::Succeeded, GatewayProbe::Unhealthy)
        else {
            panic!("expected a failure");
        };
        assert!(message.contains("did not report healthy within 5m"), "{message}");
    }

    #[test]
    fn a_refusal_over_live_sessions_is_not_a_failure() {
        let mut wait = RestartWait::new(BUDGET, SETTLE);
        assert_eq!(
            wait.observe(
                secs(3),
                &CommandState::Refused { live_sessions: 2 },
                GatewayProbe::Healthy
            ),
            RestartStep::Done(RestartOutcome::Refused { live_sessions: 2 })
        );
    }

    #[test]
    fn the_live_session_refusal_is_recognised_in_hermes_output() {
        let output = "dotenv: ignoring launch-only key\n\
            \u{2717} Refusing to restart the gateway: 2 live session(s) would be interrupted.\n\
              \u{2022} chat turn agent:main:local pid 1, running 2m07s\n\
              Let them finish, or interrupt them deliberately:\n\
                hermes gateway restart --yes   # interrupts 2 live session(s)\n";
        assert_eq!(parse_live_session_refusal(output), Some(2));
        assert_eq!(
            parse_live_session_refusal("Refusing to restart the gateway: 1 live session(s)"),
            Some(1)
        );
        assert_eq!(parse_live_session_refusal("Error: no such service"), None);
    }

    #[test]
    fn a_retry_after_a_refusal_keeps_showing_the_wait_until_the_gateway_goes_down() {
        assert_eq!(
            attempt_stage(true, RestartStage::Stopping),
            RestartStage::WaitingForIdle
        );
        assert_eq!(attempt_stage(true, RestartStage::Starting), RestartStage::Starting);
        assert_eq!(attempt_stage(false, RestartStage::Stopping), RestartStage::Stopping);
    }

    #[test]
    fn only_the_default_command_gets_the_interrupt_flag() {
        assert_eq!(restart_command_line(None, false), "hermes gateway restart");
        assert_eq!(restart_command_line(None, true), "hermes gateway restart --yes");
        assert_eq!(
            restart_command_line(Some("systemctl --user restart hermes"), true),
            "systemctl --user restart hermes"
        );
    }

    #[test]
    fn a_refusal_that_is_given_up_on_reads_as_a_plain_message() {
        let started_at = Instant::now();
        let (state, message) =
            state_after_outcome(RestartOutcome::Refused { live_sessions: 1 }, started_at);
        assert_eq!(state, GatewayRestartState::Idle);
        let message = message.expect("message");
        assert!(message.contains("1 chat had a reply in progress"), "{message}");
    }

    #[test]
    fn restart_budget_uses_the_host_override_with_a_floor() {
        assert_eq!(gateway_restart_budget(None), GATEWAY_RESTART_BUDGET);
        assert_eq!(gateway_restart_budget(Some(0)), GATEWAY_RESTART_BUDGET);
        assert_eq!(gateway_restart_budget(Some(600)), secs(600));
        assert_eq!(gateway_restart_budget(Some(5)), GATEWAY_RESTART_MIN_BUDGET);
        assert_eq!(format_duration(GATEWAY_RESTART_BUDGET), "5m");
        assert_eq!(format_duration(secs(45)), "45s");
        assert_eq!(format_duration(secs(95)), "1m 35s");
    }

    /// Runs the real poll loop against a scripted gateway with a fake clock: every probe is
    /// instant and every sleep just advances the clock. `probe_at` and `command_at` answer
    /// for the current fake time in seconds.
    async fn run_scripted_wait(
        budget: Duration,
        probe_at: impl Fn(u64) -> GatewayProbe,
        command_at: impl Fn(u64) -> CommandState,
    ) -> (RestartOutcome, Vec<RestartStage>, u64) {
        let clock = Cell::new(Duration::ZERO);
        let stages = RefCell::new(Vec::new());
        let outcome = drive_restart_wait(
            RestartWait::new(budget, SETTLE),
            || std::future::ready(probe_at(clock.get().as_secs())),
            || command_at(clock.get().as_secs()),
            || clock.get(),
            |d| {
                clock.set(clock.get() + d);
                std::future::ready(())
            },
            |stage| {
                let mut seen = stages.borrow_mut();
                if seen.last() != Some(&stage) {
                    seen.push(stage);
                }
            },
            secs(1),
        )
        .await;
        (outcome, stages.into_inner(), clock.get().as_secs())
    }

    #[tokio::test]
    async fn slow_restart_succeeds_on_health_long_after_the_command_took_its_time() {
        // Old gateway drains for 17s, the command exits at 50s, the new gateway listens at 180s.
        let (outcome, stages, finished_at) = run_scripted_wait(
            BUDGET,
            |t| match t {
                0..=16 => GatewayProbe::Healthy,
                17..=179 => GatewayProbe::Offline,
                _ => GatewayProbe::Healthy,
            },
            |t| {
                if t < 50 {
                    CommandState::Running
                } else {
                    CommandState::Succeeded
                }
            },
        )
        .await;

        assert_eq!(outcome, RestartOutcome::Succeeded);
        assert_eq!(stages, vec![RestartStage::Stopping, RestartStage::Starting]);
        assert_eq!(finished_at, 180);
    }

    #[tokio::test]
    async fn a_restart_too_quick_to_be_seen_down_ends_at_the_new_process() {
        // No service: the command turns into the new gateway and never returns.
        let (outcome, _, finished_at) = run_scripted_wait(
            BUDGET,
            |t| if t < 4 { GatewayProbe::Healthy } else { GatewayProbe::Replaced },
            |_| CommandState::Running,
        )
        .await;
        assert_eq!((outcome, finished_at), (RestartOutcome::Succeeded, 4));
    }

    #[tokio::test]
    async fn wait_loop_stops_at_the_budget_when_the_gateway_is_still_booting() {
        let (outcome, stages, finished_at) = run_scripted_wait(
            secs(120),
            |t| if t < 10 { GatewayProbe::Healthy } else { GatewayProbe::Offline },
            |_| CommandState::Succeeded,
        )
        .await;

        assert_eq!(outcome, RestartOutcome::StillStarting);
        assert_eq!(stages, vec![RestartStage::Stopping, RestartStage::Starting]);
        assert_eq!(finished_at, 120);
    }

    #[tokio::test]
    async fn wait_loop_reports_a_quick_command_failure_at_once() {
        let (outcome, _, finished_at) = run_scripted_wait(
            BUDGET,
            |_| GatewayProbe::Healthy,
            |t| {
                if t < 2 {
                    CommandState::Running
                } else {
                    CommandState::Failed("Gateway restart failed: boom".to_string())
                }
            },
        )
        .await;

        assert_eq!(
            outcome,
            RestartOutcome::Failed("Gateway restart failed: boom".to_string())
        );
        assert_eq!(finished_at, 2);
    }

    #[test]
    fn restart_outcomes_map_to_runtime_state_and_banner_error() {
        let started_at = Instant::now();
        assert_eq!(
            state_after_outcome(RestartOutcome::Succeeded, started_at),
            (GatewayRestartState::Idle, None)
        );
        assert_eq!(
            state_after_outcome(RestartOutcome::Failed("boom".to_string()), started_at),
            (GatewayRestartState::Idle, Some("boom".to_string()))
        );
        // Still starting: no error, and the restart stays in flight so nothing re-offers it.
        let (state, error) = state_after_outcome(RestartOutcome::StillStarting, started_at);
        assert_eq!(state, GatewayRestartState::StillStarting { started_at });
        assert_eq!(error, None);
        assert!(state.in_flight());
        assert_eq!(state.stage(), Some(RestartStage::StillStarting));
    }

    #[test]
    fn still_starting_clears_by_itself_once_the_gateway_is_healthy() {
        let started_at = Instant::now();
        let waiting = GatewayRestartState::StillStarting { started_at };

        for probe in [
            Some(GatewayProbe::Offline),
            Some(GatewayProbe::Transitional),
            Some(GatewayProbe::Unhealthy),
            None,
        ] {
            assert_eq!(waiting.reconciled_with(probe), waiting);
        }
        assert_eq!(
            waiting.reconciled_with(Some(GatewayProbe::Healthy)),
            GatewayRestartState::Idle
        );

        // A restart inside its budget is finished by the wait loop, not by a status poll.
        let running = GatewayRestartState::Running {
            started_at,
            stage: RestartStage::Stopping,
        };
        assert_eq!(running.reconciled_with(Some(GatewayProbe::Healthy)), running);
    }

    #[test]
    fn manager_rejects_a_second_restart_and_dismiss_ends_still_starting() {
        let mgr = DeployManager::new(sample_stamps());
        let started_at = Instant::now();
        {
            let mut rt = mgr.runtime.lock().unwrap();
            rt.gateway_restart = GatewayRestartState::Running {
                started_at,
                stage: RestartStage::Preparing,
            };
        }
        mgr.set_restart_stage(RestartStage::Starting);
        assert_eq!(
            mgr.runtime.lock().unwrap().gateway_restart.stage(),
            Some(RestartStage::Starting)
        );

        mgr.finish_restart(RestartOutcome::StillStarting);
        {
            let rt = mgr.runtime.lock().unwrap();
            assert!(rt.gateway_restart.in_flight());
            assert_eq!(rt.last_error, None);
        }

        mgr.dismiss_error();
        assert_eq!(
            mgr.runtime.lock().unwrap().gateway_restart,
            GatewayRestartState::Idle
        );

        // A command that is still running blocks another launch even when idle.
        let mut rt = mgr.runtime.lock().unwrap();
        rt.restart_command = Some(Arc::new(Mutex::new(CommandState::Running)));
        assert!(rt.restart_command_running());
        rt.restart_command = Some(Arc::new(Mutex::new(CommandState::Succeeded)));
        assert!(!rt.restart_command_running());
    }

    #[test]
    fn only_hermes_own_command_stops_blocking_once_the_gateway_is_back() {
        let started_at = Instant::now();
        let running = || Some(Arc::new(Mutex::new(CommandState::Running)));
        for own in [true, false] {
            let mgr = DeployManager::new(sample_stamps());
            {
                let mut rt = mgr.runtime.lock().unwrap();
                rt.restart_command = running();
                rt.restart_command_may_serve = own;
                rt.gateway_restart = GatewayRestartState::StillStarting { started_at };
                // Still starting: nothing may be launched beside it.
                rt.release_serving_command();
                assert!(rt.restart_command_running());
                // Slow, but back: what a status poll does.
                rt.gateway_restart = rt.gateway_restart.reconciled_with(Some(GatewayProbe::Healthy));
                rt.release_serving_command();
                assert_eq!(rt.restart_command_running(), !own);
                rt.restart_command = running();
            }
            mgr.finish_restart(RestartOutcome::Succeeded);
            assert_eq!(mgr.runtime.lock().unwrap().restart_command_running(), !own);
        }
    }

    fn wait_for_command(state: &SharedCommandState) -> CommandState {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let current = state.lock().unwrap().clone();
            if current != CommandState::Running || Instant::now() >= deadline {
                return current;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn the_restart_command_finds_hermes_outside_the_apps_own_path() {
        let dir = tempfile::tempdir().unwrap();
        let (name, script) = if cfg!(windows) {
            ("hermes-test.cmd", "@echo found-it&& exit /b 3\r\n")
        } else {
            ("hermes-test", "#!/bin/sh\necho found-it; exit 3\n")
        };
        let file = dir.path().join(name);
        fs::write(&file, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = path_with_folder(std::env::var_os("PATH"), dir.path());
        let ran = spawn_gateway_restart_command("hermes-test", path).expect("spawn");
        let CommandState::Failed(message) = wait_for_command(&ran) else {
            panic!("the command did not report its exit status");
        };
        assert!(message.contains("found-it"), "{message}");
    }

    #[test]
    fn restart_command_reports_exit_status_and_output_tail() {
        let ok = spawn_gateway_restart_command("echo restarted", None).expect("spawn");
        assert_eq!(wait_for_command(&ok), CommandState::Succeeded);

        let failed =
            spawn_gateway_restart_command("echo gateway-boom && exit 3", None).expect("spawn");
        let CommandState::Failed(message) = wait_for_command(&failed) else {
            panic!("expected a failed command");
        };
        assert!(message.starts_with("Gateway restart failed: "), "{message}");
        assert!(message.contains("gateway-boom"), "{message}");

        // `sh` takes a bare parenthesis for syntax, and `cmd` would print quotes.
        let refusal = "Refusing to restart the gateway: 2 live session(s) would be interrupted.";
        let refusal = if cfg!(windows) { refusal.to_string() } else { format!("'{refusal}'") };
        let refused =
            spawn_gateway_restart_command(&format!("echo {refusal} && exit 1"), None).expect("spawn");
        assert_eq!(
            wait_for_command(&refused),
            CommandState::Refused { live_sessions: 2 }
        );
    }

    #[test]
    fn restart_log_never_opens_an_existing_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("restart.log");
        fs::write(&path, "keep me").unwrap();

        let err = create_restart_log(&path).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(&path).unwrap(), "keep me");
    }

    #[cfg(unix)]
    #[test]
    fn restart_log_follows_no_link_and_is_private() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = tempdir().unwrap();
        let victim = dir.path().join("victim.txt");
        fs::write(&victim, "keep me").unwrap();
        let link = dir.path().join("link.log");
        symlink(&victim, &link).unwrap();
        assert!(create_restart_log(&link).is_err());
        assert_eq!(fs::read_to_string(&victim).unwrap(), "keep me");

        let missing = dir.path().join("missing.txt");
        let dangling = dir.path().join("dangling.log");
        symlink(&missing, &dangling).unwrap();
        assert!(create_restart_log(&dangling).is_err());
        assert!(!missing.exists());

        let path = dir.path().join("restart.log");
        create_restart_log(&path).unwrap();
        let mode = fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "{mode:o}");
    }

    #[test]
    fn output_tail_keeps_the_last_non_empty_lines() {
        assert_eq!(output_tail("", 3), "");
        assert_eq!(output_tail("one\n\n two \nthree\nfour\n", 2), "three | four");
        assert_eq!(output_tail("only\n", 8), "only");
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
        let flags = evaluate_staleness(&stamps, &repo, None, false, MATCHES, HEALTHY, false);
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

        fs::create_dir_all(src.join("tests")).unwrap();
        fs::write(src.join("__init__.py"), "VERSION = 2\n").unwrap();
        fs::write(src.join("plugin.yaml"), "name: iris-gateway-bridge\n").unwrap();
        fs::write(src.join(".hidden"), "ignored\n").unwrap();
        fs::write(src.join("tests").join("test_plugin.py"), "ignored\n").unwrap();

        // No installed copy: nothing to compare; a sync installs it only for an explicit home.
        assert_eq!(
            inspect_installed_plugin(&repo, Some(&home), false),
            PluginInstall::Absent { installable: false }
        );
        assert_eq!(
            inspect_installed_plugin(&repo, Some(&home), true),
            PluginInstall::Absent { installable: true }
        );
        assert_eq!(
            inspect_installed_plugin(&repo, None, false),
            PluginInstall::Absent { installable: false }
        );

        fs::create_dir_all(&dst).unwrap();
        fs::write(dst.join("__init__.py"), "VERSION = 1\n").unwrap();
        fs::write(dst.join("plugin.yaml"), "name: iris-gateway-bridge\n").unwrap();
        assert_eq!(
            inspect_installed_plugin(&repo, Some(&home), false),
            PluginInstall::Differs
        );

        let count = sync_plugin_dir(&src, &dst).expect("sync plugin");
        assert_eq!(count, 2);
        assert!(!dst.join(".hidden").exists());
        assert_eq!(
            inspect_installed_plugin(&repo, Some(&home), false),
            PluginInstall::Matches
        );

        // Extra files in the installed copy (caches) do not count as a difference; a file
        // the checkout has and the installed copy lacks does.
        fs::write(dst.join("extra.pyc"), "cache").unwrap();
        assert_eq!(
            inspect_installed_plugin(&repo, Some(&home), false),
            PluginInstall::Matches
        );
        fs::remove_file(dst.join("plugin.yaml")).unwrap();
        assert_eq!(
            inspect_installed_plugin(&repo, Some(&home), false),
            PluginInstall::Differs
        );
    }

    #[test]
    fn sync_removes_only_python_files_the_plugin_no_longer_has() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        fs::create_dir_all(&src).unwrap();
        for name in ["__init__.py", "plugin.yaml", "routes.py"] {
            fs::write(src.join(name), "new\n").unwrap();
        }
        sync_plugin_dir(&src, &dst).unwrap();

        fs::create_dir_all(dst.join("state")).unwrap();
        fs::create_dir_all(dst.join("folder.py")).unwrap();
        for name in ["retired.py", "notes.txt", ".hidden.py", "state/job.py"] {
            fs::write(dst.join(name), "old\n").unwrap();
        }
        // The same file under another spelling is not a leftover.
        fs::rename(dst.join("routes.py"), dst.join("Routes.py")).unwrap();

        // Without the plugin's own files the checkout is incomplete: nothing is removed.
        fs::rename(src.join("plugin.yaml"), src.join("away")).unwrap();
        sync_plugin_dir(&src, &dst).unwrap();
        assert!(dst.join("retired.py").exists());
        fs::rename(src.join("away"), src.join("plugin.yaml")).unwrap();

        sync_plugin_dir(&src, &dst).unwrap();
        assert!(!dst.join("retired.py").exists());
        for kept in
            ["__init__.py", "plugin.yaml", "Routes.py", "notes.txt", ".hidden.py", "state/job.py", "folder.py"]
        {
            assert!(dst.join(kept).exists(), "{kept}");
        }
    }

    #[test]
    fn nothing_is_removed_through_a_link_or_from_the_checkout_itself() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("src");
        let other = dir.path().join("other");
        let link = dir.path().join("link");
        for folder in [&src, &other] {
            fs::create_dir_all(folder).unwrap();
            fs::write(folder.join("__init__.py"), "").unwrap();
            fs::write(folder.join("plugin.yaml"), "").unwrap();
        }
        fs::write(other.join("theirs.py"), "").unwrap();
        assert_eq!(leftover_plugin_files(&src, &other), [other.join("theirs.py")]);
        assert!(leftover_plugin_files(&src, &src).is_empty());

        #[cfg(unix)]
        std::os::unix::fs::symlink(&other, &link).unwrap();
        // A junction, unlike a symbolic link, needs no special right on Windows.
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .args([&link, &other])
            .output()
            .unwrap()
            .status
            .success());
        assert!(link.join("theirs.py").exists());
        assert!(leftover_plugin_files(&src, &link).is_empty());
    }

    #[test]
    fn sync_clears_disabled_root_drift_without_changing_config() {
        let dir = tempdir().unwrap();
        let repo = dir.path().join("repo");
        let src = plugin_source_dir(&repo);
        let home = dir.path().join("home");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&home).unwrap();
        let config = home.join("config.yaml");
        let disabled = "plugins:\n  disabled: [iris-gateway-bridge]\n";
        fs::write(&config, disabled).unwrap();
        for (version, before) in [
            ("v1", PluginInstall::Absent { installable: true }),
            ("v2", PluginInstall::Differs),
        ] {
            fs::write(src.join("__init__.py"), version).unwrap();
            assert_eq!(inspect_installed_plugin(&repo, Some(&home), true), before);
            sync_plugin_to_hermes_home(&src, &home).unwrap();
            assert_eq!(fs::read_to_string(&config).unwrap(), disabled);
            assert_eq!(
                inspect_installed_plugin(&repo, Some(&home), true),
                PluginInstall::Matches
            );
        }
    }

    #[test]
    fn sync_copies_files_without_creating_missing_configs() {
        let dir = tempdir().unwrap();
        let src = plugin_source_dir(dir.path());
        let home = dir.path().join("home");
        let profile = home.join("profiles/fresh");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&profile).unwrap();
        fs::write(src.join("__init__.py"), "VERSION = 1\n").unwrap();
        fs::write(profile.join("profile.yaml"), "description: fresh\n").unwrap();
        sync_plugin_to_hermes_home(&src, &home).unwrap();
        for target in [&home, &profile] {
            assert!(installed_plugin_dir(target).join("__init__.py").is_file());
            assert!(!target.join("config.yaml").exists());
        }
        assert_eq!(
            inspect_installed_plugin(dir.path(), Some(&home), true),
            PluginInstall::Matches
        );
    }

    #[test]
    fn syncs_and_enables_bridge_across_named_profiles() {
        let dir = tempdir().expect("tempdir");
        let repo = dir.path().join("repo");
        let src = repo.join("plugins").join("iris-gateway-bridge");
        let home = dir.path().join("hermes-home");
        let root_dst = home.join("plugins").join("iris-gateway-bridge");

        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("__init__.py"), "VERSION = 3\n").unwrap();
        fs::write(src.join("plugin.yaml"), "name: iris-gateway-bridge\n").unwrap();

        // Root profile already has the bridge installed and enabled.
        fs::create_dir_all(&root_dst).unwrap();
        fs::write(root_dst.join("__init__.py"), "VERSION = 3\n").unwrap();
        fs::write(root_dst.join("plugin.yaml"), "name: iris-gateway-bridge\n").unwrap();
        fs::write(
            home.join("config.yaml"),
            "plugins:\n  enabled:\n    - iris-gateway-bridge\n",
        )
        .unwrap();

        // Named profile `alpha` has no bridge installed and does not list it in config.yaml.
        let alpha = home.join("profiles").join("alpha");
        fs::create_dir_all(&alpha).unwrap();
        fs::write(alpha.join("profile.yaml"), "description: alpha\n").unwrap();
        fs::write(
            alpha.join("config.yaml"),
            "model: demo\nplugins:\n  enabled:\n    - other-plugin\n  disabled: []\n",
        )
        .unwrap();

        // Named profile `beta` explicitly disabled the bridge; it must be left alone.
        let beta = home.join("profiles").join("beta");
        fs::create_dir_all(&beta).unwrap();
        fs::write(beta.join("profile.yaml"), "description: beta\n").unwrap();
        fs::write(
            beta.join("config.yaml"),
            "plugins:\n  enabled: []\n  disabled:\n    - iris-gateway-bridge\n",
        )
        .unwrap();

        // Hidden `.deleted`, `default`, and marker-less dirs must be ignored.
        fs::create_dir_all(home.join("profiles").join(".deleted")).unwrap();
        let stale_default = home.join("profiles").join("default");
        fs::create_dir_all(&stale_default).unwrap();
        fs::write(stale_default.join("config.yaml"), "plugins: {}\n").unwrap();
        fs::create_dir_all(home.join("profiles").join("empty-dir")).unwrap();

        // Missing bridge on `alpha` marks the host stale.
        assert_eq!(
            inspect_installed_plugin(&repo, Some(&home), false),
            PluginInstall::Differs
        );

        // Sync copies into root + alpha and enables alpha, while skipping beta and ignored dirs.
        let disabled = fs::read(beta.join("config.yaml")).unwrap();
        sync_plugin_to_hermes_home(&src, &home).expect("sync all homes");
        for synced in [&home, &alpha] {
            let config = fs::read_to_string(synced.join("config.yaml")).unwrap();
            assert!(config.contains("delegation:\n  backend: iris_models\n"));
        }
        assert_eq!(fs::read(beta.join("config.yaml")).unwrap(), disabled);
        assert!(alpha.join("plugins/iris-gateway-bridge/__init__.py").is_file());
        assert_eq!(
            plugin_config_state_for_home(&alpha, BRIDGE_PLUGIN_NAME),
            Some(PluginConfigState::Enabled)
        );
        assert!(!beta.join("plugins/iris-gateway-bridge").exists());
        assert_eq!(
            plugin_config_state_for_home(&beta, BRIDGE_PLUGIN_NAME),
            Some(PluginConfigState::Disabled)
        );
        assert!(!stale_default.join("plugins/iris-gateway-bridge").exists());
        assert_eq!(
            inspect_installed_plugin(&repo, Some(&home), false),
            PluginInstall::Matches
        );

        // Adding a future named profile immediately flags staleness again.
        let gamma = home.join("profiles").join("gamma");
        fs::create_dir_all(&gamma).unwrap();
        fs::write(gamma.join("config.yaml"), "model: demo\n").unwrap();
        assert_eq!(
            inspect_installed_plugin(&repo, Some(&home), false),
            PluginInstall::Differs
        );
        let opted_out = "plugins:\n  enabled: [iris-gateway-bridge]\ndelegation:\n  backend: default\n";
        fs::write(alpha.join("config.yaml"), opted_out).unwrap();
        sync_plugin_to_hermes_home(&src, &home).expect("sync with gamma");
        assert_eq!(fs::read_to_string(alpha.join("config.yaml")).unwrap(), opted_out);
        assert_eq!(
            plugin_config_state_for_home(&gamma, BRIDGE_PLUGIN_NAME),
            Some(PluginConfigState::Enabled)
        );
        assert_eq!(
            inspect_installed_plugin(&repo, Some(&home), false),
            PluginInstall::Matches
        );
    }

    #[test]
    fn delegation_defaults_preserve_layout_and_ignore_nested_backends() {
        for (input, expected) in [
            (
                "model: demo\n",
                "model: demo\n\ndelegation:\n  backend: iris_models\n",
            ),
            (
                "delegation: {model: demo, backend: null}",
                "delegation:\n  model: demo\n  backend: iris_models",
            ),
            ("delegation: {}", "delegation:\n  backend: iris_models"),
            (
                "delegation: null # routing\n",
                "delegation: # routing\n  backend: iris_models\n",
            ),
            (
                "delegation:\r\n    provider: demo\r\n",
                "delegation:\r\n    backend: iris_models\r\n    provider: demo\r\n",
            ),
            (
                "delegation:\n  options:\n    backend: custom\nother: true",
                "delegation:\n  backend: iris_models\n  options:\n    backend: custom\nother: true",
            ),
        ] {
            assert_eq!(
                enable_delegation_in_config_yaml(input).as_deref(),
                Some(expected)
            );
            assert_eq!(enable_delegation_in_config_yaml(expected), None);
        }
    }

    #[test]
    fn delegation_only_replaces_unset_backends() {
        for value in ["", "null", "~", "''", "\"\""] {
            let config = format!("delegation:\n  backend: {value} # choice\n");
            assert_eq!(
                enable_delegation_in_config_yaml(&config).as_deref(),
                Some("delegation:\n  backend: iris_models # choice\n")
            );
        }
        for value in ["iris_models", "default", "model_map", "'custom'"] {
            let config = format!("delegation:\n  model: demo\n  backend: {value} # choice\n");
            assert_eq!(enable_delegation_in_config_yaml(&config), None);
        }
    }

    #[test]
    fn enable_plugin_in_config_yaml_handles_layouts_and_preserves_disabled() {
        // Empty flow list
        let updated = enable_plugin_in_config_yaml(
            "plugins:\n  enabled: []\n  disabled: []\n",
            BRIDGE_PLUGIN_NAME,
        )
        .expect("should add");
        assert_eq!(
            plugin_config_state(&updated, BRIDGE_PLUGIN_NAME),
            PluginConfigState::Enabled
        );

        // Non-empty flow list
        let updated = enable_plugin_in_config_yaml(
            "plugins:\n  enabled: [foo, bar]\n",
            BRIDGE_PLUGIN_NAME,
        )
        .expect("should add");
        assert_eq!(
            plugin_config_state(&updated, BRIDGE_PLUGIN_NAME),
            PluginConfigState::Enabled
        );

        // `plugins:` with nested `enabled:` under `entries:` must not be confused with top-level
        let nested = "plugins:\n  entries:\n    demo:\n      enabled: true\n";
        assert_eq!(
            plugin_config_state(nested, BRIDGE_PLUGIN_NAME),
            PluginConfigState::Unlisted
        );
        let updated = enable_plugin_in_config_yaml(nested, BRIDGE_PLUGIN_NAME).expect("should add");
        assert_eq!(
            plugin_config_state(&updated, BRIDGE_PLUGIN_NAME),
            PluginConfigState::Enabled
        );
        assert!(updated.contains("      enabled: true"));

        // Missing `plugins:` section + CRLF preservation
        let updated = enable_plugin_in_config_yaml("model: demo\r\n", BRIDGE_PLUGIN_NAME)
            .expect("should append");
        assert!(updated.contains("\r\nplugins:\r\n  enabled:\r\n    - iris-gateway-bridge\r\n"));

        // Already enabled or explicitly disabled => no edit
        let enabled = "plugins:\n  enabled:\n    - iris-gateway-bridge\n";
        assert_eq!(
            enable_plugin_in_config_yaml(enabled, BRIDGE_PLUGIN_NAME).as_deref(),
            Some(enabled)
        );
        assert_eq!(
            enable_plugin_in_config_yaml(
                "plugins:\n  disabled:\n    - iris-gateway-bridge\n",
                BRIDGE_PLUGIN_NAME,
            ),
            None
        );
    }

    /// Creates `<tmp>/release/<binary name>` and returns its path.
    fn fake_release_binary(root: &Path) -> PathBuf {
        let release_dir = root.join("release");
        fs::create_dir_all(&release_dir).unwrap();
        let name = if cfg!(windows) { "iris.exe" } else { "iris" };
        let bin = release_dir.join(name);
        fs::write(&bin, "old build").unwrap();
        bin
    }

    #[test]
    fn same_file_detection_normalizes_paths() {
        let dir = tempdir().expect("tempdir");
        let bin = fake_release_binary(dir.path());
        let other = dir.path().join("release").join("other-binary");
        fs::write(&other, "x").unwrap();

        assert!(is_same_file(&bin, &bin));
        let indirect = dir
            .path()
            .join("release")
            .join("..")
            .join("release")
            .join(bin.file_name().unwrap());
        assert!(is_same_file(&bin, &indirect));
        assert!(!is_same_file(&bin, &other));
        assert!(!is_same_file(&bin, &dir.path().join("release").join("missing")));

        #[cfg(windows)]
        assert!(is_same_file(&bin, &dir.path().join("RELEASE").join("IRIS.EXE")));
    }

    #[test]
    fn aside_names_round_trip_and_reject_unrelated_files() {
        let exe = Path::new("release").join("iris.exe");
        let aside = aside_binary_path(&exe, "1234-5678");
        assert_eq!(aside, Path::new("release").join("iris.old-1234-5678.exe"));
        assert!(is_aside_binary_name("iris.old-1234-5678.exe", &exe));
        assert!(!is_aside_binary_name("iris.exe", &exe));
        assert!(!is_aside_binary_name("iris.old-.exe", &exe));
        assert!(!is_aside_binary_name("iris.old-1234.pdb", &exe));
        assert!(!is_aside_binary_name("other.old-1234.exe", &exe));

        let unix = Path::new("release").join("iris");
        assert_eq!(
            aside_binary_path(&unix, "42"),
            Path::new("release").join("iris.old-42")
        );
        assert!(is_aside_binary_name("iris.old-42", &unix));
        assert!(!is_aside_binary_name("iris", &unix));
    }

    #[test]
    fn failed_build_restores_the_moved_binary_and_keeps_the_build_error() {
        let dir = tempdir().expect("tempdir");
        let bin = fake_release_binary(dir.path());
        let aside = aside_binary_path(&bin, "t1");

        let result = build_with_running_binary_aside(&bin, Some(&bin), "t1", || {
            assert!(!bin.exists(), "binary must be out of the build's way");
            assert!(aside.is_file());
            Err("Build failed: compile error".to_string())
        });

        assert_eq!(result.unwrap_err(), "Build failed: compile error");
        assert_eq!(fs::read_to_string(&bin).unwrap(), "old build");
        assert!(!aside.exists());
    }

    #[test]
    fn build_that_produces_no_binary_restores_the_moved_one() {
        let dir = tempdir().expect("tempdir");
        let bin = fake_release_binary(dir.path());

        let result = build_with_running_binary_aside(&bin, Some(&bin), "t1", || Ok(()));

        assert!(result.unwrap_err().contains("was not found"));
        assert_eq!(fs::read_to_string(&bin).unwrap(), "old build");
        assert!(!aside_binary_path(&bin, "t1").exists());
    }

    #[test]
    fn failed_build_does_not_clobber_a_newly_produced_binary() {
        let dir = tempdir().expect("tempdir");
        let bin = fake_release_binary(dir.path());

        let result = build_with_running_binary_aside(&bin, Some(&bin), "t1", || {
            fs::write(&bin, "new build").unwrap();
            Err("Build failed: late step".to_string())
        });

        assert!(result.is_err());
        assert_eq!(fs::read_to_string(&bin).unwrap(), "new build");
        assert!(aside_binary_path(&bin, "t1").is_file());
    }

    #[test]
    fn successful_build_leaves_new_binary_and_next_build_cleans_the_old_one() {
        let dir = tempdir().expect("tempdir");
        let bin = fake_release_binary(dir.path());
        let aside = aside_binary_path(&bin, "t1");

        build_with_running_binary_aside(&bin, Some(&bin), "t1", || {
            fs::write(&bin, "new build").map_err(|e| e.to_string())
        })
        .expect("build");
        assert_eq!(fs::read_to_string(&bin).unwrap(), "new build");
        assert_eq!(fs::read_to_string(&aside).unwrap(), "old build");

        // A later rebuild from some other executable moves nothing and sweeps the leftover.
        let elsewhere = dir.path().join("elsewhere");
        fs::write(&elsewhere, "x").unwrap();
        build_with_running_binary_aside(&bin, Some(&elsewhere), "t2", || {
            assert!(bin.is_file(), "binary must stay when it is not the running one");
            Ok(())
        })
        .expect("build");
        assert!(!aside.exists());
        assert!(!aside_binary_path(&bin, "t2").exists());
    }

    #[test]
    fn rename_failure_is_reported_without_running_the_build() {
        let dir = tempdir().expect("tempdir");
        let bin = fake_release_binary(dir.path());
        // A non-empty directory at the aside path makes the rename fail on every platform.
        let blocker = aside_binary_path(&bin, "t1");
        fs::create_dir_all(blocker.join("occupied")).unwrap();

        let mut build_ran = false;
        let result = build_with_running_binary_aside(&bin, Some(&bin), "t1", || {
            build_ran = true;
            Ok(())
        });

        let err = result.unwrap_err();
        assert!(err.contains("moving the running executable aside"), "{err}");
        assert!(!build_ran);
        assert_eq!(fs::read_to_string(&bin).unwrap(), "old build");
    }

    #[test]
    fn cleanup_removes_only_stale_aside_binaries() {
        let dir = tempdir().expect("tempdir");
        let bin = fake_release_binary(dir.path());
        let release_dir = bin.parent().unwrap();
        let stale_a = aside_binary_path(&bin, "100-1");
        let stale_b = aside_binary_path(&bin, "200-2");
        let unrelated = release_dir.join("iris.d");
        let aside_dir = aside_binary_path(&bin, "300-3");
        fs::write(&stale_a, "a").unwrap();
        fs::write(&stale_b, "b").unwrap();
        fs::write(&unrelated, "d").unwrap();
        fs::create_dir_all(&aside_dir).unwrap();

        assert_eq!(cleanup_stale_aside_binaries(&bin), 2);
        assert!(!stale_a.exists());
        assert!(!stale_b.exists());
        assert!(bin.is_file());
        assert!(unrelated.is_file());
        assert!(aside_dir.is_dir());

        // A missing release directory is not an error.
        assert_eq!(
            cleanup_stale_aside_binaries(&dir.path().join("absent").join("iris")),
            0
        );
    }

    #[test]
    fn release_binary_newer_compares_against_the_startup_baseline() {
        let dir = tempdir().expect("tempdir");
        let repo = dir.path();
        let bin = release_binary_path(repo);
        let now = SystemTime::now();

        // No binary on disk (e.g. mid-rebuild, after the running one was moved aside).
        assert!(!is_release_binary_newer(repo, now));

        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        fs::write(&bin, "build").unwrap();
        assert!(is_release_binary_newer(repo, now - Duration::from_secs(60)));
        assert!(!is_release_binary_newer(repo, now + Duration::from_secs(60)));
        // Inside the 2-second guard band the binary does not count as newer.
        let mtime = fs::metadata(&bin).unwrap().modified().unwrap();
        assert!(!is_release_binary_newer(repo, mtime));
    }

    #[cfg(windows)]
    #[test]
    fn wait_for_pid_exit_returns_promptly_for_exited_child() {
        let mut child = Command::new("cmd.exe")
            .args(["/C", "exit", "0"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .expect("spawn short-lived child");
        let pid = child.id();
        let started = Instant::now();
        wait_for_pid_exit(pid, 5_000);
        let _ = child.wait();
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn commit_count_parses_git_output_and_rejects_noise() {
        assert_eq!(parse_commit_count("3\n"), Some(3));
        assert_eq!(parse_commit_count("0"), Some(0));
        assert_eq!(parse_commit_count(""), None);
        assert_eq!(parse_commit_count("fatal: bad revision"), None);
    }

    #[test]
    fn only_plain_commit_ids_are_passed_to_git() {
        assert!(is_plain_sha("678bce9"));
        assert!(is_plain_sha("0123456789abcdef0123456789abcdef01234567"));
        assert!(!is_plain_sha("unstamped"));
        assert!(!is_plain_sha("--all"));
        assert!(!is_plain_sha("abc"));
        assert!(!is_plain_sha(""));
    }

    #[test]
    fn commits_behind_is_zero_for_the_same_commit_and_unknown_when_unstamped() {
        let dir = std::env::temp_dir();
        assert_eq!(count_commits_behind(&dir, "678bce9aaaaa", "678bce9aaaaa"), Some(0));
        assert_eq!(count_commits_behind(&dir, "unstamped", "678bce9aaaaa"), None);
    }

    /// Counts against a real repository. Skipped when git is not installed.
    #[test]
    fn commits_behind_counts_the_commits_the_build_lacks() {
        let dir = tempdir().expect("tempdir");
        let repo = dir.path();
        let git = |args: &[&str]| -> Option<String> {
            let output = Command::new("git")
                .current_dir(repo)
                .args(["-c", "user.name=Test", "-c", "user.email=test@example.invalid"])
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .ok()?;
            output
                .status
                .success()
                .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
        };
        if git(&["init", "--quiet"]).is_none() {
            return;
        }
        let mut shas = Vec::new();
        for n in 0..4 {
            fs::write(repo.join("file.txt"), format!("revision {n}")).expect("write");
            git(&["add", "file.txt"]).expect("git add");
            git(&["commit", "--quiet", "-m", &format!("revision {n}")]).expect("git commit");
            shas.push(git(&["rev-parse", "--short=12", "HEAD"]).expect("rev-parse"));
        }
        let head = shas.last().expect("head").clone();

        assert_eq!(count_commits_behind(repo, &shas[0], &head), Some(3));
        assert_eq!(count_commits_behind(repo, &shas[2], &head), Some(1));
        assert_eq!(count_commits_behind(repo, &head, &head), Some(0));
        // A build commit the checkout does not contain cannot be counted.
        assert_eq!(count_commits_behind(repo, "0123456789ab", &head), None);
    }

    #[test]
    fn package_version_is_read_from_the_package_table_only() {
        let manifest = "[workspace]\nversion = \"9.9.9\"\n\n[package]\nname = \"iris\"\nversion = \"0.4.2\"\n\n[dependencies]\nversion = \"1\"\n";
        assert_eq!(parse_package_version(manifest).as_deref(), Some("0.4.2"));
        assert_eq!(parse_package_version("[dependencies]\nserde = \"1\"\n"), None);
    }

    fn make_fake_iris_checkout(root: &Path, worktree_git_file: bool) {
        fs::create_dir_all(root.join("src-tauri")).unwrap();
        fs::write(
            root.join("src-tauri").join("Cargo.toml"),
            "[package]\nname = \"iris\"\nversion = \"0.3.5\"\n",
        )
        .unwrap();
        if worktree_git_file {
            fs::write(root.join(".git"), "gitdir: ../.git/worktrees/wt-feature\n").unwrap();
        } else {
            fs::create_dir_all(root.join(".git")).unwrap();
        }
    }

    #[test]
    fn resolve_repo_dir_recovers_main_checkout_from_running_exe_when_worktree_stamp_is_gone() {
        let tmp = tempdir().unwrap();
        let repo = tmp.path().join("demo-iris");
        make_fake_iris_checkout(&repo, false);

        let deleted_wt = repo.join(".local").join("wt-deleted");
        fs::create_dir_all(&deleted_wt).unwrap(); // empty leftover directory, no .git

        let exe = release_binary_path(&repo);
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, "bin").unwrap();

        // Running binary inside main checkout recovers main checkout even when stamped worktree is gone.
        assert_eq!(resolve_repo_dir(Some(&deleted_wt), Some(&exe)).as_deref(), Some(repo.as_path()));

        // Even if the stamped worktree still exists, a binary running from the main target dir
        // tracks the main checkout it actually runs from.
        let live_wt = repo.join(".local").join("wt-live");
        make_fake_iris_checkout(&live_wt, true);
        assert_eq!(resolve_repo_dir(Some(&live_wt), Some(&exe)).as_deref(), Some(repo.as_path()));

        // A binary running inside the live worktree itself resolves to that nearest worktree.
        let wt_exe = live_wt.join("src-tauri").join("target").join("debug").join("iris");
        fs::create_dir_all(wt_exe.parent().unwrap()).unwrap();
        fs::write(&wt_exe, "bin").unwrap();
        assert_eq!(resolve_repo_dir(Some(&live_wt), Some(&wt_exe)).as_deref(), Some(live_wt.as_path()));

        // A binary copied outside the checkout with a deleted nested worktree stamp falls back
        // to the enclosing Iris checkout.
        let copied_exe = tmp.path().join("apps").join("iris");
        assert_eq!(
            resolve_repo_dir(Some(&deleted_wt), Some(&copied_exe)).as_deref(),
            Some(repo.as_path())
        );
    }

    #[test]
    fn resolve_repo_dir_returns_none_for_standalone_install_and_unrelated_git_repos() {
        let tmp = tempdir().unwrap();
        let other_repo = tmp.path().join("other-project");
        fs::create_dir_all(other_repo.join(".git")).unwrap();
        let standalone_exe = other_repo
            .join("src-tauri")
            .join("target")
            .join("release")
            .join("iris");
        fs::create_dir_all(standalone_exe.parent().unwrap()).unwrap();
        fs::write(&standalone_exe, "bin").unwrap();

        let missing_ci_stamp = tmp.path().join("ci-build").join("iris");
        assert_eq!(resolve_repo_dir(Some(&missing_ci_stamp), Some(&standalone_exe)), None);
        assert_eq!(resolve_repo_dir(None, Some(&standalone_exe)), None);

        // DeployManager::new stays hermetic and does not inherit the test runner's checkout.
        let mgr = DeployManager::new(sample_stamps());
        assert_eq!(mgr.effective_repo_dir(), None);
    }

    #[test]
    fn desktop_rebuild_targets_only_iris_binary() {
        let separator = TAURI_BUILD_ARGS
            .iter()
            .position(|arg| *arg == "--")
            .expect("cargo args separator");
        assert_eq!(&TAURI_BUILD_ARGS[separator + 1..], &["--bin", "iris"]);
    }

    fn write_sample_bundled_plugin(dir: &Path) {
        fs::create_dir_all(dir.join("tests")).unwrap();
        fs::create_dir_all(dir.join("__pycache__")).unwrap();
        fs::write(dir.join("plugin.yaml"), "name: iris-gateway-bridge\nversion: 0.16.0\n").unwrap();
        fs::write(dir.join("README.md"), "# iris-gateway-bridge\n").unwrap();
        fs::write(dir.join("__init__.py"), "def register(ctx):\n    pass\n").unwrap();
        fs::write(dir.join("bridge_info.py"), "VERSION = '0.16.0'\n").unwrap();
        fs::write(dir.join(".hidden.py"), "ignored\n").unwrap();
        fs::write(dir.join("notes.txt"), "ignored\n").unwrap();
        fs::write(dir.join("tests").join("test_bridge.py"), "ignored\n").unwrap();
        fs::write(dir.join("__pycache__").join("init.pyc"), "ignored\n").unwrap();
    }

    #[test]
    fn deploy_manager_resolves_bundled_plugin_from_resource_dir_without_checkout() {
        let tmp = tempdir().unwrap();
        let resource_root = tmp.path().join("resources");
        let bundled = resource_root.join(crate::bridge_plugin::BUNDLED_BRIDGE_PLUGIN_RESOURCE_DIR);
        write_sample_bundled_plugin(&bundled);

        let mgr = DeployManager::new(sample_stamps()).with_resource_dir(Some(resource_root));
        assert_eq!(mgr.effective_repo_dir(), None);
        assert_eq!(mgr.bundled_plugin_dir().as_deref(), Some(bundled.as_path()));
    }

    #[test]
    fn install_local_bridge_copies_runtime_files_enables_plugin_and_never_touches_delegation() {
        let tmp = tempdir().unwrap();
        let bundled = tmp.path().join("bridge-plugin");
        write_sample_bundled_plugin(&bundled);

        let hermes_home = tmp.path().join("fake-hermes");
        fs::create_dir_all(hermes_home.join("plugins").join("other-plugin")).unwrap();
        fs::write(
            hermes_home.join("plugins").join("other-plugin").join("keep.py"),
            "untouched = True\n",
        )
        .unwrap();
        let initial_config = "model: demo-model\nplugins:\n  enabled:\n    - other-plugin\n";
        fs::write(hermes_home.join("config.yaml"), initial_config).unwrap();

        // Named profile `alpha` should get the plugin enabled without modifying delegation.
        let alpha = hermes_home.join("profiles").join("alpha");
        fs::create_dir_all(&alpha).unwrap();
        let alpha_cfg = "model: alpha-model\ndelegation:\n  backend: default\n";
        fs::write(alpha.join("config.yaml"), alpha_cfg).unwrap();

        // Named profile `beta` explicitly disabled the bridge and must remain untouched.
        let beta = hermes_home.join("profiles").join("beta");
        fs::create_dir_all(&beta).unwrap();
        let beta_cfg = "plugins:\n  disabled:\n    - iris-gateway-bridge\n";
        fs::write(beta.join("config.yaml"), beta_cfg).unwrap();

        let summary = install_plugin_to_hermes_home(&bundled, &hermes_home).expect("install");
        assert_eq!(summary.plugin_version.as_deref(), Some("0.16.0"));
        assert_eq!(summary.profiles_updated, 2);
        assert_eq!(summary.files_copied, 8); // 4 runtime files x 2 homes

        // Runtime files copied; tests/, __pycache__/, hidden, and non-runtime files excluded.
        let dst = installed_plugin_dir(&hermes_home);
        for name in ["plugin.yaml", "README.md", "__init__.py", "bridge_info.py"] {
            assert!(dst.join(name).is_file(), "missing {name}");
        }
        assert!(!dst.join(".hidden.py").exists());
        assert!(!dst.join("notes.txt").exists());
        assert!(!dst.join("tests").exists());
        assert!(!dst.join("__pycache__").exists());

        // Unrelated plugin stays completely untouched.
        assert_eq!(
            fs::read_to_string(hermes_home.join("plugins").join("other-plugin").join("keep.py"))
                .unwrap(),
            "untouched = True\n"
        );

        // Root config.yaml enables iris-gateway-bridge and does NOT add delegation.backend.
        let root_cfg = fs::read_to_string(hermes_home.join("config.yaml")).unwrap();
        assert_eq!(
            plugin_config_state(&root_cfg, BRIDGE_PLUGIN_NAME),
            PluginConfigState::Enabled
        );
        assert!(root_cfg.contains("other-plugin"));
        assert!(!root_cfg.contains("delegation"), "must not inject delegation: {root_cfg}");
        assert!(!root_cfg.contains("iris_models"), "must not inject iris_models: {root_cfg}");

        // Alpha config.yaml enables iris-gateway-bridge while keeping delegation.backend: default.
        let alpha_after = fs::read_to_string(alpha.join("config.yaml")).unwrap();
        assert_eq!(
            plugin_config_state(&alpha_after, BRIDGE_PLUGIN_NAME),
            PluginConfigState::Enabled
        );
        assert!(alpha_after.contains("backend: default"));
        assert!(!alpha_after.contains("iris_models"));

        // Beta profile remains disabled and has no bridge files copied.
        assert_eq!(fs::read_to_string(beta.join("config.yaml")).unwrap(), beta_cfg);
        assert!(!installed_plugin_dir(&beta).exists());
    }

    #[test]
    fn install_local_bridge_creates_minimal_config_when_absent_and_reenables_disabled_root() {
        let tmp = tempdir().unwrap();
        let bundled = tmp.path().join("bridge-plugin");
        write_sample_bundled_plugin(&bundled);

        // Missing config.yaml in root home gets minimal plugins.enabled only.
        let fresh_home = tmp.path().join("fresh-hermes");
        fs::create_dir_all(&fresh_home).unwrap();
        install_plugin_to_hermes_home(&bundled, &fresh_home).expect("install fresh");
        let created = fs::read_to_string(fresh_home.join("config.yaml")).unwrap();
        assert_eq!(created, "plugins:\n  enabled:\n    - iris-gateway-bridge\n");

        // Root home with iris-gateway-bridge previously in plugins.disabled gets re-enabled
        // while keeping other disabled plugins intact.
        let disabled_home = tmp.path().join("disabled-hermes");
        fs::create_dir_all(&disabled_home).unwrap();
        fs::write(
            disabled_home.join("config.yaml"),
            "plugins:\n  disabled:\n    - iris-gateway-bridge\n    - other-disabled\n",
        )
        .unwrap();
        install_plugin_to_hermes_home(&bundled, &disabled_home).expect("install over disabled");
        let updated = fs::read_to_string(disabled_home.join("config.yaml")).unwrap();
        assert_eq!(
            plugin_config_state(&updated, BRIDGE_PLUGIN_NAME),
            PluginConfigState::Enabled
        );
        assert!(updated.contains("other-disabled"));
        assert!(!updated.contains("delegation"));
    }

    #[test]
    fn install_local_bridge_fails_clearly_for_missing_hermes_home_or_incomplete_bundle() {
        let tmp = tempdir().unwrap();
        let missing_home = tmp.path().join("does-not-exist");
        let err = resolve_local_hermes_home_for_install(Some(missing_home.to_str().unwrap()))
            .unwrap_err();
        assert!(err.contains("Configured Hermes home folder was not found"), "{err}");

        let incomplete = tmp.path().join("incomplete-bundle");
        fs::create_dir_all(&incomplete).unwrap();
        fs::write(incomplete.join("plugin.yaml"), "version: 0.16.0\n").unwrap();
        let real_home = tmp.path().join("real-home");
        fs::create_dir_all(&real_home).unwrap();
        let err = install_plugin_to_hermes_home(&incomplete, &real_home).unwrap_err();
        assert!(err.contains("incomplete or missing"), "{err}");
    }

    #[tokio::test]
    async fn packaged_build_keeps_restart_sync_and_plugin_stale_checkout_only() {
        let tmp = tempdir().unwrap();
        let resource_root = tmp.path().join("resources");
        let bundled = resource_root.join(crate::bridge_plugin::BUNDLED_BRIDGE_PLUGIN_RESOURCE_DIR);
        write_sample_bundled_plugin(&bundled);

        // Simulate a newer/different bridge plugin already installed in Hermes home.
        let hermes_home = tmp.path().join("hermes-home");
        let installed = installed_plugin_dir(&hermes_home);
        fs::create_dir_all(&installed).unwrap();
        fs::write(installed.join("plugin.yaml"), "name: iris-gateway-bridge\nversion: 0.99.0\n")
            .unwrap();
        fs::write(installed.join("__init__.py"), "# newer self-updated version\n").unwrap();
        fs::write(installed.join("bridge_info.py"), "PLUGIN_VERSION = '0.99.0'\n").unwrap();

        let mgr = DeployManager::new(sample_stamps()).with_resource_dir(Some(resource_root));
        assert_eq!(mgr.effective_repo_dir(), None);
        assert_eq!(mgr.checkout_plugin_dir(), None);
        assert_eq!(mgr.bundled_plugin_dir().as_deref(), Some(bundled.as_path()));

        let mut cfg = IrisConfig::default();
        cfg.hosts = vec![crate::config::HostConfig {
            id: "host-local".to_string(),
            name: "Local Gateway".to_string(),
            base_url: "http://127.0.0.1:8642".to_string(),
            secret_ref: "iris:host:host-local".to_string(),
            hermes_home: Some(hermes_home.to_string_lossy().to_string()),
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: crate::config::SessionConnection::Auto,
        }];
        let status = mgr
            .get_status_with_health(&cfg, Some(health(true, "ok", Some("running"))), 0)
            .await;
        assert!(status.bundled_plugin_available);
        assert!(
            !status.plugin_stale,
            "packaged builds must not flag pluginStale or overwrite/downgrade on Restart Gateway"
        );
        assert!(!status.gateway_needs_restart);
    }

    #[test]
    fn resolve_local_host_for_action_targets_requested_local_host_and_rejects_remote() {
        let mut cfg = IrisConfig::default();
        cfg.hosts = vec![
            crate::config::HostConfig {
                id: "host-local-1".to_string(),
                name: "Local One".to_string(),
                base_url: "http://127.0.0.1:8642".to_string(),
                secret_ref: "iris:host:host-local-1".to_string(),
                hermes_home: None,
                gateway_restart_command: None,
                gateway_restart_timeout_secs: None,
                session_connection: crate::config::SessionConnection::Auto,
            },
            crate::config::HostConfig {
                id: "host-local-2".to_string(),
                name: "Local Two".to_string(),
                base_url: "http://localhost:8643".to_string(),
                secret_ref: "iris:host:host-local-2".to_string(),
                hermes_home: None,
                gateway_restart_command: None,
                gateway_restart_timeout_secs: None,
                session_connection: crate::config::SessionConnection::Auto,
            },
            crate::config::HostConfig {
                id: "host-remote".to_string(),
                name: "Remote".to_string(),
                base_url: "https://remote.example.test:8642".to_string(),
                secret_ref: "iris:host:host-remote".to_string(),
                hermes_home: None,
                gateway_restart_command: None,
                gateway_restart_timeout_secs: None,
                session_connection: crate::config::SessionConnection::Auto,
            },
        ];

        let second =
            DeployManager::resolve_local_host_for_action(&cfg, Some("host-local-2"), "local only")
                .expect("should pick explicit second local host");
        assert_eq!(second.id, "host-local-2");

        let default = DeployManager::resolve_local_host_for_action(&cfg, None, "local only")
            .expect("should default to first local host");
        assert_eq!(default.id, "host-local-1");

        let err =
            DeployManager::resolve_local_host_for_action(&cfg, Some("host-remote"), "local only")
                .unwrap_err();
        assert_eq!(err, "local only");
    }
}
