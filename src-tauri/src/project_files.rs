//! Finding files and folders inside a session's project folder, for the project file picker and
//! the `@` mention list.
//!
//! A folder on this computer is walked directly. A folder on another computer is searched by the
//! optional `iris-gateway-bridge` route `GET /api/iris/fs/files`, which follows the same rules; a
//! gateway without the plugin is reported as `no_bridge` so the UI can leave the feature out for
//! that host.
//!
//! Only names and sizes are read. No file is opened. Folders that usually hold keys are named but
//! not searched, and a link to another computer is listed without being followed.

use crate::attachment_send::resolve_host_path;
use crate::config::IrisConfig;
use crate::deploy::is_local_base_url;
use crate::folders::{classify_response, FolderStatus};
use crate::gateway::{GatewayClient, GatewayError};
use crate::local_links;
use crate::secret_files::in_refused_folder;
use crate::workspace_files::is_network_path;
use reqwest::Method;
use serde::Serialize;
use serde_json::Value;
use std::collections::VecDeque;
use std::fs;
use std::path::Path;

const ROUTE: &str = "/api/iris/fs/files";
pub const DEFAULT_LIMIT: usize = 200;
pub const MAX_LIMIT: usize = 500;
const MAX_SCAN: usize = 20_000;
const MAX_DEPTH: usize = 12;
const MAX_PATH_CHARS: usize = 4096;
const NETWORK_REASON: &str = "Folders on a network share are not searched.";
const REFUSED_REASON: &str = "Iris does not search folders that usually hold passwords or keys.";

/// Folders that hold build output, dependencies or tool state: never worth listing.
const SKIPPED_FOLDERS: &[&str] = &[
    ".git", "node_modules", "target", "dist", "build", "out", ".venv", "venv", "env", "__pycache__",
    ".next", ".nuxt", ".svelte-kit", ".cache", ".idea", ".vscode", ".gradle", ".mypy_cache",
    ".pytest_cache", ".tox", "coverage",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectEntry {
    /// Path below the project folder, with forward slashes.
    pub path: String,
    pub name: String,
    /// `file` or `folder`.
    pub kind: String,
    pub size: Option<u64>,
    /// Absolute path on the host the project folder is on.
    pub host_path: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFilesOutcome {
    pub status: FolderStatus,
    pub message: Option<String>,
    pub root: String,
    pub entries: Vec<ProjectEntry>,
    /// More matched, or the folder was too large to walk completely.
    pub truncated: bool,
}

fn failed(status: FolderStatus, message: Option<String>, root: &str) -> ProjectFilesOutcome {
    ProjectFilesOutcome {
        status,
        message,
        root: root.to_string(),
        entries: Vec::new(),
        truncated: false,
    }
}

#[cfg(windows)]
fn is_hidden(name: &str, meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN_OR_SYSTEM: u32 = 0x2 | 0x4;
    name.starts_with('.') || meta.file_attributes() & HIDDEN_OR_SYSTEM != 0
}

#[cfg(not(windows))]
fn is_hidden(name: &str, _meta: &fs::Metadata) -> bool {
    name.starts_with('.')
}

fn skipped(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    SKIPPED_FOLDERS.contains(&lower.as_str())
}

struct Found {
    path: String,
    name: String,
    is_dir: bool,
    size: Option<u64>,
}

/// Everything under `root`, shallowest first; inside one folder, folders before files, each by
/// name. Symbolic links to folders are not followed. Returns the entries and whether the walk
/// was cut short.
fn walk(root: &Path, show_hidden: bool, max_scan: usize, max_depth: usize) -> (Vec<Found>, bool) {
    let mut found = Vec::new();
    let mut truncated = false;
    let mut queue: VecDeque<(std::path::PathBuf, String, usize)> = VecDeque::new();
    queue.push_back((local_links::exact(root), String::new(), 0));
    let mut scanned = 0usize;

    'folders: while let Some((dir, prefix, depth)) = queue.pop_front() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        let mut here: Vec<Found> = Vec::new();
        for entry in entries.flatten() {
            scanned += 1;
            if scanned > max_scan {
                truncated = true;
                found.append(&mut sort_folder(here));
                break 'folders;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
            let Ok(file_type) = entry.file_type() else { continue };
            // `metadata` of a directory entry does not follow a link.
            let Ok(meta) = entry.metadata() else { continue };
            if !show_hidden && is_hidden(&name, &meta) {
                continue;
            }
            let look = local_links::look(&entry, &meta);
            if file_type.is_symlink() && look.as_ref().is_ok_and(|look| look.is_dir) {
                continue;
            }
            let is_dir = file_type.is_dir();
            if is_dir && skipped(&name) {
                continue;
            }
            let path = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            here.push(Found {
                path,
                name,
                is_dir,
                size: look.map_or((!is_dir).then_some(meta.len()), |look| look.size),
            });
        }
        let here = sort_folder(here);
        for item in &here {
            // The folders above it were judged before they were entered.
            if item.is_dir && !in_refused_folder(Path::new(&item.name)) {
                if depth + 1 < max_depth {
                    queue.push_back((dir.join(&item.name), item.path.clone(), depth + 1));
                } else {
                    truncated = true;
                }
            }
        }
        found.extend(here);
    }
    (found, truncated)
}

fn sort_folder(mut items: Vec<Found>) -> Vec<Found> {
    items.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    items
}

/// Whether a folder is, or lies in, one that usually holds keys. Where it really is decides, not the
/// way there. Fails when a link leads to another computer.
fn is_refused_root(root: &Path) -> std::io::Result<bool> {
    match local_links::canonicalize(root) {
        Ok(real) => Ok(in_refused_folder(&real)),
        Err(e) if local_links::leads_away(&e) => Err(e),
        // Windows has no canonical path for a folder on some virtual drives.
        Err(_) => Ok(in_refused_folder(root) || local_links::places(root).iter().any(|real| in_refused_folder(real))),
    }
}

/// Search the files and folders under a folder on this computer.
///
/// Every word of `query` must occur in an entry's relative path, ignoring case. Matches whose name
/// contains every word come first, then shorter paths. An empty query lists the folder top down.
pub fn search_local(root: &str, query: &str, limit: usize, show_hidden: bool) -> ProjectFilesOutcome {
    search_local_with(root, query, limit, show_hidden, MAX_SCAN, MAX_DEPTH)
}

pub fn search_local_with(
    root: &str,
    query: &str,
    limit: usize,
    show_hidden: bool,
    max_scan: usize,
    max_depth: usize,
) -> ProjectFilesOutcome {
    let root = crate::folders::clean_path(root);
    if root.is_empty() || root.chars().count() > MAX_PATH_CHARS || root.contains('\0') {
        return failed(FolderStatus::Invalid, None, &root);
    }
    let root_path = Path::new(&root);
    if !root_path.is_absolute() {
        return failed(FolderStatus::Invalid, None, &root);
    }
    let on_network = || failed(FolderStatus::Invalid, Some(NETWORK_REASON.to_string()), &root);
    if cfg!(windows) && is_network_path(&root) {
        return on_network();
    }
    match is_refused_root(root_path) {
        Ok(false) => {}
        Ok(true) => return failed(FolderStatus::Denied, Some(REFUSED_REASON.to_string()), &root),
        Err(_) => return on_network(),
    }
    match fs::metadata(root_path) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return failed(FolderStatus::NotADirectory, None, &root),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return failed(FolderStatus::Missing, None, &root),
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            return failed(FolderStatus::Denied, None, &root)
        }
        Err(_) => return failed(FolderStatus::Invalid, None, &root),
    }

    let limit = limit.clamp(1, MAX_LIMIT);
    let (all, mut truncated) = walk(root_path, show_hidden, max_scan, max_depth);
    let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    let mut matches: Vec<Found> = if words.is_empty() {
        all
    } else {
        let mut hits: Vec<Found> = all
            .into_iter()
            .filter(|f| {
                let path = f.path.to_lowercase();
                words.iter().all(|w| path.contains(w))
            })
            .collect();
        hits.sort_by_cached_key(|f| {
            let name = f.name.to_lowercase();
            (
                !words.iter().all(|w| name.contains(w)),
                f.path.matches('/').count(),
                f.path.len(),
                f.path.to_lowercase(),
            )
        });
        hits
    };
    if matches.len() > limit {
        matches.truncate(limit);
        truncated = true;
    }
    let top = local_links::exact(root_path);
    let entries = matches
        .into_iter()
        .map(|f| {
            let size = if f.is_dir {
                None
            } else {
                let mut found_at = top.clone();
                found_at.extend(f.path.split('/'));
                local_links::size_now(&found_at, f.size)
            };
            ProjectEntry {
                size,
                host_path: resolve_host_path(Some(&root), &f.path).unwrap_or_else(|| f.path.clone()),
                path: f.path,
                name: f.name,
                kind: if f.is_dir { "folder" } else { "file" }.to_string(),
            }
        })
        .collect();
    ProjectFilesOutcome {
        status: FolderStatus::Ok,
        message: None,
        root,
        entries,
        truncated,
    }
}

fn text(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.chars().count() <= MAX_PATH_CHARS && !s.contains('\0'))
        .map(ToString::to_string)
}

/// Rebuild the plugin's answer from an allow-list of fields. A relative path that tries to leave
/// the folder is dropped.
pub fn parse_remote_listing(raw: &Value, asked_root: &str) -> Option<(String, Vec<ProjectEntry>, bool)> {
    let root = text(raw.get("root")).unwrap_or_else(|| asked_root.to_string());
    let rows = raw.get("entries").and_then(Value::as_array)?;
    let entries = rows
        .iter()
        .filter_map(|row| {
            let path = text(row.get("path"))?.replace('\\', "/");
            if path.starts_with('/') || path.split('/').any(|part| part == ".." || part.is_empty()) {
                return None;
            }
            let kind = match row.get("kind").and_then(Value::as_str) {
                Some("folder") => "folder",
                Some("file") => "file",
                _ => return None,
            };
            Some(ProjectEntry {
                host_path: resolve_host_path(Some(&root), &path)?,
                name: text(row.get("name")).unwrap_or_else(|| path.rsplit('/').next().unwrap_or(&path).to_string()),
                kind: kind.to_string(),
                size: row.get("size").and_then(Value::as_u64),
                path,
            })
        })
        .take(MAX_LIMIT)
        .collect();
    let truncated = raw.get("truncated").and_then(Value::as_bool).unwrap_or(false);
    Some((root, entries, truncated))
}

fn describe_gateway_error(err: &GatewayError) -> String {
    match err {
        GatewayError::MissingSecret { .. } => {
            "No access token is stored for this host. Add one under Settings, Hosts & gateways.".to_string()
        }
        GatewayError::Http(_) => "The host did not answer. Check that its gateway is running.".to_string(),
        other => other.to_string(),
    }
}

/// Search a folder on another computer through the bridge plugin.
pub async fn search_remote(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    root: &str,
    query: &str,
    limit: usize,
    show_hidden: bool,
) -> ProjectFilesOutcome {
    let limit_text = limit.clamp(1, MAX_LIMIT).to_string();
    let params = [
        ("root", root),
        ("q", query),
        ("limit", limit_text.as_str()),
        ("hidden", if show_hidden { "1" } else { "0" }),
    ];
    let (status, body) = match gateway.agent_call_raw(cfg, agent_id, Method::GET, ROUTE, &params).await {
        Ok(answer) => answer,
        Err(err) => return failed(FolderStatus::Unreachable, Some(describe_gateway_error(&err)), root),
    };
    let (status, message) = classify_response(status, &body);
    if status != FolderStatus::Ok {
        return failed(status, message, root);
    }
    match parse_remote_listing(&body, root) {
        Some((root, entries, truncated)) => ProjectFilesOutcome {
            status: FolderStatus::Ok,
            message: None,
            root,
            entries,
            truncated,
        },
        None => failed(
            FolderStatus::Unreachable,
            Some("The host sent an answer Iris could not read.".to_string()),
            root,
        ),
    }
}

/// Search the project folder where it lives: this computer for an agent whose gateway address is a
/// loopback address, otherwise that agent's host.
pub async fn search_project_files(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    root: &str,
    query: &str,
    limit: usize,
    show_hidden: bool,
) -> Result<ProjectFilesOutcome, String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if is_local_base_url(&host.base_url) {
        let (root, query) = (root.to_string(), query.to_string());
        return tokio::task::spawn_blocking(move || search_local(&root, &query, limit, show_hidden))
            .await
            .map_err(|e| e.to_string());
    }
    Ok(search_remote(gateway, cfg, agent_id, root.trim(), query, limit, show_hidden).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    /// An invented project: sources, docs, a dependency folder and a hidden folder.
    fn project() -> tempfile::TempDir {
        let dir = tempdir().unwrap();
        let root = dir.path();
        for folder in ["src/lib", "docs", "node_modules/pkg", ".git/objects", ".config", "Target"] {
            fs::create_dir_all(root.join(folder)).unwrap();
        }
        for (file, body) in [
            ("README.md", "# Demo"),
            ("src/app.ts", "export {}"),
            ("src/lib/app-utils.ts", "export {}"),
            ("src/lib/notes.txt", "notes"),
            ("docs/app guide.md", "guide"),
            ("node_modules/pkg/app.js", "x"),
            (".git/objects/app", "x"),
            (".config/app.toml", "x"),
            ("Target/app.o", "x"),
        ] {
            fs::write(root.join(file), body).unwrap();
        }
        dir
    }

    fn paths(outcome: &ProjectFilesOutcome) -> Vec<&str> {
        outcome.entries.iter().map(|e| e.path.as_str()).collect()
    }

    #[test]
    fn folders_that_hold_keys_are_named_and_never_searched() {
        use crate::secret_files::tests::link_folder;
        let dir = project();
        let root = dir.path();
        for name in [".ssh", ".aws", ".gnupg", ".kube", ".docker", "docs/.SSH", "docs/ssh"] {
            fs::create_dir_all(root.join(name).join("nested")).unwrap();
            fs::write(root.join(name).join("nested/demo-key"), "invented").unwrap();
        }
        let search = |folder: &Path, query: &str| search_local(&folder.display().to_string(), query, 200, true);
        assert_eq!(paths(&search(root, ".ssh")), vec![".ssh", "docs/.SSH"]);
        assert_eq!(paths(&search(root, "demo-key")), vec!["docs/ssh/nested/demo-key"]);

        link_folder(&root.join(".ssh"), &root.join("plain-name"));
        for name in [".ssh", ".aws/nested", "docs/.SSH", "src/../.kube", "plain-name", "plain-name/nested"] {
            let refused = search(&root.join(name), "");
            assert_eq!(refused.status, FolderStatus::Denied, "{name}");
            assert!(refused.entries.is_empty() && refused.message.is_some(), "{name}");
        }
        // Where the folder really is decides, not the way there.
        link_folder(&root.join("src"), &root.join(".ssh").join("work"));
        assert_eq!(paths(&search(&root.join(".ssh/work"), "notes")), vec!["lib/notes.txt"]);
    }

    #[test]
    fn an_empty_query_lists_the_folder_top_down() {
        let dir = project();
        let listed = search_local(&dir.path().display().to_string(), "", 200, false);
        assert_eq!(listed.status, FolderStatus::Ok);
        assert_eq!(
            paths(&listed),
            vec![
                "docs",
                "src",
                "README.md",
                "docs/app guide.md",
                "src/lib",
                "src/app.ts",
                "src/lib/app-utils.ts",
                "src/lib/notes.txt",
            ]
        );
        assert!(!listed.truncated);
        let readme = listed.entries.iter().find(|e| e.path == "README.md").unwrap();
        assert_eq!((readme.kind.as_str(), readme.size), ("file", Some(6)));
        assert_eq!(readme.host_path, dir.path().join("README.md").display().to_string());
        let src = listed.entries.iter().find(|e| e.path == "src").unwrap();
        assert_eq!((src.kind.as_str(), src.size), ("folder", None));
    }

    #[test]
    fn every_word_must_match_and_names_rank_first() {
        let dir = project();
        let root = dir.path().display().to_string();
        let hits = search_local(&root, "APP", 200, false);
        assert_eq!(
            paths(&hits),
            vec!["src/app.ts", "docs/app guide.md", "src/lib/app-utils.ts"],
            "dependency, git, build and hidden folders are never searched"
        );
        assert_eq!(paths(&search_local(&root, "lib ts", 200, false)), vec!["src/lib/app-utils.ts"]);
        assert_eq!(paths(&search_local(&root, "guide docs", 200, false)), vec!["docs/app guide.md"]);
        assert!(search_local(&root, "nothing-like-this", 200, false).entries.is_empty());
    }

    #[test]
    fn hidden_entries_are_listed_only_on_request_and_git_never() {
        let dir = project();
        let root = dir.path().display().to_string();
        let shown = search_local(&root, "app", 200, true);
        assert!(paths(&shown).contains(&".config/app.toml"));
        assert!(!paths(&shown).iter().any(|p| p.starts_with(".git/") || p.starts_with("node_modules/")));
    }

    /// Opening every entry is most of the time a search of a large folder takes.
    #[test]
    fn only_the_files_that_are_shown_are_opened() {
        let dir = tempdir().unwrap();
        for n in 0..300 {
            let folder = dir.path().join(format!("part{}", n / 100));
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join(format!("file{n:03}.ts")), "export {}").unwrap();
        }
        let root = dir.path().display().to_string();
        let opened = |query: &str, limit: usize| {
            local_links::OPENED.set(0);
            let found = search_local(&root, query, limit, true).entries;
            (found.len(), local_links::OPENED.get())
        };
        assert_eq!(opened("file123", 200), (1, 1));
        assert_eq!(opened("file", 30), (30, 30));
        assert_eq!(opened("nothing-like-this", 200), (0, 0));

        local_links::OPENED.set(0);
        let part = dir.path().join("part0").display().to_string();
        assert_eq!(crate::workspace_files::list_local_dir_with_limit(&part, 7).entries.len(), 7);
        assert_eq!(local_links::OPENED.get(), 7);
    }

    /// Windows does not keep these sizes up to date in the folder.
    #[test]
    fn a_size_is_read_from_the_file_itself() {
        let dir = project();
        let root = dir.path();
        let far = tempdir().unwrap();
        fs::write(far.path().join("first.md"), "1").unwrap();
        fs::hard_link(far.path().join("first.md"), root.join("src/second.md")).unwrap();
        fs::write(far.path().join("first.md"), "longer now").unwrap();
        let mut growing = fs::File::create(root.join("src/growing.log")).unwrap();
        std::io::Write::write_all(&mut growing, b"not closed yet").unwrap();

        let searched = search_local(&root.display().to_string(), "src", 200, false).entries;
        let listed = crate::workspace_files::list_local_dir(&root.join("src").display().to_string()).entries;
        for (name, size) in [("second.md", 10), ("growing.log", 14)] {
            assert_eq!(searched.iter().find(|e| e.name == name).unwrap().size, Some(size), "{name}");
            assert_eq!(listed.iter().find(|e| e.name == name).unwrap().size, Some(size), "{name}");
        }
    }

    #[test]
    fn limits_report_that_more_exists() {
        let dir = project();
        let root = dir.path().display().to_string();
        let limited = search_local(&root, "", 3, false);
        assert_eq!(limited.entries.len(), 3);
        assert!(limited.truncated);
        let shallow = search_local_with(&root, "", 200, false, 20_000, 1);
        assert_eq!(paths(&shallow), vec!["docs", "src", "README.md"]);
        assert!(shallow.truncated);
        let cut = search_local_with(&root, "", 200, false, 2, 12);
        assert!(cut.truncated && cut.entries.len() <= 2);
    }

    #[test]
    fn a_root_that_is_not_a_usable_folder_is_reported() {
        let dir = project();
        let file = dir.path().join("README.md").display().to_string();
        assert_eq!(search_local(&file, "", 10, false).status, FolderStatus::NotADirectory);
        let missing = dir.path().join("nowhere").display().to_string();
        assert_eq!(search_local(&missing, "", 10, false).status, FolderStatus::Missing);
        for bad in ["", "demo-app", "./demo-app"] {
            assert_eq!(search_local(bad, "", 10, false).status, FolderStatus::Invalid, "{bad:?}");
        }
    }

    #[test]
    fn the_remote_answer_is_rebuilt_from_allow_listed_fields() {
        let raw = serde_json::json!({
            "root": "/workspace/demo-app",
            "separator": "/",
            "entries": [
                {"path": "src/app.ts", "name": "app.ts", "kind": "file", "size": 9, "content": "leak"},
                {"path": "src", "name": "src", "kind": "folder", "size": null},
                {"path": "../outside.txt", "name": "outside.txt", "kind": "file"},
                {"path": "/etc/hosts", "name": "hosts", "kind": "file"},
                {"path": "docs\\guide.md", "kind": "file"},
                {"path": "odd", "name": "odd", "kind": "socket"},
                {"name": "no-path", "kind": "file"}
            ],
            "truncated": true,
            "scanned": 7
        });
        let (root, entries, truncated) = parse_remote_listing(&raw, "/asked").unwrap();
        assert_eq!(root, "/workspace/demo-app");
        assert!(truncated);
        let listed: Vec<(&str, &str, &str)> = entries
            .iter()
            .map(|e| (e.path.as_str(), e.kind.as_str(), e.host_path.as_str()))
            .collect();
        assert_eq!(
            listed,
            vec![
                ("src/app.ts", "file", "/workspace/demo-app/src/app.ts"),
                ("src", "folder", "/workspace/demo-app/src"),
                ("docs/guide.md", "file", "/workspace/demo-app/docs/guide.md"),
            ]
        );
        assert_eq!(entries[2].name, "guide.md");
        assert!(!serde_json::to_string(&entries).unwrap().contains("leak"));
        assert!(parse_remote_listing(&serde_json::json!({"root": "/w"}), "/w").is_none());
    }
}
