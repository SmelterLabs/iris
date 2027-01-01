use crate::bridge_plugin::{compute_code_fingerprint_from_entries, parse_plugin_yaml_version};
use crate::bridge_update::{handoff_companion_gateway_updates, CompanionUpdateBatchStore};
use crate::config::IrisConfig;
use crate::deploy::DeployManager;
use crate::gateway::GatewayClient;
#[cfg(feature = "desktop")]
use crate::restart_resume;
use crate::restart_resume::RestartResumeContext;
use crate::session_link::SessionLinks;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_sha256: Option<String>,
    pub repo_available: bool,
    pub gateway_restart_needed: bool,
    pub plugin_changed: bool,
    /// Bridge plugin version carried by the update target, when known beforehand.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_plugin_version: Option<String>,
    /// Bridge plugin code fingerprint carried by the update target, when known beforehand.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_plugin_fingerprint: Option<String>,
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
    #[serde(default)]
    digest: Option<String>,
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

/// Parse a SHA-256 hex digest from GitHub's `asset.digest` (`sha256:<hex>`) or a `.sha256`
/// checksum file (`<hex>  <filename>`). Returns normalized lowercase 64-char hex or `None`.
fn parse_sha256_digest(raw: &str) -> Option<String> {
    let first = raw.split_whitespace().next()?.trim();
    let hex = first
        .strip_prefix("sha256:")
        .or_else(|| first.strip_prefix("SHA256:"))
        .unwrap_or(first);
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(hex.to_ascii_lowercase())
}

/// Ensure installer downloads come only over HTTPS from official GitHub hosts.
fn validate_github_download_url(raw_url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(raw_url)
        .map_err(|_| "Refused malformed update download URL.".to_string())?;
    if parsed.scheme() != "https" {
        return Err("Refused non-HTTPS update download URL.".to_string());
    }
    let host = parsed
        .host_str()
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let allowed = host == "github.com"
        || host.ends_with(".github.com")
        || host.ends_with(".githubusercontent.com");
    if !allowed {
        return Err(format!(
            "Refused update download from untrusted host '{host}'."
        ));
    }
    Ok(())
}

/// Verify downloaded installer bytes against an expected lowercase 64-char SHA-256 hex digest.
#[allow(dead_code)]
fn verify_installer_sha256(bytes: &[u8], expected_raw: &str) -> Result<(), String> {
    let expected = parse_sha256_digest(expected_raw)
        .ok_or_else(|| "Missing or invalid SHA-256 digest for installer verification.".to_string())?;
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut actual = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(actual, "{byte:02x}");
    }
    if actual != expected {
        return Err(format!(
            "Installer SHA-256 verification failed (expected {expected}, got {actual}). The downloaded file was not launched."
        ));
    }
    Ok(())
}

async fn resolve_installer_sha256(
    client: &reqwest::Client,
    assets: &[GitHubAsset],
    installer: &GitHubAsset,
) -> Option<String> {
    if let Some(hex) = installer.digest.as_deref().and_then(parse_sha256_digest) {
        return Some(hex);
    }
    // Fallback: companion `<installer>.sha256` release asset if published alongside the installer.
    let expected_name = format!("{}.sha256", installer.name.to_ascii_lowercase());
    let checksum_asset = assets
        .iter()
        .find(|a| a.name.to_ascii_lowercase() == expected_name)?;
    if validate_github_download_url(&checksum_asset.browser_download_url).is_err() {
        return None;
    }
    let resp = client
        .get(&checksum_asset.browser_download_url)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let text = resp.text().await.ok()?;
    parse_sha256_digest(&text)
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

/// Read the raw bytes of a file at `<git_ref>:<rel_path>` without modifying the checkout.
fn run_git_bytes(repo_dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(repo_dir);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(out.stdout)
}

/// Read the bridge plugin version and code fingerprint from a git ref (`origin/main`, a tag, etc.).
fn git_target_plugin_info(repo_dir: &Path, target_ref: &str) -> (Option<String>, Option<String>) {
    if target_ref.trim().is_empty() {
        return (None, None);
    }
    let yaml_spec = format!("{target_ref}:plugins/iris-gateway-bridge/plugin.yaml");
    let version = run_git(repo_dir, &["show", &yaml_spec])
        .ok()
        .and_then(|text| parse_plugin_yaml_version(&text));

    let tree_spec = format!("{target_ref}:plugins/iris-gateway-bridge");
    let names_raw = match run_git(repo_dir, &["ls-tree", "--name-only", &tree_spec]) {
        Ok(s) => s,
        Err(_) => return (version, None),
    };
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    for line in names_raw.lines() {
        let name = line.trim();
        if name.is_empty() || name.starts_with('.') || !name.ends_with(".py") {
            continue;
        }
        let spec = format!("{target_ref}:plugins/iris-gateway-bridge/{name}");
        let Some(bytes) = run_git_bytes(repo_dir, &["show", &spec]) else {
            return (version, None);
        };
        entries.push((name.to_string(), bytes));
    }
    let fingerprint = compute_code_fingerprint_from_entries(&entries);
    (version, fingerprint)
}

/// Best-effort lookup of the target bridge plugin version for a published GitHub release tag.
/// Returns `None` if unavailable; callers then offer the gateway and let it decide.
async fn fetch_stable_target_plugin_version(client: &reqwest::Client, tag: &str) -> Option<String> {
    let trimmed = tag.trim();
    if trimmed.is_empty()
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'))
    {
        return None;
    }
    let url = format!(
        "https://raw.githubusercontent.com/{GITHUB_REPO}/{trimmed}/plugins/iris-gateway-bridge/plugin.yaml"
    );
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(4))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let text = resp.text().await.ok()?;
    parse_plugin_yaml_version(&text)
}

/// Best-effort lookup of the actual bridge plugin version a gateway will install for `channel`.
/// Never substitutes the locally bundled version when the remote target cannot be queried.
pub(crate) async fn resolve_target_plugin_version_for_channel(
    channel: UpdateChannel,
    repo_dir: Option<&Path>,
) -> Option<String> {
    match channel {
        UpdateChannel::Main => {
            if let Some(dir) = repo_dir {
                let dir_owned = dir.to_path_buf();
                let local_ver = tokio::task::spawn_blocking(move || {
                    let target_ref =
                        if run_git(&dir_owned, &["rev-parse", "--verify", "origin/main"]).is_ok() {
                            "origin/main"
                        } else {
                            "HEAD"
                        };
                    git_target_plugin_info(&dir_owned, target_ref).0
                })
                .await
                .ok()
                .flatten();
                if local_ver.is_some() {
                    return local_ver;
                }
            }
            let client = build_http_client().ok()?;
            let url = format!(
                "https://raw.githubusercontent.com/{GITHUB_REPO}/main/plugins/iris-gateway-bridge/plugin.yaml"
            );
            let resp = client
                .get(&url)
                .timeout(Duration::from_secs(3))
                .send()
                .await
                .ok()?;
            if !resp.status().is_success() {
                return None;
            }
            let text = resp.text().await.ok()?;
            parse_plugin_yaml_version(&text)
        }
        UpdateChannel::Stable => {
            let client = build_http_client().ok()?;
            let url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/latest");
            let resp = client
                .get(&url)
                .timeout(Duration::from_secs(3))
                .send()
                .await
                .ok()?;
            if !resp.status().is_success() {
                return None;
            }
            let release = resp.json::<GitHubRelease>().await.ok()?;
            let tag = release.tag_name.trim();
            if tag.is_empty() {
                return None;
            }
            fetch_stable_target_plugin_version(&client, tag).await
        }
    }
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

                let (target_plugin_version, target_plugin_fingerprint) = if newer {
                    if let Some(dir) = repo_dir {
                        let dir_owned = dir.to_path_buf();
                        let tag_owned = latest_tag.clone();
                        let local_info = tokio::task::spawn_blocking(move || {
                            git_target_plugin_info(&dir_owned, &tag_owned)
                        })
                        .await
                        .ok()
                        .unwrap_or((None, None));
                        if local_info.0.is_some() {
                            local_info
                        } else {
                            (
                                fetch_stable_target_plugin_version(&client, &latest_tag).await,
                                None,
                            )
                        }
                    } else {
                        (
                            fetch_stable_target_plugin_version(&client, &latest_tag).await,
                            None,
                        )
                    }
                } else {
                    (None, None)
                };

                let asset_sha256 = match (newer, asset) {
                    (true, Some(installer)) => {
                        resolve_installer_sha256(&client, &release.assets, installer).await
                    }
                    _ => None,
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
                    asset_sha256,
                    repo_available: repo_dir.is_some(),
                    gateway_restart_needed: newer && base_gateway_needed,
                    plugin_changed: local_plugin_stale,
                    target_plugin_version,
                    target_plugin_fingerprint,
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
            let (tag_sha, tag_date, plugin_changed, target_ver, target_fp) = if let Some(ref tag) = highest {
                let sha = run_git(&dir_owned, &["rev-list", "-n", "1", tag]).ok();
                let date = run_git(&dir_owned, &["show", "-s", "--format=%cI", tag]).ok();
                let p_changed = git_plugin_changed_between(&dir_owned, &current_sha_owned, tag);
                let (t_ver, t_fp) = git_target_plugin_info(&dir_owned, tag);
                (sha, date, p_changed, t_ver, t_fp)
            } else {
                (None, None, false, None, None)
            };
            (highest, tag_sha, tag_date, plugin_changed, target_ver, target_fp)
        })
        .await
        .map_err(|e| format!("Update check failed: {e}"))?;

        let (highest_tag, tag_sha, tag_date, git_plugin_changed, target_plugin_version, target_plugin_fingerprint) = git_check;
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
            asset_sha256: None,
            repo_available: true,
            gateway_restart_needed: (newer && plugin_changed) || base_gateway_needed,
            plugin_changed,
            target_plugin_version,
            target_plugin_fingerprint,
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
            let (target_ver, target_fp) = git_target_plugin_info(&dir_owned, target_ref);
            (target_sha, target_date, commits_behind, plugin_changed, target_ver, target_fp)
        })
        .await
        .map_err(|e| format!("Main branch check failed: {e}"))?;

        let (
            target_sha,
            target_date,
            commits_behind,
            git_plugin_changed,
            target_plugin_version,
            target_plugin_fingerprint,
        ) = git_info;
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
            asset_sha256: None,
            repo_available: true,
            gateway_restart_needed,
            plugin_changed,
            target_plugin_version,
            target_plugin_fingerprint,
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
        asset_sha256: None,
        repo_available: false,
        gateway_restart_needed: false,
        plugin_changed: false,
        target_plugin_version: None,
        target_plugin_fingerprint: None,
        summary,
        checked_at_secs,
    })
}

#[cfg(any(feature = "desktop", feature = "web"))]
async fn restart_local_gateway_for_update(
    deploy: &Arc<DeployManager>,
    cfg: &IrisConfig,
    gateway: &Arc<GatewayClient>,
    links: &Arc<SessionLinks>,
    resume_ctx: Option<&RestartResumeContext>,
) -> (String, Option<String>) {
    match deploy
        .restart_local_gateway(cfg, None, gateway, links, resume_ctx.cloned())
        .await
    {
        Ok(gw) => (format!(" {}", gw.message), None),
        Err(err) => {
            let detail = format!("Local gateway restart failed: {err}");
            (format!(" ({detail})"), Some(detail))
        }
    }
}

#[cfg(feature = "desktop")]
#[allow(clippy::too_many_arguments)]
pub async fn apply_update(
    app: AppHandle,
    channel: UpdateChannel,
    deploy: &Arc<DeployManager>,
    cfg: &IrisConfig,
    gateway: &Arc<GatewayClient>,
    links: &Arc<SessionLinks>,
    local_active_streams: u32,
    resume_ctx: &RestartResumeContext,
    gateway_host_ids: &[String],
    batch_store: &CompanionUpdateBatchStore,
) -> Result<UpdateApplyResult, String> {
    let check = check_for_updates(channel, deploy, cfg, gateway, links, local_active_streams).await?;
    if !check.update_available {
        return Ok(UpdateApplyResult {
            action: "up_to_date".to_string(),
            message: check.summary,
            url: None,
        });
    }

    let deploy_status = deploy
        .get_status(cfg, gateway, links, local_active_streams)
        .await;
    let local_host_id = deploy_status.local_gateway_host_id.as_deref();

    // 1. Standalone Windows installer download + SHA-256 verification + launch (Stable channel).
    if check.mode == "installer" {
        if let (Some(asset_url), Some(asset_name)) = (check.asset_url.clone(), check.asset_name.clone()) {
            let expected_sha256 = check.asset_sha256.clone().ok_or_else(|| {
                "Release did not provide a verifiable SHA-256 digest for this installer. Download it directly from GitHub Releases instead.".to_string()
            })?;
            let installer_path = download_installer(&asset_url, &asset_name, &expected_sha256).await?;
            if !gateway_host_ids.is_empty() {
                let _ = handoff_companion_gateway_updates(
                    links,
                    gateway,
                    cfg,
                    channel.as_str(),
                    gateway_host_ids,
                    local_host_id,
                    batch_store,
                )
                .await;
            }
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

        // If only the local gateway plugin changed (and the app binary itself is already current),
        // sync the plugin and restart the local gateway directly, and hand off ticked remote hosts.
        if channel == UpdateChannel::Main
            && !deploy_status.app_stale
            && check.commits_behind.unwrap_or(0) == 0
            && check.plugin_changed
            && deploy_status.local_gateway_host_id.is_some()
        {
            if !gateway_host_ids.is_empty() {
                let _ = handoff_companion_gateway_updates(
                    links,
                    gateway,
                    cfg,
                    channel.as_str(),
                    gateway_host_ids,
                    local_host_id,
                    batch_store,
                )
                .await;
            }
            let res = deploy
                .restart_local_gateway(cfg, None, gateway, links, Some(resume_ctx.clone()))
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

        // Hand off wait-for-idle updates to every ticked non-local gateway before restarting or rebuilding.
        if !gateway_host_ids.is_empty() {
            let _ = handoff_companion_gateway_updates(
                links,
                gateway,
                cfg,
                channel.as_str(),
                gateway_host_ids,
                local_host_id,
                batch_store,
            )
            .await;
        }

        // If this update also changes `iris-gateway-bridge` (or the local plugin is stale)
        // and a local gateway host is configured, sync the plugin and restart the local
        // gateway automatically so the user does not have to do it as a separate step.
        let (gateway_note, gateway_error) = if (check.plugin_changed || deploy_status.plugin_stale)
            && deploy_status.local_gateway_host_id.is_some()
        {
            restart_local_gateway_for_update(deploy, cfg, gateway, links, Some(resume_ctx)).await
        } else {
            (String::new(), None)
        };

        let stage = match (channel, check.latest_version.as_deref()) {
            (UpdateChannel::Stable, Some(tag)) => format!("Building Iris {tag}…"),
            (UpdateChannel::Main, Some(sha)) => format!("Building Iris main ({sha})…"),
            _ => "Building Iris update…".to_string(),
        };

        let res = match deploy
            .start_background_rebuild(app, repo_dir, &stage, Some(resume_ctx.clone()))
            .await
        {
            Ok(res) => res,
            Err(build_err) => {
                if let Some(gw_err) = gateway_error {
                    deploy.set_last_error(gw_err.clone());
                    return Err(format!("{build_err} ({gw_err})"));
                }
                return Err(build_err);
            }
        };
        if let Some(err) = gateway_error {
            deploy.set_last_error(err);
        }
        return Ok(UpdateApplyResult {
            action: res.action,
            message: format!("{}{gateway_note}", res.message),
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
#[allow(clippy::too_many_arguments)]
pub async fn apply_web_update(
    channel: UpdateChannel,
    deploy: &Arc<DeployManager>,
    cfg: &IrisConfig,
    gateway: &Arc<GatewayClient>,
    links: &Arc<SessionLinks>,
    local_active_streams: u32,
    resume_ctx: &RestartResumeContext,
    gateway_host_ids: &[String],
    batch_store: &CompanionUpdateBatchStore,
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

        let deploy_status = deploy
            .get_status(cfg, gateway, links, local_active_streams)
            .await;

        if !gateway_host_ids.is_empty() {
            let _ = handoff_companion_gateway_updates(
                links,
                gateway,
                cfg,
                channel.as_str(),
                gateway_host_ids,
                deploy_status.local_gateway_host_id.as_deref(),
                batch_store,
            )
            .await;
        }

        let plugin_changed = deploy_status.plugin_stale;
        let (gateway_note, gateway_error) = if check.gateway_restart_needed || plugin_changed {
            restart_local_gateway_for_update(deploy, cfg, gateway, links, Some(resume_ctx)).await
        } else {
            (String::new(), None)
        };

        let stage = match channel {
            UpdateChannel::Main => "Updating iris-web to latest main…".to_string(),
            UpdateChannel::Stable => format!(
                "Updating iris-web to {}…",
                check.latest_version.as_deref().unwrap_or("latest")
            ),
        };
        let res = match deploy
            .start_web_background_rebuild(repo_dir, &stage, Some(resume_ctx.clone()))
            .await
        {
            Ok(res) => res,
            Err(build_err) => {
                if let Some(gw_err) = gateway_error {
                    deploy.set_last_error(gw_err.clone());
                    return Err(format!("{build_err} ({gw_err})"));
                }
                return Err(build_err);
            }
        };
        if let Some(err) = gateway_error {
            deploy.set_last_error(err);
        }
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

async fn download_installer(
    asset_url: &str,
    asset_name: &str,
    expected_sha256: &str,
) -> Result<PathBuf, String> {
    validate_github_download_url(asset_url)?;
    let expected_hex = parse_sha256_digest(expected_sha256)
        .ok_or_else(|| "Missing or invalid SHA-256 digest for installer verification.".to_string())?;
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
    verify_installer_sha256(&bytes, &expected_hex)?;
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
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(350));
            app.exit(0);
        });
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, installer_path);
        Err("In-app installer launch is currently supported on Windows only.".to_string())
    }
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
                digest: None,
            },
            GitHubAsset {
                name: "Iris_0.2.0_x64-setup.exe".to_string(),
                browser_download_url: "https://example.com/iris-setup.exe".to_string(),
                digest: Some("sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string()),
            },
        ];
        let picked = select_windows_installer_asset(&assets).unwrap();
        assert_eq!(picked.name, "Iris_0.2.0_x64-setup.exe");
    }

    #[test]
    fn parses_and_verifies_installer_sha256_digests() {
        let payload = b"iris-installer-bytes";
        let mut hasher = Sha256::new();
        hasher.update(payload);
        let expected: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();

        assert_eq!(parse_sha256_digest(&format!("sha256:{expected}")), Some(expected.clone()));
        assert_eq!(parse_sha256_digest(&format!("SHA256:{}", expected.to_uppercase())), Some(expected.clone()));
        assert_eq!(parse_sha256_digest(&format!("{expected}  Iris_0.7.0_x64-setup.exe")), Some(expected.clone()));
        assert_eq!(parse_sha256_digest("sha256:short"), None);
        assert_eq!(parse_sha256_digest(""), None);

        assert!(verify_installer_sha256(payload, &format!("sha256:{expected}")).is_ok());
        let err = verify_installer_sha256(b"tampered", &expected).unwrap_err();
        assert!(err.contains("SHA-256 verification failed"));
        assert!(verify_installer_sha256(payload, "").is_err());
    }

    #[test]
    fn validates_github_installer_download_urls() {
        assert!(validate_github_download_url("https://github.com/SmelterLabs/iris/releases/download/v0.7.0/Iris_0.7.0_x64-setup.exe").is_ok());
        assert!(validate_github_download_url("https://objects.githubusercontent.com/file.exe").is_ok());
        assert!(validate_github_download_url("http://github.com/SmelterLabs/iris/releases/download/v0.7.0/Iris.exe").is_err());
        assert!(validate_github_download_url("https://evil.example/Iris.exe").is_err());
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

    #[tokio::test]
    async fn main_check_reports_target_plugin_version_and_fingerprint_from_origin_main() {
        let origin = test_repo();
        let dir = origin.path();
        let plugin_dir = dir.join("plugins").join("iris-gateway-bridge");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::write(plugin_dir.join("plugin.yaml"), "name: iris-gateway-bridge\nversion: 0.14.0\n").unwrap();
        std::fs::write(plugin_dir.join("__init__.py"), "VAL = 1\n").unwrap();
        run_git(dir, &["add", "."]).unwrap();
        run_git(dir, &["commit", "-m", "v0.14.0"]).unwrap();
        let base_sha = run_git(dir, &["rev-parse", "--short=12", "HEAD"]).unwrap();

        let checkout = tempfile::tempdir().unwrap();
        let copy = checkout.path();
        run_git(copy, &["clone", dir.to_str().unwrap(), "."]).unwrap();

        // Advance origin/main to bridge plugin 0.15.0 with updated code.
        std::fs::write(plugin_dir.join("plugin.yaml"), "name: iris-gateway-bridge\nversion: 0.15.0\n").unwrap();
        std::fs::write(plugin_dir.join("__init__.py"), "VAL = 2\n").unwrap();
        run_git(dir, &["add", "."]).unwrap();
        run_git(dir, &["commit", "-m", "v0.15.0"]).unwrap();
        run_git(dir, &["tag", "v0.7.0"]).unwrap();

        let result = check_main(
            "0.6.0",
            &base_sha,
            Some(copy),
            false,
            false,
            false,
            100,
        )
        .await
        .unwrap();

        assert!(result.update_available);
        assert!(result.plugin_changed);
        assert_eq!(result.target_plugin_version.as_deref(), Some("0.15.0"));
        let expected_fp = compute_code_fingerprint_from_entries(&[(
            "__init__.py".to_string(),
            b"VAL = 2\n".to_vec(),
        )]);
        assert_eq!(result.target_plugin_fingerprint, expected_fp);

        // Release tag lookup reads the same target version and fingerprint cleanly.
        let (tag_ver, tag_fp) = git_target_plugin_info(copy, "v0.7.0");
        assert_eq!(tag_ver.as_deref(), Some("0.15.0"));
        assert_eq!(tag_fp, expected_fp);
    }

    #[cfg(any(feature = "desktop", feature = "web"))]
    #[tokio::test]
    async fn combined_update_surfaces_failed_local_gateway_restart() {
        let (tx, _rx) = tokio::sync::broadcast::channel(8);
        let links = Arc::new(SessionLinks::new(crate::EventEmitter::for_channel(tx)));
        let gateway = Arc::new(GatewayClient::new(Arc::new(
            crate::secrets::MemorySecretStore::new(),
        )));
        let deploy = Arc::new(DeployManager::new(crate::deploy::BuildStamps::compiled()));
        let mut cfg = IrisConfig::default();
        cfg.hosts.clear();

        let (note, err) =
            restart_local_gateway_for_update(&deploy, &cfg, &gateway, &links, None).await;

        let err = err.expect("missing local host should return a surfaced restart error");
        assert!(err.starts_with("Local gateway restart failed:"), "err={err}");
        assert!(note.contains(&err), "note={note}");

        deploy.set_last_error(err.clone());
        let status = deploy.get_status(&cfg, &gateway, &links, 0).await;
        assert_eq!(status.last_error.as_deref(), Some(err.as_str()));
    }
}
