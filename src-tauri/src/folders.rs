//! Folder checks and folder browsing for the folder chooser.
//!
//! A folder on this computer is checked with the file system directly. A folder on another
//! computer is checked and listed through the optional `iris-gateway-bridge` route
//! `GET /api/iris/fs/dirs`; a gateway without the plugin is reported as `no_bridge`, not as an
//! error, so the chooser can fall back to a typed path.
//!
//! Nothing here reads a file's contents except the few bytes of `.git/HEAD` that name the current
//! branch, and git itself is never run. The gateway bearer token is attached in `GatewayClient`
//! and never returned.

use crate::config::{save_config, HostConfig, IrisConfig};
use crate::deploy::is_local_base_url;
use crate::gateway::{GatewayClient, GatewayError};
use crate::local_links;
use crate::secret_files::open_without_waiting;
use crate::AppState;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use crate::IrisState as State;

const ROUTE: &str = "/api/iris/fs/dirs";
const MAX_PATH_CHARS: usize = 4096;
const MAX_ENTRIES: usize = 2000;
const MAX_GIT_PARENTS: usize = 40;
const MAX_HEAD_BYTES: u64 = 512;
/// How many hosts keep a remembered start folder; the oldest keys are not tracked, so the map is
/// simply not grown past this.
const MAX_START_DIRS: usize = 64;
/// Key under which the start folder is remembered when no host is named.
pub const THIS_COMPUTER_KEY: &str = "this-computer";

const LEADS_AWAY_REASON: &str =
    "This is a link to a folder on another computer. Enter the path of that folder itself.";

/// What a folder check or listing found.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FolderStatus {
    Ok,
    /// Nothing exists at the path.
    Missing,
    /// The path exists but is a file.
    NotADirectory,
    /// The folder exists but may not be opened.
    Denied,
    /// The path is not a usable absolute path.
    Invalid,
    /// The host's gateway does not serve the folder route (plugin absent or outdated).
    NoBridge,
    /// The host could not be asked (offline, token missing or rejected, unexpected answer).
    Unreachable,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    /// The folder is a git work tree or lies inside one.
    pub is_repo: bool,
    /// The folder is the top of the work tree.
    pub is_root: bool,
    /// Current branch; `None` for a detached HEAD or when it is not a repository.
    pub branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderEntry {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderListing {
    pub path: String,
    pub name: String,
    pub parent: Option<String>,
    pub separator: String,
    pub home: Option<String>,
    pub roots: Vec<String>,
    pub entries: Vec<FolderEntry>,
    pub truncated: bool,
    pub git: GitInfo,
}

/// Result of checking one folder.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderCheck {
    pub status: FolderStatus,
    /// Extra detail for `unreachable`, and why a path is `invalid` when it is a full path. The UI
    /// words everything else itself.
    pub message: Option<String>,
    /// The path as the host normalized it, or the cleaned input when it could not be checked.
    pub path: String,
    pub git: GitInfo,
}

/// Result of listing one folder on another computer.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderListingOutcome {
    pub status: FolderStatus,
    pub message: Option<String>,
    pub listing: Option<FolderListing>,
}

// --- This computer --------------------------------------------------------------------------

/// Trim a typed or picked path and drop trailing separators (keeping a bare root such as `/` or
/// `C:\`). The path is not resolved, so it stays as the user knows it.
pub fn clean_path(raw: &str) -> String {
    let trimmed = raw.trim();
    let cut = trimmed.trim_end_matches(['/', '\\']);
    if cut.is_empty() || cut.ends_with(':') {
        // "/" stays "/", and "C:\" stays "C:\" rather than becoming the drive-relative "C:".
        let keep = trimmed.len().min(cut.len() + 1);
        return trimmed[..keep].to_string();
    }
    cut.to_string()
}

/// The start of a regular file. A pipe or a link to another computer is not opened.
fn read_start(path: &Path, limit: u64) -> Option<String> {
    local_links::check(path).ok()?;
    if !fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let mut text = String::new();
    open_without_waiting(path).ok()?.take(limit).read_to_string(&mut text).ok()?;
    Some(text.trim().to_string())
}

/// The git metadata folder of a work tree rooted at `folder`, if it is one.
fn git_dir_of(folder: &Path) -> Option<PathBuf> {
    let marker = folder.join(".git");
    local_links::check(&marker).ok()?;
    let meta = fs::metadata(&marker).ok()?;
    if meta.is_dir() {
        return Some(marker);
    }
    if !meta.is_file() || meta.len() > MAX_PATH_CHARS as u64 {
        return None;
    }
    // A linked work tree or submodule: `.git` is a one-line file pointing at the metadata.
    let text = read_start(&marker, MAX_PATH_CHARS as u64)?;
    let target = text.strip_prefix("gitdir:")?.trim();
    if target.is_empty() {
        return None;
    }
    local_links::named_by(folder, Path::new(target)).ok()
}

/// Whether `path` is a git work tree (or lies inside one) and its current branch. Only `.git`
/// markers and `HEAD` are looked at.
pub fn git_info(path: &Path) -> GitInfo {
    let mut folder = Some(path);
    for depth in 0..MAX_GIT_PARENTS {
        let Some(current) = folder else { break };
        if let Some(git_dir) = git_dir_of(current) {
            let Some(head) = read_start(&git_dir.join("HEAD"), MAX_HEAD_BYTES) else { break };
            return GitInfo {
                is_repo: true,
                is_root: depth == 0,
                branch: head
                    .strip_prefix("ref: refs/heads/")
                    .map(str::trim)
                    .filter(|b| !b.is_empty())
                    .map(ToString::to_string),
            };
        }
        folder = current.parent();
    }
    GitInfo::default()
}

fn check(status: FolderStatus, path: String) -> FolderCheck {
    FolderCheck {
        status,
        message: None,
        path,
        git: GitInfo::default(),
    }
}

/// Check a folder on this computer.
pub fn inspect_local_folder(raw: &str) -> FolderCheck {
    let path = clean_path(raw);
    if path.is_empty() || path.chars().count() > MAX_PATH_CHARS || path.contains('\0') {
        return check(FolderStatus::Invalid, path);
    }
    let as_path = Path::new(&path);
    if !as_path.is_absolute() {
        return check(FolderStatus::Invalid, path);
    }
    match local_links::check(as_path).and_then(|()| fs::metadata(as_path)) {
        Ok(meta) if meta.is_dir() => FolderCheck {
            status: FolderStatus::Ok,
            message: None,
            git: git_info(as_path),
            path,
        },
        Ok(_) => check(FolderStatus::NotADirectory, path),
        Err(err) if local_links::leads_away(&err) => FolderCheck {
            message: Some(LEADS_AWAY_REASON.to_string()),
            ..check(FolderStatus::Invalid, path)
        },
        Err(err) if err.kind() == ErrorKind::NotFound => check(FolderStatus::Missing, path),
        Err(err) if err.kind() == ErrorKind::PermissionDenied => check(FolderStatus::Denied, path),
        Err(_) => check(FolderStatus::Invalid, path),
    }
}

// --- Another computer -----------------------------------------------------------------------

fn text(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.chars().count() <= MAX_PATH_CHARS && !s.contains('\0'))
        .map(ToString::to_string)
}

fn parse_git(raw: Option<&Value>) -> GitInfo {
    let raw = raw.unwrap_or(&Value::Null);
    let is_repo = raw.get("is_repo").and_then(Value::as_bool).unwrap_or(false);
    GitInfo {
        is_repo,
        is_root: is_repo && raw.get("is_root").and_then(Value::as_bool).unwrap_or(false),
        branch: text(raw.get("branch")).filter(|_| is_repo),
    }
}

/// Rebuild a listing from an allow-list of fields; anything else the gateway sent is dropped.
pub fn parse_listing(raw: &Value) -> Option<FolderListing> {
    let path = text(raw.get("path"))?;
    let entries = raw
        .get("entries")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    Some(FolderEntry {
                        name: text(row.get("name"))?,
                        path: text(row.get("path"))?,
                    })
                })
                .take(MAX_ENTRIES)
                .collect()
        })
        .unwrap_or_default();
    Some(FolderListing {
        name: text(raw.get("name")).unwrap_or_else(|| path.clone()),
        parent: text(raw.get("parent")),
        separator: text(raw.get("separator"))
            .filter(|s| s == "/" || s == "\\")
            .unwrap_or_else(|| "/".to_string()),
        home: text(raw.get("home")),
        roots: raw
            .get("roots")
            .and_then(Value::as_array)
            .map(|rows| rows.iter().filter_map(|r| text(Some(r))).take(64).collect())
            .unwrap_or_default(),
        entries,
        truncated: raw.get("truncated").and_then(Value::as_bool).unwrap_or(false),
        git: parse_git(raw.get("git")),
        path,
    })
}

fn error_message(body: &Value) -> Option<String> {
    body.pointer("/error/message")
        .and_then(Value::as_str)
        .map(|m| m.chars().take(300).collect())
}

/// Turn the route's answer into a status. A 404, 405 or 501 that does not carry the plugin's own
/// error marker means the gateway has no such route.
pub fn classify_response(status: u16, body: &Value) -> (FolderStatus, Option<String>) {
    if (200..300).contains(&status) {
        return (FolderStatus::Ok, None);
    }
    let from_bridge = body.pointer("/error/type").and_then(Value::as_str) == Some("iris_bridge_error");
    if !from_bridge {
        return if matches!(status, 404 | 405 | 501) {
            (FolderStatus::NoBridge, None)
        } else if matches!(status, 401 | 403) {
            (
                FolderStatus::Unreachable,
                Some("The host rejected the access token.".to_string()),
            )
        } else {
            (
                FolderStatus::Unreachable,
                Some(
                    error_message(body)
                        .unwrap_or_else(|| format!("The host answered with HTTP {status}.")),
                ),
            )
        };
    }
    match body.pointer("/error/code").and_then(Value::as_str) {
        Some("folder_not_found") => (FolderStatus::Missing, None),
        Some("not_a_directory") => (FolderStatus::NotADirectory, None),
        Some("permission_denied") => (FolderStatus::Denied, None),
        Some("path_denied") => (FolderStatus::Denied, error_message(body)),
        Some("leads_away" | "network_path") => (FolderStatus::Invalid, error_message(body)),
        Some("path_not_absolute" | "invalid_path") => (FolderStatus::Invalid, None),
        _ => (FolderStatus::Unreachable, error_message(body)),
    }
}

fn describe_gateway_error(err: &GatewayError) -> String {
    match err {
        GatewayError::MissingSecret { .. } => {
            "No access token is stored for this host. Add one under Settings, Hosts & gateways."
                .to_string()
        }
        GatewayError::Http(_) => "The host did not answer. Check that its gateway is running.".to_string(),
        other => other.to_string(),
    }
}

/// List (or, with `with_entries` false, only check) a folder through a host's gateway.
pub async fn fetch_remote_folder(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    host_id: &str,
    path: &str,
    show_hidden: bool,
    with_entries: bool,
) -> FolderListingOutcome {
    let query = [
        ("path", path),
        ("hidden", if show_hidden { "1" } else { "0" }),
        ("entries", if with_entries { "1" } else { "0" }),
    ];
    let (status, body) = match gateway.host_get_raw(cfg, host_id, ROUTE, &query).await {
        Ok(answer) => answer,
        Err(err) => {
            return FolderListingOutcome {
                status: FolderStatus::Unreachable,
                message: Some(describe_gateway_error(&err)),
                listing: None,
            }
        }
    };
    let (status, message) = classify_response(status, &body);
    if status != FolderStatus::Ok {
        return FolderListingOutcome {
            status,
            message,
            listing: None,
        };
    }
    match parse_listing(&body) {
        Some(listing) => FolderListingOutcome {
            status: FolderStatus::Ok,
            message: None,
            listing: Some(listing),
        },
        None => FolderListingOutcome {
            status: FolderStatus::Unreachable,
            message: Some("The host sent an answer Iris could not read.".to_string()),
            listing: None,
        },
    }
}

fn find_host<'a>(cfg: &'a IrisConfig, host_id: Option<&str>) -> Result<Option<&'a HostConfig>, String> {
    match host_id.map(str::trim).filter(|id| !id.is_empty()) {
        None => Ok(None),
        Some(id) => cfg
            .hosts
            .iter()
            .find(|h| h.id == id)
            .map(Some)
            .ok_or_else(|| "This host no longer exists.".to_string()),
    }
}

/// Check a folder where it lives: on this computer when no host is named or the host's gateway
/// address is a loopback address, otherwise through that host's gateway.
pub async fn inspect_folder_on(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    host_id: Option<&str>,
    raw_path: &str,
) -> Result<FolderCheck, String> {
    let remote = find_host(cfg, host_id)?.filter(|h| !is_local_base_url(&h.base_url));
    let Some(host) = remote else {
        return Ok(inspect_local_folder(raw_path));
    };
    Ok(inspect_remote_folder(gateway, cfg, &host.id, raw_path).await)
}

/// Check a folder through a host's gateway, without listing it.
pub async fn inspect_remote_folder(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    host_id: &str,
    raw_path: &str,
) -> FolderCheck {
    let path = clean_path(raw_path);
    if path.is_empty() || path.chars().count() > MAX_PATH_CHARS || path.contains('\0') {
        return check(FolderStatus::Invalid, path);
    }
    let outcome = fetch_remote_folder(gateway, cfg, host_id, &path, false, false).await;
    match outcome.listing {
        Some(listing) => FolderCheck {
            status: FolderStatus::Ok,
            message: None,
            path: listing.path,
            git: listing.git,
        },
        None => FolderCheck {
            status: outcome.status,
            message: outcome.message,
            path,
            git: GitInfo::default(),
        },
    }
}

// --- Remembered start folder ----------------------------------------------------------------

fn start_key(host_id: Option<&str>) -> String {
    host_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(THIS_COMPUTER_KEY)
        .to_string()
}

/// The folder the chooser last picked from for this host, if one is remembered.
pub fn start_dir(cfg: &IrisConfig, host_id: Option<&str>) -> Option<String> {
    cfg.ui
        .folder_start_dirs
        .as_ref()?
        .get(&start_key(host_id))
        .cloned()
}

/// Remember `folder` as the place to open the chooser next time. Returns false when nothing
/// had to change.
pub fn remember_start_dir(cfg: &mut IrisConfig, host_id: Option<&str>, folder: &str) -> bool {
    let folder = clean_path(folder);
    if folder.is_empty() || folder.chars().count() > MAX_PATH_CHARS {
        return false;
    }
    let key = start_key(host_id);
    let map = cfg.ui.folder_start_dirs.get_or_insert_with(BTreeMap::new);
    if map.get(&key) == Some(&folder) {
        return false;
    }
    if !map.contains_key(&key) && map.len() >= MAX_START_DIRS {
        return false;
    }
    map.insert(key, folder);
    true
}

// --- Tauri commands -------------------------------------------------------------------------

/// Check that a folder exists and is a folder, and report its git branch when there is one.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn inspect_folder(
    state: State<'_, AppState>,
    host_id: Option<String>,
    path: String,
) -> Result<FolderCheck, String> {
    let cfg = state.snapshot_config()?;
    inspect_folder_on(&state.gateway, &cfg, host_id.as_deref(), &path).await
}

/// List the sub-folders of a folder on another computer, for the in-app folder browser.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_host_folders(
    state: State<'_, AppState>,
    host_id: String,
    path: Option<String>,
    show_hidden: Option<bool>,
) -> Result<FolderListingOutcome, String> {
    let cfg = state.snapshot_config()?;
    let host = find_host(&cfg, Some(&host_id))?.ok_or_else(|| "Choose a host first.".to_string())?;
    let path = path.unwrap_or_default();
    Ok(fetch_remote_folder(
        &state.gateway,
        &cfg,
        &host.id,
        path.trim(),
        show_hidden.unwrap_or(false),
        true,
    )
    .await)
}

/// The folder to open the chooser in. A remembered folder on this computer that no longer
/// exists is not returned, so the system dialog falls back to its own default.
#[cfg_attr(feature = "desktop", tauri::command)]
pub fn get_folder_start_dir(
    state: State<'_, AppState>,
    host_id: Option<String>,
) -> Result<Option<String>, String> {
    let cfg = state.snapshot_config()?;
    let local = find_host(&cfg, host_id.as_deref())
        .ok()
        .flatten()
        .is_none_or(|h| is_local_base_url(&h.base_url));
    Ok(start_dir(&cfg, host_id.as_deref()).filter(|dir| !local || Path::new(dir).is_dir()))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn remember_folder_start_dir(
    state: State<'_, AppState>,
    host_id: Option<String>,
    folder: String,
) -> Result<(), String> {
    let mut guard = state
        .config
        .write()
        .map_err(|_| "config lock poisoned".to_string())?;
    let mut next = guard.clone();
    if !remember_start_dir(&mut next, host_id.as_deref(), &folder) {
        return Ok(());
    }
    save_config(&state.config_path, &next).map_err(|e| e.to_string())?;
    *guard = next;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::MemorySecretStore;
    use std::sync::Arc;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const TOKEN: &str = "test-secret-123456";

    #[test]
    fn clean_path_trims_and_keeps_roots() {
        assert_eq!(clean_path("  /workspace/demo-app/  "), "/workspace/demo-app");
        assert_eq!(clean_path("/workspace/demo-app///"), "/workspace/demo-app");
        assert_eq!(clean_path("/"), "/");
        assert_eq!(clean_path("D:\\work\\demo-app\\"), "D:\\work\\demo-app");
        assert_eq!(clean_path("D:\\"), "D:\\");
        assert_eq!(clean_path("D:/"), "D:/");
        assert_eq!(clean_path("   "), "");
    }

    #[test]
    fn local_check_tells_folders_files_and_missing_paths_apart() {
        let dir = tempdir().expect("tempdir");
        let folder = dir.path().join("demo-app");
        fs::create_dir_all(&folder).unwrap();
        let file = dir.path().join("notes.txt");
        fs::write(&file, "not a folder").unwrap();

        let ok = inspect_local_folder(&format!("  {}  ", folder.display()));
        assert_eq!(ok.status, FolderStatus::Ok);
        assert_eq!(ok.path, folder.display().to_string());
        assert!(!ok.git.is_repo);

        assert_eq!(
            inspect_local_folder(&file.display().to_string()).status,
            FolderStatus::NotADirectory
        );
        assert_eq!(
            inspect_local_folder(&dir.path().join("nowhere").display().to_string()).status,
            FolderStatus::Missing
        );
        for bad in ["", "   ", "demo-app", "./demo-app", "../demo-app"] {
            assert_eq!(inspect_local_folder(bad).status, FolderStatus::Invalid, "{bad:?}");
        }
    }

    #[test]
    fn git_branch_is_read_from_head_without_running_git() {
        let dir = tempdir().expect("tempdir");
        let repo = dir.path().join("demo-app");
        fs::create_dir_all(repo.join("src")).unwrap();
        assert_eq!(git_info(&repo), GitInfo::default());

        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::write(repo.join(".git").join("HEAD"), "ref: refs/heads/feature/login\n").unwrap();
        let root = inspect_local_folder(&repo.display().to_string());
        assert_eq!(
            root.git,
            GitInfo {
                is_repo: true,
                is_root: true,
                branch: Some("feature/login".to_string())
            }
        );
        // A folder inside the work tree belongs to the same repository.
        let inner = git_info(&repo.join("src"));
        assert!(inner.is_repo && !inner.is_root);
        assert_eq!(inner.branch.as_deref(), Some("feature/login"));

        fs::write(
            repo.join(".git").join("HEAD"),
            "0123456789abcdef0123456789abcdef01234567\n",
        )
        .unwrap();
        let detached = git_info(&repo);
        assert!(detached.is_repo && detached.branch.is_none());
    }

    #[test]
    fn git_branch_follows_a_linked_work_tree() {
        let dir = tempdir().expect("tempdir");
        let metadata = dir.path().join("demo-app").join(".git").join("worktrees").join("docs");
        fs::create_dir_all(&metadata).unwrap();
        fs::write(metadata.join("HEAD"), "ref: refs/heads/docs\n").unwrap();
        let linked = dir.path().join("docs-site");
        fs::create_dir_all(&linked).unwrap();
        fs::write(linked.join(".git"), format!("gitdir: {}\n", metadata.display())).unwrap();

        let info = git_info(&linked);
        assert!(info.is_repo && info.is_root);
        assert_eq!(info.branch.as_deref(), Some("docs"));

        fs::write(linked.join(".git"), "not a git pointer\n").unwrap();
        assert!(!git_info(&linked).is_repo);
    }

    #[test]
    fn responses_are_classified_by_status_and_plugin_marker() {
        let bridge = |code: &str| {
            serde_json::json!({"error": {"message": "detail", "type": "iris_bridge_error", "code": code}})
        };
        assert_eq!(classify_response(200, &Value::Null).0, FolderStatus::Ok);
        assert_eq!(classify_response(404, &bridge("folder_not_found")).0, FolderStatus::Missing);
        assert_eq!(classify_response(400, &bridge("not_a_directory")).0, FolderStatus::NotADirectory);
        assert_eq!(classify_response(403, &bridge("permission_denied")).0, FolderStatus::Denied);
        assert_eq!(classify_response(400, &bridge("path_not_absolute")).0, FolderStatus::Invalid);
        assert_eq!(
            classify_response(500, &bridge("folder_listing_failed")),
            (FolderStatus::Unreachable, Some("detail".to_string()))
        );

        for code in ["leads_away", "network_path"] {
            let shown = (FolderStatus::Invalid, Some("detail".to_string()));
            assert_eq!(classify_response(400, &bridge(code)), shown, "{code}");
        }
        assert_eq!(
            classify_response(403, &bridge("path_denied")),
            (FolderStatus::Denied, Some("detail".to_string()))
        );

        // The same status codes without the plugin's marker mean the route is not there.
        let plain = serde_json::json!({"error": {"message": "Not found"}});
        for status in [404, 405, 501] {
            assert_eq!(classify_response(status, &plain).0, FolderStatus::NoBridge);
        }
        assert_eq!(classify_response(404, &Value::Null).0, FolderStatus::NoBridge);
        assert_eq!(classify_response(401, &plain).0, FolderStatus::Unreachable);
        assert_eq!(classify_response(502, &Value::Null).0, FolderStatus::Unreachable);
    }

    #[test]
    fn listing_is_rebuilt_from_allow_listed_fields() {
        let raw = serde_json::json!({
            "path": "/workspace",
            "name": "workspace",
            "parent": "/",
            "separator": "/",
            "home": "/home/demo",
            "roots": ["/", 7],
            "entries": [
                {"name": "demo-app", "path": "/workspace/demo-app", "size": 12, "content": "leak"},
                {"name": "no-path"},
                {"name": "", "path": "/workspace/blank"},
                {"name": "docs-site", "path": "/workspace/docs-site"}
            ],
            "truncated": true,
            "git": {"is_repo": true, "is_root": false, "branch": "main", "remote": "leak"},
            "files": ["notes.txt"]
        });
        let listing = parse_listing(&raw).expect("listing");
        assert_eq!(listing.path, "/workspace");
        assert_eq!(listing.parent.as_deref(), Some("/"));
        assert_eq!(listing.roots, vec!["/"]);
        assert_eq!(
            listing.entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            vec!["demo-app", "docs-site"]
        );
        assert!(listing.truncated);
        assert_eq!(listing.git.branch.as_deref(), Some("main"));

        let wire = serde_json::to_string(&listing).unwrap();
        assert!(!wire.contains("leak") && !wire.contains("notes.txt"));

        assert!(parse_listing(&serde_json::json!({"entries": []})).is_none());
        let odd = parse_listing(&serde_json::json!({"path": "/w", "separator": ";", "git": {"branch": "main"}}))
            .expect("listing");
        assert_eq!(odd.separator, "/");
        assert_eq!(odd.git, GitInfo::default(), "a branch without a repository is dropped");
    }

    /// Minimal gateway. `mode` is `bridge` (serves the folder route), `plain` (no such route) or
    /// `broken` (answers the route with something that is not a listing).
    async fn spawn_gateway(mode: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 16384];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let target = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                    let authed = req
                        .lines()
                        .any(|l| l.to_ascii_lowercase() == format!("authorization: bearer {TOKEN}"));
                    let bridge_error = |code: &str| {
                        format!(r#"{{"error":{{"message":"detail","type":"iris_bridge_error","code":"{code}"}}}}"#)
                    };
                    let (status, body) = if !authed {
                        ("401 Unauthorized", r#"{"error":{"message":"Unauthorized"}}"#.to_string())
                    } else if mode == "plain" || !target.starts_with("/api/iris/fs/dirs?") {
                        ("404 Not Found", r#"{"error":{"message":"Not found"}}"#.to_string())
                    } else if mode == "broken" {
                        ("200 OK", r#"{"unexpected":true}"#.to_string())
                    } else if target.contains("path=%2Fworkspace%2Fnotes.txt") {
                        ("400 Bad Request", bridge_error("not_a_directory"))
                    } else if target.contains("path=%2Fworkspace%2Fnowhere") {
                        ("404 Not Found", bridge_error("folder_not_found"))
                    } else if target.contains("entries=0") {
                        (
                            "200 OK",
                            r#"{"path":"/workspace/demo-app","name":"demo-app","parent":"/workspace","separator":"/","entries":[],"git":{"is_repo":true,"is_root":true,"branch":"main"}}"#.to_string(),
                        )
                    } else {
                        let hidden = if target.contains("hidden=1") {
                            r#"{"name":".cache","path":"/workspace/.cache"},"#
                        } else {
                            ""
                        };
                        (
                            "200 OK",
                            format!(
                                r#"{{"path":"/workspace","name":"workspace","parent":"/","separator":"/","home":"/home/demo","roots":["/"],"entries":[{hidden}{{"name":"demo-app","path":"/workspace/demo-app"}}],"truncated":false,"git":{{"is_repo":false}}}}"#
                            ),
                        )
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        format!("http://{addr}")
    }

    /// Default config plus a second host that points at `base_url` but is not a loopback host
    /// by name, so it is treated as another computer.
    fn remote_setup(base_url: &str, token: &str) -> (GatewayClient, IrisConfig) {
        let mut cfg = IrisConfig::default();
        let mut remote = cfg.hosts[0].clone();
        remote.id = "host-remote".to_string();
        remote.name = "Host Remote".to_string();
        remote.secret_ref = "iris:host:host-remote".to_string();
        remote.base_url = base_url.to_string();
        cfg.hosts.push(remote);
        let client = GatewayClient::new(Arc::new(
            MemorySecretStore::new().with_secret("iris:host:host-remote", token),
        ));
        (client, cfg)
    }

    #[tokio::test]
    async fn remote_listing_is_fetched_with_the_host_token() {
        let base = spawn_gateway("bridge").await;
        let (client, cfg) = remote_setup(&base, TOKEN);

        let listed = fetch_remote_folder(&client, &cfg, "host-remote", "/workspace", false, true).await;
        assert_eq!(listed.status, FolderStatus::Ok);
        let listing = listed.listing.expect("listing");
        assert_eq!(listing.path, "/workspace");
        assert_eq!(listing.entries.len(), 1);
        assert_eq!(listing.entries[0].path, "/workspace/demo-app");

        let hidden = fetch_remote_folder(&client, &cfg, "host-remote", "/workspace", true, true).await;
        assert_eq!(hidden.listing.expect("listing").entries.len(), 2);

        let file = fetch_remote_folder(&client, &cfg, "host-remote", "/workspace/notes.txt", false, true).await;
        assert_eq!(file.status, FolderStatus::NotADirectory);
        assert!(file.listing.is_none());
        let missing = fetch_remote_folder(&client, &cfg, "host-remote", "/workspace/nowhere", false, true).await;
        assert_eq!(missing.status, FolderStatus::Missing);
    }

    #[tokio::test]
    async fn remote_listing_degrades_without_the_plugin_or_the_host() {
        let plain = spawn_gateway("plain").await;
        let (client, cfg) = remote_setup(&plain, TOKEN);
        let absent = fetch_remote_folder(&client, &cfg, "host-remote", "/workspace", false, true).await;
        assert_eq!(absent.status, FolderStatus::NoBridge);

        let broken = spawn_gateway("broken").await;
        let (client, cfg) = remote_setup(&broken, TOKEN);
        let unreadable = fetch_remote_folder(&client, &cfg, "host-remote", "/workspace", false, true).await;
        assert_eq!(unreadable.status, FolderStatus::Unreachable);

        let bridge = spawn_gateway("bridge").await;
        let (client, cfg) = remote_setup(&bridge, "wrong-token");
        let rejected = fetch_remote_folder(&client, &cfg, "host-remote", "/workspace", false, true).await;
        assert_eq!(rejected.status, FolderStatus::Unreachable);
        assert!(rejected.message.unwrap().contains("rejected the access token"));

        let no_token = GatewayClient::new(Arc::new(MemorySecretStore::new()));
        let missing = fetch_remote_folder(&no_token, &cfg, "host-remote", "/workspace", false, true).await;
        assert_eq!(missing.status, FolderStatus::Unreachable);
        assert!(missing.message.unwrap().contains("No access token"));

        // Bind and drop a listener to get a port with nothing listening on it.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        drop(listener);
        let (client, cfg) = remote_setup(&format!("http://{addr}"), TOKEN);
        let offline = fetch_remote_folder(&client, &cfg, "host-remote", "/workspace", false, true).await;
        assert_eq!(offline.status, FolderStatus::Unreachable);
    }

    #[tokio::test]
    async fn a_folder_is_checked_where_it_lives() {
        let dir = tempdir().expect("tempdir");
        let local_folder = dir.path().display().to_string();

        let base = spawn_gateway("bridge").await;
        let (client, mut cfg) = remote_setup(&base, TOKEN);

        // Asked through the gateway, the host answers for its own disk.
        let remote = inspect_remote_folder(&client, &cfg, "host-remote", "/workspace/demo-app/").await;
        assert_eq!(remote.status, FolderStatus::Ok);
        assert_eq!(remote.path, "/workspace/demo-app");
        assert_eq!(remote.git.branch.as_deref(), Some("main"));
        let file = inspect_remote_folder(&client, &cfg, "host-remote", "/workspace/notes.txt").await;
        assert_eq!(file.status, FolderStatus::NotADirectory);

        // No host, or a loopback host: this computer's file system.
        let none = inspect_folder_on(&client, &cfg, None, &local_folder).await.unwrap();
        assert_eq!(none.status, FolderStatus::Ok);
        let local = inspect_folder_on(&client, &cfg, Some("local"), &local_folder).await.unwrap();
        assert_eq!(local.status, FolderStatus::Ok);
        // The mock gateway listens on a loopback address, so that host counts as this computer
        // and the gateway (which would answer "ok") is not asked.
        let missing_here = dir.path().join("demo-app").display().to_string();
        let loopback = inspect_folder_on(&client, &cfg, Some("host-remote"), &missing_here)
            .await
            .unwrap();
        assert_eq!(loopback.status, FolderStatus::Missing);

        assert!(inspect_folder_on(&client, &cfg, Some("gone"), &local_folder).await.is_err());

        // A host that is not a loopback address and does not answer cannot be checked.
        cfg.hosts[1].base_url = "http://gateway.invalid:8642".to_string();
        let unreachable = inspect_folder_on(&client, &cfg, Some("host-remote"), "/workspace/demo-app/")
            .await
            .unwrap();
        assert_eq!(unreachable.status, FolderStatus::Unreachable);
        assert_eq!(unreachable.path, "/workspace/demo-app");
        let blank = inspect_folder_on(&client, &cfg, Some("host-remote"), "  ").await.unwrap();
        assert_eq!(blank.status, FolderStatus::Invalid);
    }

    #[test]
    fn start_folders_are_remembered_per_host() {
        let mut cfg = IrisConfig::default();
        assert_eq!(start_dir(&cfg, None), None);

        assert!(remember_start_dir(&mut cfg, None, " /workspace/ "));
        assert!(remember_start_dir(&mut cfg, Some("host-remote"), "/srv/projects"));
        assert!(!remember_start_dir(&mut cfg, None, "/workspace"), "unchanged");
        assert!(!remember_start_dir(&mut cfg, None, "   "), "blank is ignored");

        assert_eq!(start_dir(&cfg, None).as_deref(), Some("/workspace"));
        assert_eq!(start_dir(&cfg, Some("  ")).as_deref(), Some("/workspace"));
        assert_eq!(start_dir(&cfg, Some("host-remote")).as_deref(), Some("/srv/projects"));
        assert_eq!(start_dir(&cfg, Some("host-other")), None);

        let json = serde_json::to_value(&cfg.ui).unwrap();
        assert_eq!(json["folderStartDirs"][THIS_COMPUTER_KEY], "/workspace");
    }
}
