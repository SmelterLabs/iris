use crate::config::IrisConfig;
use crate::deploy::DeployManager;
use crate::gateway::GatewayClient;
#[cfg(feature = "desktop")]
use crate::restart_resume;
use crate::restart_resume::RestartResumeContext;
use crate::session_link::SessionLinks;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
#[cfg(feature = "desktop")]
use tauri::AppHandle;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(crate) const GITHUB_REPO: &str = "SmelterLabs/iris";
const GITHUB_API_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    Stable,
    Main,
}

impl UpdateChannel {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("main") => Self::Main,
            _ => Self::Stable,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Main => "main",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub channel: UpdateChannel,
    pub current_version: String,
    pub current_sha: String,
    pub latest_version: Option<String>,
    pub latest_sha: Option<String>,
    pub latest_date: Option<String>,
    pub commits_behind: Option<u32>,
    pub update_available: bool,
    pub can_apply_in_app: bool,
    /// `"up_to_date"`, `"installer"`, `"git_rebuild"`, or `"external_link"`.
    pub mode: String,
    pub release_url: Option<String>,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub repo_available: bool,
    pub gateway_restart_needed: bool,
    pub plugin_changed: bool,
    pub summary: String,
    pub checked_at_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateApplyResult {
    /// `"up_to_date"`, `"rebuilding_app"`, `"installer_launched"`, `"gateway_restarted"`, or `"open_url"`.
    pub action: String,
    pub message: String,
    pub url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    html_url: String,
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubCommit {
    sha: String,
    html_url: Option<String>,
    commit: Option<GitHubCommitInner>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubCommitInner {
    committer: Option<GitHubCommitAuthor>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubCommitAuthor {
    date: Option<String>,
}

/// Parse a `vX.Y.Z` or `X.Y.Z` semver string into `(major, minor, patch)`.
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().strip_prefix('v').or_else(|| raw.trim().strip_prefix('V')).unwrap_or(raw.trim());
    let base = trimmed.split(['-', '+']).next()?.trim();
    let mut parts = base.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

/// True when `latest` has a strictly higher `(major, minor, patch)` than `current`.
pub fn is_newer_version(latest: &str, current: &str) -> bool {
    match (parse_semver(latest), parse_semver(current)) {
        (Some(l), Some(c)) => l > c,
        _ => false,
    }
}

/// Pick the highest semver tag from a list of git tags.
pub fn select_highest_semver_tag(tags: &[String]) -> Option<String> {
    tags.iter()
        .filter_map(|tag| parse_semver(tag).map(|v| (v, tag)))
        .max_by_key(|(v, _)| *v)
        .map(|(_, tag)| tag.clone())
}

fn select_windows_installer_asset(assets: &[GitHubAsset]) -> Option<&GitHubAsset> {
    // Prefer NSIS setup `.exe`, then `.msi`, then any `.exe`.
    assets
        .iter()
        .find(|a| {
            let n = a.name.to_ascii_lowercase();
            n.ends_with("-setup.exe") || n.ends_with("_setup.exe")
        })
        .or_else(|| {
            assets
                .iter()
                .find(|a| a.name.to_ascii_lowercase().ends_with(".msi"))
        })
        .or_else(|| {
            assets
                .iter()
                .find(|a| a.name.to_ascii_lowercase().ends_with(".exe"))
        })
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn short_sha(sha: &str) -> String {
    let trimmed = sha.trim();
    if trimmed.is_empty() || trimmed == "unstamped" {
        return String::new();
    }
    trimmed.chars().take(7).collect()
}

fn run_git(repo_dir: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(repo_dir);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("Failed to run git: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("git {} failed with status {}", args.join(" "), out.status)
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(GITHUB_API_TIMEOUT)
        .user_agent(format!("Iris/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))
}

fn git_plugin_changed_between(repo_dir: &Path, from_ref: &str, to_ref: &str) -> bool {
    if from_ref.is_empty() || from_ref == "unstamped" || to_ref.is_empty() {
        return false;
    }
    let range = format!("{from_ref}..{to_ref}");
    run_git(
        repo_dir,
        &["diff", "--name-only", &range, "--", "plugins/iris-gateway-bridge"],
    )
    .map(|out| !out.trim().is_empty())
    .unwrap_or(false)
}

pub async fn check_for_updates(
    channel: UpdateChannel,
    deploy: &Arc<DeployManager>,
    cfg: &IrisConfig,
    gateway: &Arc<GatewayClient>,
    links: &Arc<SessionLinks>,
    local_active_streams: u32,
) -> Result<UpdateCheckResult, String> {
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let current_sha = deploy.running_build_sha().to_string();
    let repo_dir = deploy.effective_repo_dir();
    let deploy_status = deploy
        .get_status(cfg, gateway, links, local_active_streams)
        .await;
    let base_gateway_needed =
        deploy_status.local_gateway_host_id.is_some() && (deploy_status.plugin_stale || deploy_status.gateway_needs_restart);
    let checked_at_secs = now_epoch_secs();

    match channel {
        UpdateChannel::Stable => {
            check_stable(
                &current_version,
                &current_sha,
                repo_dir.as_deref(),
                deploy_status.plugin_stale,
                base_gateway_needed,
                checked_at_secs,
            )
            .await
        }
        UpdateChannel::Main => {
            check_main(
                &current_version,
                &current_sha,
                repo_dir.as_deref(),
                deploy_status.app_stale,
                deploy_status.plugin_stale,
                base_gateway_needed,
                checked_at_secs,
            )
            .await
        }
    }
}

async fn check_stable(
    current_version: &str,
    current_sha: &str,
    repo_dir: Option<&Path>,
    local_plugin_stale: bool,
    base_gateway_needed: bool,
    checked_at_secs: u64,
) -> Result<UpdateCheckResult, String> {
    let client = build_http_client()?;
    let url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/latest");
    let api_res = client.get(&url).send().await;

    if let Ok(resp) = api_res {
        if resp.status().is_success() {
            if let Ok(release) = resp.json::<GitHubRelease>().await {
                let latest_tag = release.tag_name.trim().to_string();
                let newer = is_newer_version(&latest_tag, current_version);
                let asset = if cfg!(windows) {
                    select_windows_installer_asset(&release.assets)
                } else {
                    None
                };

                let (mode, can_apply_in_app) = if !newer {
                    ("up_to_date".to_string(), false)
                } else if asset.is_some() {
                    ("installer".to_string(), true)
                } else if repo_dir.is_some() {
                    ("git_rebuild".to_string(), true)
                } else {
                    ("external_link".to_string(), false)
                };

                let summary = if newer {
                    format!("{latest_tag} is available (currently v{current_version}).")
                } else {
                    format!("Up to date on v{current_version}.")
                };

                return Ok(UpdateCheckResult {
                    channel: UpdateChannel::Stable,
                    current_version: current_version.to_string(),
                    current_sha: current_sha.to_string(),
                    latest_version: Some(latest_tag),
                    latest_sha: None,
                    latest_date: release.published_at,
                    commits_behind: None,
                    update_available: newer,
                    can_apply_in_app,
                    mode,
                    release_url: Some(release.html_url),
                    asset_name: asset.map(|a| a.name.clone()),
                    asset_url: asset.map(|a| a.browser_download_url.clone()),
                    repo_available: repo_dir.is_some(),
                    gateway_restart_needed: newer && base_gateway_needed,
                    plugin_changed: local_plugin_stale,
                    summary,
                    checked_at_secs,
                });
            }
        }
    }

    // Fallback when GitHub Releases API is unreachable (offline or private repo) and we have a git checkout.
    if let Some(dir) = repo_dir {
        let dir_owned = dir.to_path_buf();
        let current_sha_owned = current_sha.to_string();
        let git_check = tokio::task::spawn_blocking(move || {
            let _ = run_git(&dir_owned, &["fetch", "origin", "--tags"]);
            let tags_raw = run_git(&dir_owned, &["tag", "--list", "v*"]).unwrap_or_default();
            let tags: Vec<String> = tags_raw
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            let highest = select_highest_semver_tag(&tags);
            let (tag_sha, tag_date, plugin_changed) = if let Some(ref tag) = highest {
                let sha = run_git(&dir_owned, &["rev-list", "-n", "1", tag]).ok();
                let date = run_git(&dir_owned, &["show", "-s", "--format=%cI", tag]).ok();
                let p_changed = git_plugin_changed_between(&dir_owned, &current_sha_owned, tag);
                (sha, date, p_changed)
            } else {
                (None, None, false)
            };
            (highest, tag_sha, tag_date, plugin_changed)
        })
        .await
        .map_err(|e| format!("Update check failed: {e}"))?;

        let (highest_tag, tag_sha, tag_date, git_plugin_changed) = git_check;
        let newer = highest_tag
            .as_deref()
            .map(|t| is_newer_version(t, current_version))
            .unwrap_or(false);
        let plugin_changed = local_plugin_stale || git_plugin_changed;

        let summary = match (&highest_tag, newer) {
            (Some(tag), true) => format!("{tag} is available (currently v{current_version})."),
            (Some(tag), false) => format!("Up to date on {tag}."),
            (None, _) => format!("Up to date on v{current_version} (no release tags found yet)."),
        };

        return Ok(UpdateCheckResult {
            channel: UpdateChannel::Stable,
            current_version: current_version.to_string(),
            current_sha: current_sha.to_string(),
            latest_version: highest_tag.clone(),
            latest_sha: tag_sha,
            latest_date: tag_date,
            commits_behind: None,
            update_available: newer,
            can_apply_in_app: newer,
            mode: if newer {
                "git_rebuild".to_string()
            } else {
                "up_to_date".to_string()
            },
            release_url: Some(format!("https://github.com/{GITHUB_REPO}/releases")),
            asset_name: None,
            asset_url: None,
            repo_available: true,
            gateway_restart_needed: (newer && plugin_changed) || base_gateway_needed,
            plugin_changed,
            summary,
            checked_at_secs,
        });
    }

    Err("Could not reach GitHub Releases to check for updates.".to_string())
}

// A release tag can arrive after the commit it names, even when main hasn't moved.
fn fetch_main(repo_dir: &Path) -> Result<String, String> {
    run_git(repo_dir, &["fetch", "--tags", "origin", "main"])
}

async fn check_main(
    current_version: &str,
    current_sha: &str,
    repo_dir: Option<&Path>,
    local_app_stale: bool,
    local_plugin_stale: bool,
    base_gateway_needed: bool,
    checked_at_secs: u64,
) -> Result<UpdateCheckResult, String> {
    if let Some(dir) = repo_dir {
        let dir_owned = dir.to_path_buf();
        let current_sha_owned = current_sha.to_string();
        let git_info = tokio::task::spawn_blocking(move || {
            let _ = fetch_main(&dir_owned);
            let target_ref = if run_git(&dir_owned, &["rev-parse", "--verify", "origin/main"]).is_ok() {
                "origin/main"
            } else {
                "HEAD"
            };
            let target_sha = run_git(&dir_owned, &["rev-parse", target_ref]).ok();
            let target_date = run_git(&dir_owned, &["show", "-s", "--format=%cI", target_ref]).ok();
            let commits_behind = if !current_sha_owned.is_empty() && current_sha_owned != "unstamped" {
                let range = format!("{current_sha_owned}..{target_ref}");
                run_git(&dir_owned, &["rev-list", "--count", &range])
                    .ok()
                    .and_then(|s| s.parse::<u32>().ok())
            } else {
                None
            };
            let plugin_changed = if commits_behind == Some(0) {
                false
            } else {
                git_plugin_changed_between(&dir_owned, &current_sha_owned, target_ref)
            };
            (target_sha, target_date, commits_behind, plugin_changed)
        })
        .await
        .map_err(|e| format!("Main branch check failed: {e}"))?;

        let (target_sha, target_date, commits_behind, git_plugin_changed) = git_info;
        let sha_differs = match (&target_sha, short_sha(current_sha).as_str()) {
            (Some(t), cur) if !cur.is_empty() => !t.starts_with(cur) && !current_sha.starts_with(t),
            _ => false,
        };
        // Only fall back to raw SHA mismatch when git could not count commits (e.g. shallow clone
        // or an unstamped build). When `commits_behind == Some(0)`, the running build already
        // contains `target_ref`, so a different SHA means the build is ahead of main.
        let target_has_newer_commits = match commits_behind {
            Some(c) => c > 0,
            None => sha_differs,
        };
        let update_available =
            local_app_stale || target_has_newer_commits || local_plugin_stale;
        let plugin_changed = local_plugin_stale || git_plugin_changed;
        let gateway_restart_needed = plugin_changed || base_gateway_needed;
        let target_short = target_sha.as_deref().map(short_sha).filter(|s| !s.is_empty());

        let summary = if !update_available {
            format!(
                "Up to date with main{}.",
                target_short
                    .as_deref()
                    .map(|s| format!(" ({s})"))
                    .unwrap_or_default()
            )
        } else if let Some(count) = commits_behind.filter(|c| *c > 0) {
            format!(
                "{count} new commit{} on main{}.",
                if count == 1 { "" } else { "s" },
                target_short
                    .as_deref()
                    .map(|s| format!(" ({s})"))
                    .unwrap_or_default()
            )
        } else if local_plugin_stale && !local_app_stale && !target_has_newer_commits {
            "Gateway plugin (iris-gateway-bridge) has updates ready to sync.".to_string()
        } else {
            format!(
                "Newer main build available{}.",
                target_short
                    .as_deref()
                    .map(|s| format!(" ({s})"))
                    .unwrap_or_default()
            )
        };

        return Ok(UpdateCheckResult {
            channel: UpdateChannel::Main,
            current_version: current_version.to_string(),
            current_sha: current_sha.to_string(),
            latest_version: target_short,
            latest_sha: target_sha,
            latest_date: target_date,
            commits_behind,
            update_available,
            can_apply_in_app: update_available,
            mode: if update_available {
                "git_rebuild".to_string()
            } else {
                "up_to_date".to_string()
            },
            release_url: Some(format!("https://github.com/{GITHUB_REPO}/commits/main")),
            asset_name: None,
            asset_url: None,
            repo_available: true,
            gateway_restart_needed,
            plugin_changed,
            summary,
            checked_at_secs,
        });
    }

    // Standalone binary without local git checkout: query GitHub Commits API for `main`.
    let client = build_http_client()?;
    let url = format!("https://api.github.com/repos/{GITHUB_REPO}/commits/main");
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("Could not reach GitHub to check main: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "GitHub returned HTTP {} while checking main.",
            resp.status().as_u16()
        ));
    }
    let commit = resp
        .json::<GitHubCommit>()
        .await
        .map_err(|e| format!("Invalid GitHub commit response: {e}"))?;
    let latest_short = short_sha(&commit.sha);
    let cur_short = short_sha(current_sha);
    let update_available = !cur_short.is_empty() && !commit.sha.starts_with(&cur_short);
    let summary = if update_available {
        format!(
            "main is at {latest_short} (running {cur_short}). Updating directly from main requires a local git checkout."
        )
    } else {
        format!("Up to date with main ({latest_short}).")
    };

    Ok(UpdateCheckResult {
        channel: UpdateChannel::Main,
        current_version: current_version.to_string(),
        current_sha: current_sha.to_string(),
        latest_version: Some(latest_short),
        latest_sha: Some(commit.sha),
        latest_date: commit.commit.and_then(|c| c.committer).and_then(|a| a.date),
        commits_behind: None,
        update_available,
        can_apply_in_app: false,
        mode: if update_available {
            "external_link".to_string()
        } else {
            "up_to_date".to_string()
        },
        release_url: commit
            .html_url
            .or_else(|| Some(format!("https://github.com/{GITHUB_REPO}/commits/main"))),
        asset_name: None,
        asset_url: None,
        repo_available: false,
        gateway_restart_needed: false,
        plugin_changed: false,
        summary,
        checked_at_secs,
    })
}

#[cfg(feature = "desktop")]
pub async fn apply_update(
    app: AppHandle,
    channel: UpdateChannel,
    deploy: &Arc<DeployManager>,
    cfg: &IrisConfig,
    gateway: &Arc<GatewayClient>,
    links: &Arc<SessionLinks>,
    local_active_streams: u32,
    resume_ctx: &RestartResumeContext,
) -> Result<UpdateApplyResult, String> {
    let check = check_for_updates(channel, deploy, cfg, gateway, links, local_active_streams).await?;
    if !check.update_available {
        return Ok(UpdateApplyResult {
            action: "up_to_date".to_string(),
            message: check.summary,
            url: None,
        });
    }

    // 1. Standalone Windows installer download + launch (Stable channel).
    if check.mode == "installer" {
        if let (Some(asset_url), Some(asset_name)) = (check.asset_url.clone(), check.asset_name.clone()) {
            let installer_path = download_installer(&asset_url, &asset_name).await?;
            let _ = restart_resume::capture_before_restart(resume_ctx, false, None).await;
            launch_installer_and_exit(app, installer_path)?;
            return Ok(UpdateApplyResult {
                action: "installer_launched".to_string(),
                message: format!("Downloaded {asset_name}. Launching installer and closing Iris…"),
                url: None,
            });
        }
    }

    // 2. Git checkout update + rebuild + relaunch (Main or Stable tag).
    if check.mode == "git_rebuild" {
        let repo_dir = deploy
            .effective_repo_dir()
            .ok_or_else(|| "Local source checkout is not available.".to_string())?;
        let deploy_status = deploy
            .get_status(cfg, gateway, links, local_active_streams)
            .await;

        // If only the local gateway plugin changed (and the app binary itself is already current),
        // sync the plugin and restart the local gateway directly.
        if channel == UpdateChannel::Main
            && !deploy_status.app_stale
            && check.commits_behind.unwrap_or(0) == 0
            && check.plugin_changed
            && deploy_status.local_gateway_host_id.is_some()
        {
            let res = deploy
                .restart_local_gateway(cfg, gateway, links, Some(resume_ctx.clone()))
                .await?;
            return Ok(UpdateApplyResult {
                action: "gateway_restarted".to_string(),
                message: res.message,
                url: None,
            });
        }

        let target_tag = if channel == UpdateChannel::Stable {
            check.latest_version.clone()
        } else {
            None
        };

        let prep_dir = repo_dir.clone();
        tokio::task::spawn_blocking(move || prepare_git_checkout(&prep_dir, channel, target_tag.as_deref()))
            .await
            .map_err(|e| format!("Git update task failed: {e}"))??;

        // If this update also changes `iris-gateway-bridge` (or the local plugin is stale)
        // and a local gateway host is configured, sync the plugin and restart the local
        // gateway automatically so the user does not have to do it as a separate step.
        if (check.plugin_changed || deploy_status.plugin_stale)
            && deploy_status.local_gateway_host_id.is_some()
        {
            let _ = deploy
                .restart_local_gateway(cfg, gateway, links, Some(resume_ctx.clone()))
                .await;
        }

        let stage = match (channel, check.latest_version.as_deref()) {
            (UpdateChannel::Stable, Some(tag)) => format!("Building Iris {tag}…"),
            (UpdateChannel::Main, Some(sha)) => format!("Building Iris main ({sha})…"),
            _ => "Building Iris update…".to_string(),
        };

        let res = deploy
            .start_background_rebuild(app, repo_dir, &stage, Some(resume_ctx.clone()))
            .await?;
        return Ok(UpdateApplyResult {
            action: res.action,
            message: res.message,
            url: None,
        });
    }

    // 3. External link fallback.
    if let Some(url) = check.release_url {
        return Ok(UpdateApplyResult {
            action: "open_url".to_string(),
            message: "Open GitHub to download this update.".to_string(),
            url: Some(url),
        });
    }

    Err("No update method is available for this installation.".to_string())
}

#[cfg(feature = "web")]
pub async fn apply_web_update(
    channel: UpdateChannel,
    deploy: &Arc<DeployManager>,
    cfg: &IrisConfig,
    gateway: &Arc<GatewayClient>,
    links: &Arc<SessionLinks>,
    local_active_streams: u32,
    resume_ctx: &RestartResumeContext,
) -> Result<UpdateApplyResult, String> {
    let check = check_for_updates(channel, deploy, cfg, gateway, links, local_active_streams).await?;
    if !check.update_available {
        return Ok(UpdateApplyResult {
            action: "up_to_date".to_string(),
            message: check.summary,
            url: None,
        });
    }

    if let Some(repo_dir) = deploy.effective_repo_dir() {
        let target_tag = if channel == UpdateChannel::Stable {
            check.latest_version.clone()
        } else {
            None
        };
        let repo_for_git = repo_dir.clone();
        tokio::task::spawn_blocking(move || {
            prepare_git_checkout(&repo_for_git, channel, target_tag.as_deref())
        })
        .await
        .map_err(|e| format!("Git update task failed: {e}"))??;

        let plugin_changed = deploy
            .get_status(cfg, gateway, links, local_active_streams)
            .await
            .plugin_stale;
        let mut gateway_note = String::new();
        if check.gateway_restart_needed || plugin_changed {
            match deploy
                .restart_local_gateway(cfg, gateway, links, Some(resume_ctx.clone()))
                .await
            {
                Ok(gw) => {
                    gateway_note = format!(" {}", gw.message);
                }
                Err(err) => {
                    gateway_note = format!(" (Local gateway restart skipped: {err})");
                }
            }
        }

        let stage = match channel {
            UpdateChannel::Main => "Updating iris-web to latest main…".to_string(),
            UpdateChannel::Stable => format!(
                "Updating iris-web to {}…",
                check.latest_version.as_deref().unwrap_or("latest")
            ),
        };
        let res = deploy
            .start_web_background_rebuild(repo_dir, &stage, Some(resume_ctx.clone()))
            .await?;
        return Ok(UpdateApplyResult {
            action: res.action,
            message: format!("{}{gateway_note}", res.message),
            url: None,
        });
    }

    if let Some(url) = check.release_url {
        return Ok(UpdateApplyResult {
            action: "open_url".to_string(),
            message: "Open GitHub to view this update.".to_string(),
            url: Some(url),
        });
    }

    Err("No git checkout is available to rebuild iris-web on this server.".to_string())
}

fn prepare_git_checkout(
    repo_dir: &Path,
    channel: UpdateChannel,
    target_tag: Option<&str>,
) -> Result<(), String> {
    let dirty = run_git(repo_dir, &["status", "--porcelain"])?;
    match channel {
        UpdateChannel::Main => {
            let _ = fetch_main(repo_dir);
            let head = run_git(repo_dir, &["rev-parse", "HEAD"]).unwrap_or_default();
            let origin_main = run_git(repo_dir, &["rev-parse", "origin/main"]).unwrap_or_default();
            if !origin_main.is_empty() && head != origin_main {
                if !dirty.is_empty() {
                    return Err(
                        "Uncommitted changes in the Iris checkout. Commit or stash them before pulling main."
                            .to_string(),
                    );
                }
                let branch = run_git(repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"])
                    .unwrap_or_default();
                if branch != "main" {
                    run_git(repo_dir, &["checkout", "main"])?;
                }
                // Tags were requested above. A conflicting tag must not block the fast-forward.
                run_git(repo_dir, &["pull", "--ff-only", "origin", "main"])?;
            }
            Ok(())
        }
        UpdateChannel::Stable => {
            let tag = target_tag.ok_or_else(|| "No release tag found to update to.".to_string())?;
            if !dirty.is_empty() {
                return Err(format!(
                    "Uncommitted changes in the Iris checkout. Commit or stash them before checking out {tag}."
                ));
            }
            let _ = run_git(repo_dir, &["fetch", "origin", "--tags"]);
            run_git(repo_dir, &["checkout", tag])?;
            Ok(())
        }
    }
}

async fn download_installer(asset_url: &str, asset_name: &str) -> Result<PathBuf, String> {
    if !asset_url.starts_with("https://") {
        return Err("Refused non-HTTPS update download URL.".to_string());
    }
    let clean_name: String = asset_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if clean_name.is_empty() {
        return Err("Invalid update installer filename.".to_string());
    }

    let dir = std::env::temp_dir().join("iris-updates");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create temporary update folder: {e}"))?;
    let dest = dir.join(&clean_name);

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .user_agent(format!("Iris/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("Failed to create download client: {e}"))?;

    let resp = client
        .get(asset_url)
        .send()
        .await
        .map_err(|e| format!("Failed to download installer: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Installer download failed with HTTP {}.",
            resp.status().as_u16()
        ));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read installer download: {e}"))?;
    if bytes.is_empty() {
        return Err("Downloaded installer file was empty.".to_string());
    }
    std::fs::write(&dest, &bytes)
        .map_err(|e| format!("Failed to save installer to {}: {e}", dest.display()))?;
    Ok(dest)
}

#[cfg(feature = "desktop")]
fn launch_installer_and_exit(app: AppHandle, installer_path: PathBuf) -> Result<(), String> {
    #[cfg(windows)]
    {
        let ext = installer_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        let mut cmd = if ext == "msi" {
            let mut c = Command::new("msiexec");
            c.arg("/i").arg(&installer_path);
            c
        } else {
            Command::new(&installer_path)
        };
        cmd.spawn()
            .map_err(|e| format!("Failed to launch installer {}: {e}", installer_path.display()))?;
    }
    #[cfg(not(windows))]
    {
        let _ = installer_path;
        return Err("In-app installer launch is currently supported on Windows only.".to_string());
    }

    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(350));
        app.exit(0);
    });
    Ok(())
}

/// Open an `https://` URL in the user's default browser.
pub fn open_https_url(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") {
        return Err("Only https:// links can be opened.".to_string());
    }
    #[cfg(windows)]
    {
        Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::build_git::release_distance;

    fn test_repo() -> tempfile::TempDir {
        let repo = tempfile::tempdir().unwrap();
        let dir = repo.path();
        run_git(dir, &["init", "-b", "main"]).unwrap();
        run_git(dir, &["config", "user.name", "Test"]).unwrap();
        run_git(dir, &["config", "user.email", "test@example.invalid"]).unwrap();
        run_git(dir, &["config", "commit.gpgSign", "false"]).unwrap();
        run_git(dir, &["commit", "--allow-empty", "-m", "Release"]).unwrap();
        repo
    }

    #[tokio::test]
    async fn main_check_and_rebuild_fetch_release_tags_even_on_an_unchanged_branch() {
        let origin = test_repo();
        let dir = origin.path();
        let tag = format!("v{}", env!("CARGO_PKG_VERSION"));
        run_git(dir, &["tag", "-a", &tag, "-m", "Release"]).unwrap();
        assert_eq!(release_distance(dir), Some((tag.clone(), 0)));
        run_git(dir, &["commit", "--allow-empty", "-m", "Next"]).unwrap();
        let head = run_git(dir, &["rev-parse", "HEAD"]).unwrap();

        // Disable implicit tag following so both paths must request tags explicitly.
        let checkout = tempfile::tempdir().unwrap();
        let copy = checkout.path();
        run_git(copy, &["clone", "--no-tags", dir.to_str().unwrap(), "."]).unwrap();
        assert_eq!(release_distance(copy), None);
        check_main(env!("CARGO_PKG_VERSION"), &head, Some(copy), false, false, false, 0)
            .await
            .unwrap();
        assert_eq!(release_distance(copy), Some((tag.clone(), 1)));

        run_git(copy, &["tag", "-d", &tag]).unwrap();
        prepare_git_checkout(copy, UpdateChannel::Main, None).unwrap();
        assert_eq!(release_distance(copy), Some((tag, 1)));
    }

    #[test]
    fn main_fast_forwards_without_overwriting_a_conflicting_tag() {
        let origin = test_repo();
        let dir = origin.path();
        run_git(dir, &["tag", "v0.1.0"]).unwrap();
        let checkout = tempfile::tempdir().unwrap();
        let copy = checkout.path();
        run_git(copy, &["clone", dir.to_str().unwrap(), "."]).unwrap();
        let original = run_git(copy, &["rev-parse", "v0.1.0"]).unwrap();

        run_git(dir, &["commit", "--allow-empty", "-m", "Next"]).unwrap();
        run_git(dir, &["tag", "-f", "v0.1.0"]).unwrap();
        let target = run_git(dir, &["rev-parse", "HEAD"]).unwrap();

        prepare_git_checkout(copy, UpdateChannel::Main, None).unwrap();
        assert_eq!(run_git(copy, &["rev-parse", "HEAD"]).unwrap(), target);
        assert_eq!(run_git(copy, &["rev-parse", "v0.1.0"]).unwrap(), original);
    }

    #[test]
    fn build_ignores_other_versions_and_a_release_on_a_divergent_branch() {
        let repo = test_repo();
        let dir = repo.path();
        run_git(dir, &["tag", "v0.0.1"]).unwrap();
        run_git(dir, &["checkout", "-b", "release"]).unwrap();
        run_git(dir, &["commit", "--allow-empty", "-m", "Release only"]).unwrap();
        run_git(dir, &["checkout", "main"]).unwrap();
        run_git(dir, &["commit", "--allow-empty", "-m", "Main only"]).unwrap();
        assert_eq!(release_distance(dir), None);
        let tag = format!("v{}", env!("CARGO_PKG_VERSION"));
        run_git(dir, &["tag", &tag, "release"]).unwrap();
        assert_eq!(release_distance(dir), None);
    }

    #[test]
    fn parses_semver_variants() {
        assert_eq!(parse_semver("v0.1.0"), Some((0, 1, 0)));
        assert_eq!(parse_semver("0.2.3"), Some((0, 2, 3)));
        assert_eq!(parse_semver("v1.4.0-rc.1"), Some((1, 4, 0)));
        assert_eq!(parse_semver("V2.0"), Some((2, 0, 0)));
        assert_eq!(parse_semver("not-a-version"), None);
    }

    #[test]
    fn compares_versions_cleanly() {
        assert!(is_newer_version("v0.2.0", "0.1.0"));
        assert!(is_newer_version("v0.1.1", "v0.1.0"));
        assert!(is_newer_version("1.0.0", "0.9.9"));
        assert!(!is_newer_version("v0.1.0", "0.1.0"));
        assert!(!is_newer_version("v0.0.9", "0.1.0"));
    }

    #[test]
    fn selects_highest_semver_tag() {
        let tags = vec![
            "v0.1.0".to_string(),
            "v0.10.0".to_string(),
            "v0.2.0".to_string(),
            "notes".to_string(),
        ];
        assert_eq!(select_highest_semver_tag(&tags), Some("v0.10.0".to_string()));
        assert_eq!(select_highest_semver_tag(&[]), None);
    }

    #[test]
    fn prefers_nsis_setup_exe_over_msi() {
        let assets = vec![
            GitHubAsset {
                name: "Iris_0.2.0_x64_en-US.msi".to_string(),
                browser_download_url: "https://example.com/iris.msi".to_string(),
            },
            GitHubAsset {
                name: "Iris_0.2.0_x64-setup.exe".to_string(),
                browser_download_url: "https://example.com/iris-setup.exe".to_string(),
            },
        ];
        let picked = select_windows_installer_asset(&assets).unwrap();
        assert_eq!(picked.name, "Iris_0.2.0_x64-setup.exe");
    }

    #[test]
    fn channel_defaults_to_stable() {
        assert_eq!(UpdateChannel::parse(None), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::parse(Some("")), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::parse(Some("stable")), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::parse(Some("unknown")), UpdateChannel::Stable);
        assert_eq!(UpdateChannel::parse(Some("main")), UpdateChannel::Main);
        assert_eq!(UpdateChannel::parse(Some("MAIN")), UpdateChannel::Main);
    }

    #[tokio::test]
    async fn main_check_reports_up_to_date_when_build_is_ahead_of_origin_main() {
        let origin = test_repo();
        let checkout = tempfile::tempdir().unwrap();
        let copy = checkout.path();
        run_git(copy, &["clone", origin.path().to_str().unwrap(), "."]).unwrap();

        // Add a local commit ahead of origin/main that also touches the gateway plugin.
        run_git(copy, &["config", "user.name", "Test"]).unwrap();
        run_git(copy, &["config", "user.email", "test@example.invalid"]).unwrap();
        run_git(copy, &["config", "commit.gpgSign", "false"]).unwrap();
        let plugin_dir = copy.join("plugins").join("iris-gateway-bridge");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(plugin_dir.join("__init__.py"), "VERSION = 99\n").unwrap();
        run_git(copy, &["add", "plugins/iris-gateway-bridge/__init__.py"]).unwrap();
        run_git(copy, &["commit", "-m", "Ahead of origin/main"]).unwrap();
        let ahead_sha = run_git(copy, &["rev-parse", "--short=12", "HEAD"]).unwrap();

        let result = check_main(
            "0.3.5",
            &ahead_sha,
            Some(copy),
            false,
            false,
            false,
            1,
        )
        .await
        .unwrap();

        assert_eq!(result.commits_behind, Some(0));
        assert!(!result.update_available);
        assert!(!result.plugin_changed);
        assert_eq!(result.mode, "up_to_date");
    }

    #[test]
    fn open_https_url_rejects_non_https() {
        assert!(open_https_url("http://example.com").is_err());
        assert!(open_https_url("file:///C:/Windows/System32").is_err());
    }
}
