//! Data of the Browser tab that earlier versions of Iris had.
//!
//! Up to 0.4.1 the desktop app for Windows could show a web page beside the chat. Its cookies,
//! site storage, cache and added extensions stay on disk after an update. Iris never deletes them
//! by itself: **Settings → About** names the folder while it is there and offers to delete it.

use crate::AppState;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::State;

const ROOT_DIR: &str = "browser";
/// The only two folders the Browser tab wrote. Anything else beside them is not Iris's to delete.
const OWN_DIRS: [&str; 2] = ["profile", "extensions"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserLeftovers {
    /// Folder that holds the data.
    pub path: String,
    pub bytes: u64,
}

/// Where the Browser tab kept its data: beside the config file when a config path was given by
/// hand, otherwise in the machine-local Iris data directory.
fn root_for(config_path: &Path, overridden: bool, local_data_dir: Option<PathBuf>) -> PathBuf {
    let base = match local_data_dir {
        Some(dir) if !overridden => dir,
        _ => config_path.parent().map(Path::to_path_buf).unwrap_or_default(),
    };
    base.join(ROOT_DIR)
}

fn root(config_path: &Path) -> PathBuf {
    let overridden = std::env::var(crate::config::CONFIG_PATH_ENV)
        .is_ok_and(|value| !value.trim().is_empty());
    let local = directories::ProjectDirs::from("dev", "iris", "Iris")
        .map(|dirs| dirs.data_local_dir().to_path_buf());
    root_for(config_path, overridden, local)
}

/// Whether `path` is a real folder. A link to one is not: deleting must stay inside the root.
fn is_own_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir() && !meta.is_symlink())
}

fn own_dirs(root: &Path) -> Vec<PathBuf> {
    if !is_own_dir(root) {
        return Vec::new();
    }
    OWN_DIRS.iter().map(|name| root.join(name)).filter(|dir| is_own_dir(dir)).collect()
}

/// Size of the files below `dir`, without following links. What cannot be read counts as nothing.
fn size_of(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else { return 0 };
    entries
        .flatten()
        .filter_map(|entry| fs::symlink_metadata(entry.path()).ok().map(|meta| (entry.path(), meta)))
        .map(|(path, meta)| match (meta.is_symlink(), meta.is_dir()) {
            (true, _) => 0,
            (_, true) => size_of(&path),
            _ => meta.len(),
        })
        .sum()
}

fn find(root: &Path) -> Option<BrowserLeftovers> {
    let dirs = own_dirs(root);
    (!dirs.is_empty()).then(|| BrowserLeftovers {
        path: root.to_string_lossy().into_owned(),
        bytes: dirs.iter().map(|dir| size_of(dir)).sum(),
    })
}

fn delete(root: &Path) -> Result<(), String> {
    for dir in own_dirs(root) {
        fs::remove_dir_all(&dir)
            .map_err(|err| format!("{} could not be deleted: {err}", dir.display()))?;
    }
    // Only an empty folder goes; files someone else put there keep it.
    if is_own_dir(root) {
        let _ = fs::remove_dir(root);
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_leftovers(state: State<'_, AppState>) -> Result<Option<BrowserLeftovers>, String> {
    let root = root(&state.config_path);
    tokio::task::spawn_blocking(move || find(&root)).await.map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn browser_leftovers_delete(state: State<'_, AppState>) -> Result<(), String> {
    let root = root(&state.config_path);
    tokio::task::spawn_blocking(move || delete(&root)).await.map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: PathBuf, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn the_folder_is_where_the_browser_tab_kept_it() {
        let config = Path::new("/home/alex/config/config.json");
        let local = Some(PathBuf::from("/home/alex/local"));
        assert_eq!(root_for(config, false, local.clone()), Path::new("/home/alex/local/browser"));
        assert_eq!(root_for(config, true, local), Path::new("/home/alex/config/browser"));
        assert_eq!(root_for(config, false, None), Path::new("/home/alex/config/browser"));
    }

    #[test]
    fn nothing_is_reported_without_the_two_folders() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join(ROOT_DIR);
        assert_eq!(find(&root), None);
        write(root.join("notes.txt"), "someone else's");
        assert_eq!(find(&root), None);
        assert!(delete(&root).is_ok());
        assert!(root.join("notes.txt").exists());
    }

    #[test]
    fn the_size_covers_both_folders_and_deleting_removes_everything() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join(ROOT_DIR);
        write(root.join("profile/EBWebView/Default/History"), "12345");
        write(root.join("extensions/index.json"), "123");
        let found = find(&root).unwrap();
        assert_eq!((found.path, found.bytes), (root.to_string_lossy().into_owned(), 8));
        delete(&root).unwrap();
        assert!(!root.exists());
        assert!(temp.path().exists());
    }

    #[test]
    fn a_file_iris_did_not_write_keeps_its_folder() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join(ROOT_DIR);
        write(root.join("profile/Cookies"), "1");
        write(root.join("mine/keep.txt"), "2");
        delete(&root).unwrap();
        assert!(!root.join("profile").exists());
        assert!(root.join("mine/keep.txt").exists());
        assert_eq!(find(&root), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_neither_reported_nor_followed() {
        let temp = tempfile::tempdir().unwrap();
        let elsewhere = temp.path().join("elsewhere");
        write(elsewhere.join("keep.txt"), "keep");
        let root = temp.path().join(ROOT_DIR);
        fs::create_dir_all(&root).unwrap();
        std::os::unix::fs::symlink(&elsewhere, root.join("profile")).unwrap();
        assert_eq!(find(&root), None);
        delete(&root).unwrap();
        assert!(elsewhere.join("keep.txt").exists());
    }
}
