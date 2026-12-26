use crate::config::{HostConfig, IrisConfig};
use crate::gateway::{GatewayClient, HostHealthStatus};
use crate::restart_resume::{self, RestartResumeContext};
use crate::session_link::SessionLinks;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::future::Future;
use std::sync::{Arc, Mutex};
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
}

/// A cached file stamp is trusted only once its mtime is strictly older than the
/// verification timestamp by at least this margin, preventing missed same-tick
/// same-length overwrites (Git's "racy git" rule).
const STAT_CACHE_RACY_MARGIN: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
}

impl FileStamp {
    fn from_metadata(meta: &fs::Metadata) -> Self {
        Self {
            len: meta.len(),
            modified: meta.modified().ok(),
        }
    }

    fn is_clean_at(&self, verified_at: SystemTime) -> bool {
        self.modified
            .and_then(|mtime| verified_at.duration_since(mtime).ok())
            .is_some_and(|age| age >= STAT_CACHE_RACY_MARGIN)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct GitHeadKey {
    repo_dir: PathBuf,
    head_oid: String,
    shallow_stamp: Option<FileStamp>,
}

#[derive(Debug, Clone)]
struct CachedRepoGit {
    key: GitHeadKey,
    verified_at: SystemTime,
    shas: RepoShas,
    commits_behind: Option<u32>,
}

#[derive(Debug, Clone)]
struct CachedRepoVersion {
    path: PathBuf,
    stamp: Option<FileStamp>,
    verified_at: SystemTime,
    version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProfilePluginFingerprint {
    profile_home: PathBuf,
    config_stamp: Option<FileStamp>,
    installed_stamps: Option<Vec<Option<FileStamp>>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PluginFingerprint {
    src_dir: PathBuf,
    hermes_home: PathBuf,
    hermes_home_explicit: bool,
    src_files: Vec<(String, FileStamp)>,
    root_stamps: Vec<Option<FileStamp>>,
    profiles: Vec<ProfilePluginFingerprint>,
}

impl PluginFingerprint {
    fn all_stamps_clean_at(&self, verified_at: SystemTime) -> bool {
        let stamp_ok = |s: &FileStamp| s.is_clean_at(verified_at);
        let opt_ok = |s: &Option<FileStamp>| s.as_ref().is_none_or(stamp_ok);
        self.src_files.iter().all(|(_, s)| stamp_ok(s))
            && self.root_stamps.iter().all(opt_ok)
            && self.profiles.iter().all(|p| {
                opt_ok(&p.config_stamp)
                    && p.installed_stamps
                        .as_ref()
                        .is_none_or(|v| v.iter().all(opt_ok))
            })
    }
}

#[derive(Debug, Clone)]
struct CachedPluginInspect {
    fingerprint: PluginFingerprint,
    verified_at: SystemTime,
    result: PluginInstall,
}

#[cfg(test)]
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct InspectCacheStats {
    git_calls: u64,
    plugin_file_reads: u64,
    cargo_toml_reads: u64,
}

#[derive(Debug, Default)]
struct DeployInspectCache {
    repo_git: Option<CachedRepoGit>,
    repo_version: Option<CachedRepoVersion>,
    plugin: Option<CachedPluginInspect>,
    #[cfg(test)]
    stats: InspectCacheStats,
}

pub struct DeployManager {
    stamps: BuildStamps,
    running_exe: Option<PathBuf>,
    process_started_at: SystemTime,
    /// Modification time of this process's own executable image, captured at startup.
    /// It must not be re-read later: once a rebuild moves the running executable aside,
    /// the original path names the freshly built binary instead of the running one.
    running_exe_mtime: Option<SystemTime>,
    /// Cached repo git SHAs, Cargo.toml version and plugin comparison keyed by lightweight
    /// on-disk metadata so idle polls avoid spawning git or re-reading unchanged files.
    inspect_cache: Mutex<DeployInspectCache>,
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
            process_started_at: SystemTime::now(),
            running_exe_mtime,
            inspect_cache: Mutex::new(DeployInspectCache::default()),
            runtime: Mutex::new(DeployRuntimeState::default()),
        }
    }

    fn clear_plugin_cache(&self) {
        if let Ok(mut cache) = self.inspect_cache.lock() {
            cache.plugin = None;
        }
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
            let (state, error) = state_after_outcome(outcome, started_at);
            rt.gateway_restart = state;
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
        // Baseline for "newer binary on disk": the running image's own mtime when known.
        let binary_baseline = self.running_exe_mtime.unwrap_or(self.process_started_at);
        let local_host = find_local_host(cfg).cloned();
        let local_probe = local_health.as_ref().map(classify_gateway_health);

        // A restart that outlived its budget clears by itself once the gateway is healthy.
        let (building_app, gateway_restart, build_stage, last_error, live_sessions, can_interrupt) =
            match self.runtime.lock() {
                Ok(mut rt) => {
                    rt.gateway_restart = rt.gateway_restart.reconciled_with(local_probe);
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
        let (cached_git, cached_version, cached_plugin) = match self.inspect_cache.lock() {
            Ok(c) => (c.repo_git.clone(), c.repo_version.clone(), c.plugin.clone()),
            Err(_) => (None, None, None),
        };
        let (
            repo_shas,
            binary_newer_on_disk,
            plugin_install,
            commits_behind,
            repo_head_version,
            next_cache,
        ) = tokio::task::spawn_blocking(move || {
            let Some(ref dir) = repo_dir_clone else {
                return (
                    RepoShas::default(),
                    false,
                    not_installable,
                    None,
                    None,
                    (None, None, None, 0u64, 0u64, 0u64),
                );
            };
            let (shas, commits_behind, next_git, git_calls) =
                inspect_repo_git_cached(dir, &build_sha, cached_git.as_ref());
            let newer_bin = is_release_binary_newer(dir, binary_baseline);
            let (plugin_install, next_plugin, plugin_reads) = inspect_installed_plugin_cached(
                dir,
                hermes_home.as_deref(),
                hermes_home_explicit,
                cached_plugin.as_ref(),
            );
            let (version, next_version, cargo_reads) =
                read_repo_version_cached(dir, cached_version.as_ref());
            (
                shas,
                newer_bin,
                plugin_install,
                commits_behind,
                version,
                (
                    next_git,
                    Some(next_version),
                    next_plugin,
                    git_calls,
                    plugin_reads,
                    cargo_reads,
                ),
            )
        })
        .await
        .unwrap_or_else(|_| {
            (
                RepoShas::default(),
                false,
                not_installable,
                None,
                None,
                (None, None, None, 0, 0, 0),
            )
        });
        if let Ok(mut cache) = self.inspect_cache.lock() {
            let (next_git, next_version, next_plugin, _git_calls, _plugin_reads, _cargo_reads) =
                next_cache;
            cache.repo_git = next_git;
            cache.repo_version = next_version;
            cache.plugin = next_plugin;
            #[cfg(test)]
            {
                cache.stats.git_calls += _git_calls;
                cache.stats.plugin_file_reads += _plugin_reads;
                cache.stats.cargo_toml_reads += _cargo_reads;
            }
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

    /// Sync the optional `iris-gateway-bridge` plugin (when present) and restart the local
    /// Hermes gateway. Returns at once; a background task launches the restart command and
    /// then watches `/health`. Success is decided by health, never by how long the command
    /// takes, and the command is never killed.
    pub async fn restart_local_gateway(
        self: &Arc<Self>,
        cfg: &IrisConfig,
        gateway: &Arc<GatewayClient>,
        links: &Arc<SessionLinks>,
        resume_ctx: Option<RestartResumeContext>,
    ) -> Result<DeployActionResult, String> {
        let local_host = find_local_host(cfg)
            .cloned()
            .ok_or_else(|| "No local Hermes gateway host is configured.".to_string())?;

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

        let repo_dir = self.effective_repo_dir();
        let mgr = Arc::clone(self);
        let gw = Arc::clone(gateway);
        let links = Arc::clone(links);
        let cfg = cfg.clone();
        let budget = gateway_restart_budget(local_host.gateway_restart_timeout_secs);

        tokio::spawn(async move {
            let host_for_cmd = local_host.clone();
            let synced = tokio::task::spawn_blocking(move || -> Result<(), String> {
                if let Some(ref dir) = repo_dir {
                    let plugin_src = plugin_source_dir(dir);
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
            mgr.clear_plugin_cache();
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
            let mut waiting_since: Option<Instant> = None;

            let outcome = loop {
                let interrupt = mgr
                    .runtime
                    .lock()
                    .map(|rt| rt.restart_interrupt_requested)
                    .unwrap_or(false);
                let command_str = restart_command_line(custom_command.as_deref(), interrupt);
                let launched =
                    tokio::task::spawn_blocking(move || spawn_gateway_restart_command(&command_str))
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
                        let health = crate::native_gateway::probe_host_health_live(
                            links_ref, gw_ref, cfg_ref, host_id,
                        )
                        .await;
                        classify_gateway_health(&health)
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
            message: "Restarting local Hermes gateway…".to_string(),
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
        if *command == CommandState::Succeeded && self.command_done_at.is_none() {
            self.command_done_at = Some(elapsed);
        }
        match probe {
            GatewayProbe::Offline => self.seen_offline = true,
            GatewayProbe::Transitional => self.seen_transition = true,
            GatewayProbe::Healthy | GatewayProbe::Unhealthy => {}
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

fn is_full_git_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_safe_git_ref_path(target: &str) -> bool {
    !target.is_empty()
        && !target.starts_with('/')
        && !target.starts_with('\\')
        && !target.contains('\0')
        && !target.contains('\\')
        && target
            .split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

/// Locate `(git_dir, common_dir)` for a standard `.git/` directory, a worktree `.git`
/// gitdir pointer file (with `commondir`), or a submodule. Returns `None` when `GIT_DIR`
/// is overridden in the environment or the layout cannot be verified cleanly.
fn resolve_git_dirs(repo_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    if std::env::var_os("GIT_DIR").is_some() {
        return None;
    }
    let dot_git = repo_dir.join(".git");
    let meta = fs::metadata(&dot_git).ok()?;
    let git_dir = if meta.is_dir() {
        dot_git
    } else if meta.is_file() {
        let raw = fs::read_to_string(&dot_git).ok()?;
        let rest = raw.trim().strip_prefix("gitdir:")?.trim();
        if rest.is_empty() {
            return None;
        }
        let path = PathBuf::from(rest);
        let resolved = if path.is_absolute() {
            path
        } else {
            repo_dir.join(path)
        };
        if !resolved.is_dir() {
            return None;
        }
        resolved
    } else {
        return None;
    };

    let commondir_path = git_dir.join("commondir");
    let common_dir = match fs::read_to_string(&commondir_path) {
        Ok(raw) => {
            let rel = raw.trim();
            if rel.is_empty() {
                return None;
            }
            let path = PathBuf::from(rel);
            let resolved = if path.is_absolute() {
                path
            } else {
                git_dir.join(path)
            };
            if !resolved.is_dir() {
                return None;
            }
            resolved
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => git_dir.clone(),
        Err(_) => return None,
    };

    Some((git_dir, common_dir))
}

fn lookup_packed_ref(common_dir: &Path, target_ref: &str) -> Option<String> {
    let file = fs::File::open(common_dir.join("packed-refs")).ok()?;
    let mut reader = BufReader::new(file);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let n = reader.read_until(b'\n', &mut buf).ok()?;
        if n == 0 {
            break;
        }
        let Ok(line) = std::str::from_utf8(&buf) else {
            continue;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('^') {
            continue;
        }
        let Some((oid, name)) = trimmed.split_once(' ') else {
            continue;
        };
        if name == target_ref && is_full_git_oid(oid) {
            return Some(oid.to_ascii_lowercase());
        }
    }
    None
}

/// Resolve `HEAD` to its full commit OID directly from `.git` metadata (supporting
/// detached HEAD, symbolic refs, worktrees, and `packed-refs`) without spawning `git`.
/// Returns `None` for unborn branches, reftable repos, or unreadable refs so callers
/// fall back cleanly to spawning `git`.
fn resolve_git_head_oid(git_dir: &Path, common_dir: &Path) -> Option<String> {
    let mut current = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    for _ in 0..8 {
        let trimmed = current.trim();
        if is_full_git_oid(trimmed) {
            return Some(trimmed.to_ascii_lowercase());
        }
        let target = trimmed.strip_prefix("ref:")?.trim();
        if !is_safe_git_ref_path(target) {
            return None;
        }
        if git_dir != common_dir {
            match fs::read_to_string(git_dir.join(target)) {
                Ok(next) => {
                    current = next;
                    continue;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return None,
            }
        }
        match fs::read_to_string(common_dir.join(target)) {
            Ok(next) => {
                current = next;
                continue;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
        return lookup_packed_ref(common_dir, target);
    }
    None
}

fn resolve_git_head_key(repo_dir: &Path) -> Option<GitHeadKey> {
    let (git_dir, common_dir) = resolve_git_dirs(repo_dir)?;
    let head_oid = resolve_git_head_oid(&git_dir, &common_dir)?;
    let shallow_stamp = fs::metadata(common_dir.join("shallow"))
        .ok()
        .map(|m| FileStamp::from_metadata(&m));
    Some(GitHeadKey {
        repo_dir: repo_dir.to_path_buf(),
        head_oid,
        shallow_stamp,
    })
}

/// Return `(RepoShas, commits_behind, next_cache, git_subprocesses_spawned)`.
/// Reuses cached SHAs and commit distance with zero `git` subprocesses whenever `HEAD`
/// (and any shallow boundary) resolves to the same commit OID as the last verified check.
fn inspect_repo_git_cached(
    repo_dir: &Path,
    build_sha: &str,
    cached: Option<&CachedRepoGit>,
) -> (RepoShas, Option<u32>, Option<CachedRepoGit>, u64) {
    let verified_at = SystemTime::now();
    let head_key = resolve_git_head_key(repo_dir);
    if let (Some(key), Some(entry)) = (&head_key, cached) {
        let shallow_clean = entry
            .key
            .shallow_stamp
            .as_ref()
            .is_none_or(|s| s.is_clean_at(entry.verified_at));
        if shallow_clean && entry.key == *key {
            return (
                entry.shas.clone(),
                entry.commits_behind,
                Some(entry.clone()),
                0,
            );
        }
    }

    let shas = read_repo_shas(repo_dir);
    let mut git_calls = 4u64;
    let commits_behind = shas.head_sha.as_deref().and_then(|head| {
        let (count, ran_git) = count_commits_behind_tracked(repo_dir, build_sha, head);
        if ran_git {
            git_calls += 1;
        }
        count
    });

    // Only cache when git's answer matches the OID we observed both before and after
    // inspection, avoiding caching transient git failures or a commit that landed mid-check.
    let head_key_after = head_key.as_ref().and_then(|_| resolve_git_head_key(repo_dir));
    let next_cache = match (head_key, head_key_after, shas.head_sha.as_deref()) {
        (Some(key), Some(after), Some(short))
            if key == after && key.head_oid.starts_with(&short.to_ascii_lowercase()) =>
        {
            Some(CachedRepoGit {
                key,
                verified_at,
                shas: shas.clone(),
                commits_behind,
            })
        }
        _ => None,
    };

    (shas, commits_behind, next_cache, git_calls)
}

/// How many commits `head` has that the running build (`build_sha`) does not. `None` when the
/// build is unstamped or git cannot answer (for example the build commit is not in the checkout).
fn count_commits_behind_tracked(repo_dir: &Path, build_sha: &str, head: &str) -> (Option<u32>, bool) {
    let build_sha = build_sha.trim();
    if !is_plain_sha(build_sha) || !is_plain_sha(head) {
        return (None, false);
    }
    if build_sha == head {
        return (Some(0), false);
    }
    let count = run_git(
        repo_dir,
        &["rev-list", "--count", &format!("{build_sha}..{head}")],
    )
    .and_then(|out| parse_commit_count(&out));
    (count, true)
}

#[cfg(test)]
fn count_commits_behind(repo_dir: &Path, build_sha: &str, head: &str) -> Option<u32> {
    count_commits_behind_tracked(repo_dir, build_sha, head).0
}

/// A hexadecimal commit id; rejects `unstamped` and anything git could read as an option.
fn is_plain_sha(value: &str) -> bool {
    (7..=40).contains(&value.len()) && value.chars().all(|c| c.is_ascii_hexdigit())
}

fn parse_commit_count(output: &str) -> Option<u32> {
    output.trim().parse::<u32>().ok()
}

/// The `version` of the `[package]` table in the checkout's `src-tauri/Cargo.toml`,
/// cached by file length and mtime (with the racy-window guard).
fn read_repo_version_cached(
    repo_dir: &Path,
    cached: Option<&CachedRepoVersion>,
) -> (Option<String>, CachedRepoVersion, u64) {
    let path = repo_dir.join("src-tauri").join("Cargo.toml");
    let verified_at = SystemTime::now();
    let stamp = fs::metadata(&path).ok().map(|m| FileStamp::from_metadata(&m));
    if let Some(entry) = cached {
        let clean = entry
            .stamp
            .as_ref()
            .is_none_or(|s| s.is_clean_at(entry.verified_at));
        if clean && entry.path == path && entry.stamp == stamp {
            return (entry.version.clone(), entry.clone(), 0);
        }
    }
    let (version, reads) = if stamp.is_some() {
        let parsed = fs::read_to_string(&path)
            .ok()
            .and_then(|manifest| parse_package_version(&manifest));
        (parsed, 1)
    } else {
        (None, 0)
    };
    let next = CachedRepoVersion {
        path,
        stamp,
        verified_at,
        version: version.clone(),
    };
    (version, next, reads)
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

/// Names of the files a plugin sync copies: top-level, non-hidden regular files.
fn plugin_sync_file_names(src_dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(src_dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.path().is_file())
        .filter_map(|entry| entry.file_name().to_str().map(str::to_string))
        .filter(|name| !name.starts_with('.'))
        .collect();
    names.sort();
    names
}

/// Metadata for a regular file entry (following symlinks to match `Path::is_file()` / `fs::read()`).
fn dir_entry_regular_file_stamp(entry: &fs::DirEntry) -> Option<FileStamp> {
    let meta = match entry.file_type().ok()? {
        ft if ft.is_symlink() => fs::metadata(entry.path()).ok()?,
        ft if ft.is_file() => entry.metadata().ok()?,
        _ => return None,
    };
    meta.is_file().then(|| FileStamp::from_metadata(&meta))
}

/// Top-level non-hidden regular files in `dir` with their `(len, mtime)` stamps, sorted by name.
fn read_dir_file_stamps(dir: &Path) -> Option<Vec<(String, FileStamp)>> {
    let entries = fs::read_dir(dir).ok()?;
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        if let Some(stamp) = dir_entry_regular_file_stamp(&entry) {
            files.push((name, stamp));
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    Some(files)
}

/// Stamps for files in `dst_dir` whose names appear in `src_files` (extra files like `.pyc`
/// caches are ignored), aligned 1:1 with `src_files`.
fn read_matching_file_stamps(
    dst_dir: &Path,
    src_files: &[(String, FileStamp)],
) -> Option<Vec<Option<FileStamp>>> {
    let entries = fs::read_dir(dst_dir).ok()?;
    let mut stamps = vec![None; src_files.len()];
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let Ok(idx) = src_files.binary_search_by(|(n, _)| n.as_str().cmp(name)) else {
            continue;
        };
        if let Some(stamp) = dir_entry_regular_file_stamp(&entry) {
            stamps[idx] = Some(stamp);
        }
    }
    Some(stamps)
}

/// Compare the installed plugin with the checkout, byte for byte, over exactly the files a
/// sync would copy, across the root Hermes home and every non-disabled named profile under
/// `<hermes_home>/profiles/`. Reuses the previous comparison when every relevant file's
/// `(len, mtime)` and the profile list are unchanged and outside the racy-mtime window.
fn inspect_installed_plugin_cached(
    repo_dir: &Path,
    hermes_home: Option<&Path>,
    hermes_home_explicit: bool,
    cached: Option<&CachedPluginInspect>,
) -> (PluginInstall, Option<CachedPluginInspect>, u64) {
    let src_dir = plugin_source_dir(repo_dir);
    let Some(hermes_home) = hermes_home.filter(|_| src_dir.is_dir()) else {
        return (PluginInstall::Absent { installable: false }, None, 0);
    };
    let dst_dir = installed_plugin_dir(hermes_home);
    if !dst_dir.is_dir() {
        return (
            PluginInstall::Absent {
                installable: hermes_home_explicit,
            },
            None,
            0,
        );
    }

    let verified_at = SystemTime::now();
    let src_files = read_dir_file_stamps(&src_dir).unwrap_or_default();
    let root_stamps = read_matching_file_stamps(&dst_dir, &src_files)
        .unwrap_or_else(|| vec![None; src_files.len()]);
    let profiles: Vec<ProfilePluginFingerprint> = named_profile_homes(hermes_home)
        .into_iter()
        .map(|profile_home| {
            let config_stamp = fs::metadata(profile_home.join("config.yaml"))
                .ok()
                .map(|m| FileStamp::from_metadata(&m));
            let installed_stamps =
                read_matching_file_stamps(&installed_plugin_dir(&profile_home), &src_files);
            ProfilePluginFingerprint {
                profile_home,
                config_stamp,
                installed_stamps,
            }
        })
        .collect();

    let fingerprint = PluginFingerprint {
        src_dir: src_dir.clone(),
        hermes_home: hermes_home.to_path_buf(),
        hermes_home_explicit,
        src_files,
        root_stamps,
        profiles,
    };

    if let Some(entry) = cached {
        if entry.fingerprint == fingerprint
            && entry.fingerprint.all_stamps_clean_at(entry.verified_at)
        {
            return (entry.result, Some(entry.clone()), 0);
        }
    }

    // Cache miss: compare lengths first and read each source file at most once across all copies.
    let mut reads = 0u64;
    let mut src_bytes_cache: Vec<Option<Vec<u8>>> = vec![None; fingerprint.src_files.len()];
    let mut files_match =
        |target_dir: &Path, target_stamps: &[Option<FileStamp>], reads: &mut u64| -> bool {
            for (idx, ((name, src_stamp), dst_stamp)) in fingerprint
                .src_files
                .iter()
                .zip(target_stamps.iter())
                .enumerate()
            {
                let Some(dst_stamp) = dst_stamp else {
                    return false;
                };
                if dst_stamp.len != src_stamp.len {
                    return false;
                }
                if src_bytes_cache[idx].is_none() {
                    *reads += 1;
                    let Ok(bytes) = fs::read(src_dir.join(name)) else {
                        continue;
                    };
                    src_bytes_cache[idx] = Some(bytes);
                }
                let Some(src_bytes) = src_bytes_cache[idx].as_deref() else {
                    continue;
                };
                *reads += 1;
                match fs::read(target_dir.join(name)) {
                    Ok(dst_bytes) if dst_bytes == src_bytes => {}
                    _ => return false,
                }
            }
            true
        };

    let result = if !files_match(&dst_dir, &fingerprint.root_stamps, &mut reads) {
        PluginInstall::Differs
    } else {
        let mut outcome = PluginInstall::Matches;
        for profile in &fingerprint.profiles {
            let state = if profile.config_stamp.is_some() {
                reads += 1;
                plugin_config_state_for_home(&profile.profile_home, BRIDGE_PLUGIN_NAME)
            } else {
                None
            };
            if state == Some(PluginConfigState::Disabled) {
                continue;
            }
            let Some(ref installed_stamps) = profile.installed_stamps else {
                outcome = PluginInstall::Differs;
                break;
            };
            if !files_match(
                &installed_plugin_dir(&profile.profile_home),
                installed_stamps,
                &mut reads,
            ) {
                outcome = PluginInstall::Differs;
                break;
            }
            if state == Some(PluginConfigState::Unlisted) {
                outcome = PluginInstall::Differs;
                break;
            }
        }
        outcome
    };

    let next = CachedPluginInspect {
        fingerprint,
        verified_at,
        result,
    };
    (result, Some(next), reads)
}

#[cfg(test)]
fn inspect_installed_plugin(
    repo_dir: &Path,
    hermes_home: Option<&Path>,
    hermes_home_explicit: bool,
) -> PluginInstall {
    inspect_installed_plugin_cached(repo_dir, hermes_home, hermes_home_explicit, None).0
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

/// Launch the gateway restart command and return at once. A helper thread waits for the
/// command for as long as it takes and records how it ended; nothing ever kills it, because
/// killing the shell wrapper would not stop the restart already under way and would only
/// make Iris report a failure for a restart that then succeeds.
fn spawn_gateway_restart_command(command_str: &str) -> Result<SharedCommandState, String> {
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
        cmd.spawn()
    };

    #[cfg(not(windows))]
    let spawned = {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", command_str])
            .stdin(Stdio::null())
            .stdout(Stdio::from(log_file))
            .stderr(Stdio::from(log_file_err));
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
    fn restart_command_reports_exit_status_and_output_tail() {
        let ok = spawn_gateway_restart_command("echo restarted").expect("spawn");
        assert_eq!(wait_for_command(&ok), CommandState::Succeeded);

        let failed =
            spawn_gateway_restart_command("echo gateway-boom && exit 3").expect("spawn");
        let CommandState::Failed(message) = wait_for_command(&failed) else {
            panic!("expected a failed command");
        };
        assert!(message.starts_with("Gateway restart failed: "), "{message}");
        assert!(message.contains("gateway-boom"), "{message}");

        let refused = spawn_gateway_restart_command(
            "echo Refusing to restart the gateway: 2 live session(s) would be interrupted. && exit 1",
        )
        .expect("spawn");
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

    fn git_in(repo: &Path, args: &[&str]) -> Option<String> {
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
    }

    /// Backdate a file's mtime past `STAT_CACHE_RACY_MARGIN` so tests exercise the clean
    /// steady-state stat cache without sleeping.
    fn age_file(path: &Path, secs: u64) {
        let past = SystemTime::now() - Duration::from_secs(secs);
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .expect("open for set_modified")
            .set_modified(past)
            .expect("set_modified");
    }

    fn age_tree_files(dir: &Path, secs: u64) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                age_tree_files(&path, secs);
            } else if path.is_file() {
                age_file(&path, secs);
            }
        }
    }

    fn config_with_local_home(home: &Path) -> IrisConfig {
        let mut cfg = IrisConfig::default();
        cfg.hosts.clear();
        cfg.hosts.push(HostConfig {
            id: "host-local".to_string(),
            name: "Local".to_string(),
            base_url: "http://127.0.0.1:8642".to_string(),
            secret_ref: String::new(),
            session_connection: crate::config::SessionConnection::default(),
            hermes_home: Some(home.to_string_lossy().into_owned()),
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
        });
        cfg
    }

    fn make_real_test_repo(root: &Path) -> Option<BuildStamps> {
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("src-tauri")).unwrap();
        fs::create_dir_all(plugin_source_dir(root)).unwrap();
        fs::write(root.join("src/app.ts"), "export const v = 1;\n").unwrap();
        fs::write(root.join("index.html"), "<html></html>\n").unwrap();
        fs::write(root.join("package.json"), "{\"name\":\"iris\"}\n").unwrap();
        fs::write(root.join("vite.config.ts"), "export default {};\n").unwrap();
        fs::write(
            root.join("src-tauri/Cargo.toml"),
            "[package]\nname = \"iris\"\nversion = \"0.21.0\"\n",
        )
        .unwrap();
        fs::write(plugin_source_dir(root).join("__init__.py"), "VERSION = 1\n").unwrap();
        fs::write(plugin_source_dir(root).join("plugin.yaml"), "name: iris-gateway-bridge\n").unwrap();

        git_in(root, &["init", "--quiet", "-b", "main"])?;
        git_in(root, &["add", "."])?;
        git_in(root, &["commit", "--quiet", "-m", "initial"])?;

        let head = git_in(root, &["rev-parse", "--short=12", "HEAD"])?;
        Some(BuildStamps {
            build_sha: head.clone(),
            build_date: "2026-12-08T00:00:00Z".to_string(),
            ui_source_sha: head.clone(),
            rust_source_sha: head.clone(),
            plugin_source_sha: head,
            repo_dir: Some(root.to_path_buf()),
        })
    }

    fn cache_stats(mgr: &DeployManager) -> InspectCacheStats {
        mgr.inspect_cache.lock().unwrap().stats
    }

    #[tokio::test]
    async fn idle_status_polls_spawn_zero_git_and_read_zero_unchanged_files() {
        let tmp = tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let Some(stamps) = make_real_test_repo(&repo) else {
            return;
        };
        let home = tmp.path().join("hermes-home");
        let profile = home.join("profiles").join("work");
        fs::create_dir_all(&profile).unwrap();
        fs::write(
            profile.join("config.yaml"),
            "plugins:\n  enabled:\n    - iris-gateway-bridge\n",
        )
        .unwrap();
        sync_plugin_to_hermes_home(&plugin_source_dir(&repo), &home).unwrap();
        age_tree_files(&repo.join("plugins"), 30);
        age_file(&repo.join("src-tauri/Cargo.toml"), 30);
        age_tree_files(&home, 30);

        let mgr = DeployManager::new(stamps);
        let cfg = config_with_local_home(&home);

        let first = mgr
            .get_status_with_health(&cfg, Some(health(true, "ok", None)), 0)
            .await;
        assert!(first.repo_available);
        assert!(!first.app_stale);
        assert!(!first.plugin_stale);
        assert_eq!(first.repo_head_version.as_deref(), Some("0.21.0"));
        assert_eq!(first.commits_behind, Some(0));

        let after_cold = cache_stats(&mgr);
        assert_eq!(after_cold.git_calls, 4);
        assert!(after_cold.plugin_file_reads > 0);
        assert_eq!(after_cold.cargo_toml_reads, 1);

        // 10 steady-state idle polls must spawn 0 git processes and read 0 unchanged files.
        for _ in 0..10 {
            let next = mgr
                .get_status_with_health(&cfg, Some(health(true, "ok", None)), 0)
                .await;
            assert_eq!(next.repo_head_sha, first.repo_head_sha);
            assert_eq!(next.repo_head_version, first.repo_head_version);
            assert_eq!(next.commits_behind, Some(0));
            assert!(!next.app_stale);
            assert!(!next.plugin_stale);
        }
        let after_idle = cache_stats(&mgr);
        assert_eq!(after_idle.git_calls, after_cold.git_calls, "idle polls must not spawn git");
        assert_eq!(
            after_idle.plugin_file_reads,
            after_cold.plugin_file_reads,
            "idle polls must not re-read unchanged plugin files"
        );
        assert_eq!(
            after_idle.cargo_toml_reads,
            after_cold.cargo_toml_reads,
            "idle polls must not re-read unchanged Cargo.toml"
        );
    }

    #[tokio::test]
    async fn git_cache_invalidates_on_commit_amend_branch_switch_and_detached_head() {
        let tmp = tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let Some(stamps) = make_real_test_repo(&repo) else {
            return;
        };
        let mgr = DeployManager::new(stamps);
        let cfg = IrisConfig::default();

        let s0 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert!(!s0.app_stale);
        let c0 = cache_stats(&mgr).git_calls;

        // New UI-only commit invalidates immediately.
        fs::write(repo.join("src/app.ts"), "export const v = 2;\n").unwrap();
        git_in(&repo, &["add", "src/app.ts"]).unwrap();
        git_in(&repo, &["commit", "--quiet", "-m", "ui update"]).unwrap();
        let ui_sha = git_in(&repo, &["rev-parse", "--short=12", "HEAD"]).unwrap();

        let s1 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert_eq!(s1.repo_head_sha.as_deref(), Some(ui_sha.as_str()));
        assert!(s1.app_stale);
        assert!(s1.ui_only_stale);
        assert!(!s1.rust_stale);
        assert_eq!(s1.commits_behind, Some(1));
        let c1 = cache_stats(&mgr).git_calls;
        assert!(c1 > c0);

        // Repeat idle poll after commit uses 0 git calls.
        let _ = mgr.get_status_with_health(&cfg, None, 0).await;
        assert_eq!(cache_stats(&mgr).git_calls, c1);

        // Amending HEAD changes OID -> invalidates immediately.
        fs::write(repo.join("src/app.ts"), "export const v = 3;\n").unwrap();
        git_in(&repo, &["add", "src/app.ts"]).unwrap();
        git_in(&repo, &["commit", "--quiet", "--amend", "-m", "ui update amended"]).unwrap();
        let amended_sha = git_in(&repo, &["rev-parse", "--short=12", "HEAD"]).unwrap();
        assert_ne!(amended_sha, ui_sha);
        let s2 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert_eq!(s2.repo_head_sha.as_deref(), Some(amended_sha.as_str()));

        // Branch switch with a Rust commit invalidates immediately.
        git_in(&repo, &["checkout", "--quiet", "-b", "feat/rust-change"]).unwrap();
        fs::write(repo.join("src-tauri/lib.rs"), "pub fn f() {}\n").unwrap();
        git_in(&repo, &["add", "src-tauri/lib.rs"]).unwrap();
        git_in(&repo, &["commit", "--quiet", "-m", "rust change"]).unwrap();
        let branch_sha = git_in(&repo, &["rev-parse", "--short=12", "HEAD"]).unwrap();

        let s3 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert_eq!(s3.repo_head_sha.as_deref(), Some(branch_sha.as_str()));
        assert!(s3.rust_stale);
        assert!(!s3.ui_only_stale);
        assert_eq!(s3.commits_behind, Some(2));

        // Detached HEAD at initial commit invalidates immediately and caches cleanly.
        let initial_sha = s0.repo_head_sha.clone().unwrap();
        git_in(&repo, &["checkout", "--quiet", "--detach", &initial_sha]).unwrap();
        let s4 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert_eq!(s4.repo_head_sha.as_deref(), Some(initial_sha.as_str()));
        assert!(!s4.app_stale);
        assert_eq!(s4.commits_behind, Some(0));
        let c4 = cache_stats(&mgr).git_calls;
        let _ = mgr.get_status_with_health(&cfg, None, 0).await;
        assert_eq!(cache_stats(&mgr).git_calls, c4);
    }

    #[tokio::test]
    async fn git_cache_supports_packed_refs_and_detects_commits_after_packing() {
        let tmp = tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let Some(stamps) = make_real_test_repo(&repo) else {
            return;
        };
        git_in(&repo, &["pack-refs", "--all"]).unwrap();
        assert!(
            !repo.join(".git/refs/heads/main").exists(),
            "loose ref should be packed into packed-refs"
        );
        assert!(repo.join(".git/packed-refs").is_file());

        let mgr = DeployManager::new(stamps);
        let cfg = IrisConfig::default();
        let s0 = mgr.get_status_with_health(&cfg, None, 0).await;
        let c0 = cache_stats(&mgr).git_calls;
        assert_eq!(c0, 4);

        // Idle polls with only packed-refs spawn 0 git calls.
        for _ in 0..3 {
            let s = mgr.get_status_with_health(&cfg, None, 0).await;
            assert_eq!(s.repo_head_sha, s0.repo_head_sha);
        }
        assert_eq!(cache_stats(&mgr).git_calls, c0);

        // A new commit over a packed ref writes a loose ref and invalidates at once.
        fs::write(repo.join("src/app.ts"), "export const v = 99;\n").unwrap();
        git_in(&repo, &["add", "src/app.ts"]).unwrap();
        git_in(&repo, &["commit", "--quiet", "-m", "after pack"]).unwrap();
        let new_sha = git_in(&repo, &["rev-parse", "--short=12", "HEAD"]).unwrap();

        let s1 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert_eq!(s1.repo_head_sha.as_deref(), Some(new_sha.as_str()));
        assert!(s1.ui_only_stale);

        // Repacking again keeps steady-state git calls at 0.
        git_in(&repo, &["pack-refs", "--all"]).unwrap();
        assert!(!repo.join(".git/refs/heads/main").exists());
        let c1 = cache_stats(&mgr).git_calls;
        let s2 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert_eq!(s2.repo_head_sha.as_deref(), Some(new_sha.as_str()));
        assert_eq!(cache_stats(&mgr).git_calls, c1);
    }

    #[tokio::test]
    async fn git_cache_supports_worktrees_with_gitdir_file_and_commondir() {
        let tmp = tempdir().unwrap();
        let main_repo = tmp.path().join("main-repo");
        let Some(mut stamps) = make_real_test_repo(&main_repo) else {
            return;
        };
        let wt = tmp.path().join("worktree-feat");
        git_in(
            &main_repo,
            &["worktree", "add", "--quiet", "-b", "wt-branch", wt.to_str().unwrap()],
        )
        .unwrap();
        assert!(wt.join(".git").is_file(), "worktree .git must be a gitdir pointer file");

        stamps.repo_dir = Some(wt.clone());
        let mgr = DeployManager::new(stamps);
        let cfg = IrisConfig::default();

        let s0 = mgr.get_status_with_health(&cfg, None, 0).await;
        let c0 = cache_stats(&mgr).git_calls;
        for _ in 0..3 {
            let s = mgr.get_status_with_health(&cfg, None, 0).await;
            assert_eq!(s.repo_head_sha, s0.repo_head_sha);
        }
        assert_eq!(cache_stats(&mgr).git_calls, c0, "worktree idle polls must spawn 0 git");

        // Commit inside the worktree updates common_dir's refs/heads/wt-branch -> invalidates.
        fs::write(wt.join("src-tauri/wt.rs"), "pub const WT: u32 = 1;\n").unwrap();
        git_in(&wt, &["add", "src-tauri/wt.rs"]).unwrap();
        git_in(&wt, &["commit", "--quiet", "-m", "worktree commit"]).unwrap();
        let wt_sha = git_in(&wt, &["rev-parse", "--short=12", "HEAD"]).unwrap();

        let s1 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert_eq!(s1.repo_head_sha.as_deref(), Some(wt_sha.as_str()));
        assert!(s1.rust_stale);
        assert_eq!(s1.commits_behind, Some(1));
    }

    #[tokio::test]
    async fn binary_rebuild_and_cargo_version_edit_detect_with_zero_git_calls() {
        let tmp = tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let Some(stamps) = make_real_test_repo(&repo) else {
            return;
        };
        let bin = release_binary_path(&repo);
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        fs::write(&bin, "old-binary").unwrap();
        age_file(&bin, 60);
        age_file(&repo.join("src-tauri/Cargo.toml"), 60);

        let mgr = DeployManager::with_running_exe(stamps, Some(bin.clone()));
        let cfg = IrisConfig::default();

        let s0 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert!(!s0.binary_newer_on_disk);
        assert_eq!(s0.repo_head_version.as_deref(), Some("0.21.0"));
        let c0 = cache_stats(&mgr);

        // Simulate an in-place binary rebuild (fresh mtime) and a Cargo.toml version bump
        // without touching git HEAD.
        fs::write(&bin, "new-binary-contents").unwrap();
        fs::write(
            repo.join("src-tauri/Cargo.toml"),
            "[package]\nname = \"iris\"\nversion = \"0.22.0\"\n",
        )
        .unwrap();

        let s1 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert!(s1.binary_newer_on_disk);
        assert!(s1.app_stale);
        assert_eq!(s1.repo_head_version.as_deref(), Some("0.22.0"));
        let c1 = cache_stats(&mgr);
        assert_eq!(c1.git_calls, c0.git_calls, "binary/Cargo edits must not spawn git");
        assert_eq!(c1.cargo_toml_reads, c0.cargo_toml_reads + 1);
    }

    #[tokio::test]
    async fn plugin_cache_detects_edits_deletes_additions_profiles_and_racy_same_length_writes() {
        let tmp = tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let Some(stamps) = make_real_test_repo(&repo) else {
            return;
        };
        let home = tmp.path().join("hermes-home");
        let alpha = home.join("profiles").join("alpha");
        fs::create_dir_all(&alpha).unwrap();
        fs::write(
            alpha.join("config.yaml"),
            "plugins:\n  enabled:\n    - iris-gateway-bridge\n",
        )
        .unwrap();
        sync_plugin_to_hermes_home(&plugin_source_dir(&repo), &home).unwrap();
        age_tree_files(&repo.join("plugins"), 30);
        age_tree_files(&home, 30);

        let mgr = DeployManager::new(stamps);
        let cfg = config_with_local_home(&home);

        // Initial verified check.
        let s0 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert!(!s0.plugin_stale);
        let r0 = cache_stats(&mgr).plugin_file_reads;

        // Extra cache file in installed dir is ignored and keeps 0 plugin file reads.
        fs::write(installed_plugin_dir(&home).join("extra.pyc"), "bytecode").unwrap();
        let s1 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert!(!s1.plugin_stale);
        assert_eq!(cache_stats(&mgr).plugin_file_reads, r0);

        // Same-length edit to installed plugin file (fresh mtime) flips plugin_stale immediately.
        let dst_init = installed_plugin_dir(&home).join("__init__.py");
        fs::write(&dst_init, "VERSION = 2\n").unwrap();
        let s2 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert!(s2.plugin_stale);

        // Racy-window guard: immediately overwrite back to matching bytes with the SAME length
        // within the same clock tick; must be re-read and detected as clean at once.
        fs::write(&dst_init, "VERSION = 1\n").unwrap();
        let s3 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert!(!s3.plugin_stale);

        // Deleting an installed plugin file flips plugin_stale immediately.
        fs::remove_file(installed_plugin_dir(&alpha).join("plugin.yaml")).unwrap();
        let s4 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert!(s4.plugin_stale);

        // Disabling the profile in config.yaml clears staleness immediately.
        fs::write(
            alpha.join("config.yaml"),
            "plugins:\n  disabled:\n    - iris-gateway-bridge\n",
        )
        .unwrap();
        let s5 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert!(!s5.plugin_stale);

        // Adding a new source plugin file marks root stale immediately.
        fs::write(plugin_source_dir(&repo).join("new_mod.py"), "X = 1\n").unwrap();
        let s6 = mgr.get_status_with_health(&cfg, None, 0).await;
        assert!(s6.plugin_stale);
    }

    #[tokio::test]
    async fn non_git_dir_missing_files_and_standalone_build_degrade_cleanly() {
        let tmp = tempdir().unwrap();

        // Standalone/installed build (repo_dir = None): 0 git calls, 0 file reads.
        let standalone = DeployManager::new(sample_stamps());
        let status = standalone
            .get_status_with_health(&IrisConfig::default(), None, 0)
            .await;
        assert!(!status.repo_available);
        assert_eq!(status.repo_head_sha, None);
        assert_eq!(cache_stats(&standalone), InspectCacheStats::default());

        // Non-git directory and broken .git layouts return None from resolve_git_head_key.
        let plain = tmp.path().join("not-a-repo");
        fs::create_dir_all(&plain).unwrap();
        assert_eq!(resolve_git_head_key(&plain), None);

        fs::write(plain.join(".git"), "gitdir: ./does-not-exist\n").unwrap();
        assert_eq!(resolve_git_head_key(&plain), None);

        fs::remove_file(plain.join(".git")).unwrap();
        fs::create_dir_all(plain.join(".git")).unwrap();
        fs::write(plain.join(".git/HEAD"), "ref: ../escape\n").unwrap();
        assert_eq!(resolve_git_head_key(&plain), None);

        // Missing Cargo.toml and missing plugin dir degrade cleanly without panicking.
        let mut stamps = sample_stamps();
        stamps.repo_dir = Some(plain.clone());
        let mgr = DeployManager::new(stamps);
        let degraded = mgr.get_status_with_health(&IrisConfig::default(), None, 0).await;
        assert!(degraded.repo_available);
        assert_eq!(degraded.repo_head_sha, None);
        assert_eq!(degraded.repo_head_version, None);
        assert!(!degraded.plugin_stale);
    }
}
