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
    if !is_own_dir(dir) {
        return 0;
    }
    let mut total = 0u64;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let Ok(entries) = fs::read_dir(&current) else { continue };
        for entry in entries.flatten() {
            // `DirEntry::file_type` and `DirEntry::metadata` never follow symlinks (and on
            // Windows reuse `WIN32_FIND_DATAW` from `FindNextFileW` without per-file opens).
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                stack.push(entry.path());
            } else if let Ok(meta) = entry.metadata() {
                if !meta.is_symlink() && !meta.is_dir() {
                    total = total.saturating_add(meta.len());
                }
            }
        }
    }
    total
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

    #[test]
    fn size_of_handles_missing_empty_single_file_and_deep_nesting() {
        let temp = tempfile::tempdir().unwrap();
        assert_eq!(size_of(&temp.path().join("missing")), 0);

        let single = temp.path().join("single.bin");
        fs::write(&single, b"1234567890").unwrap();
        assert_eq!(size_of(&single), 0);

        let empty_root = temp.path().join(ROOT_DIR);
        fs::create_dir_all(empty_root.join("profile")).unwrap();
        assert_eq!(size_of(&empty_root.join("profile")), 0);
        assert_eq!(find(&empty_root).unwrap().bytes, 0);

        let deep_root = temp.path().join("deep");
        let mut cur = deep_root.clone();
        let mut expected = 0u64;
        for depth in 0..70 {
            cur = cur.join("d");
            fs::create_dir_all(&cur).unwrap();
            if depth % 10 == 0 {
                let data = format!("depth-{depth:02}");
                fs::write(cur.join("f.dat"), &data).unwrap();
                expected += data.len() as u64;
            }
        }
        fs::write(cur.join("leaf.dat"), b"leaf-bytes").unwrap();
        expected += 10;
        assert_eq!(size_of(&deep_root), expected);
    }

    #[cfg(unix)]
    #[test]
    fn nested_links_and_cycles_are_not_counted_or_followed() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let external = temp.path().join("external");
        fs::create_dir_all(&external).unwrap();
        let external_file = external.join("big.bin");
        fs::write(&external_file, vec![b'z'; 16_384]).unwrap();

        let root = temp.path().join(ROOT_DIR);
        let profile = root.join("profile");
        write(profile.join("real.dat"), "12345678");
        symlink(&external_file, profile.join("file-link")).unwrap();
        symlink(&external, profile.join("dir-link")).unwrap();
        symlink(&profile, profile.join("cycle-link")).unwrap();
        symlink(temp.path().join("gone"), profile.join("broken-link")).unwrap();

        let root_link = temp.path().join("root-link");
        symlink(&profile, &root_link).unwrap();
        assert_eq!(size_of(&root_link), 0);

        assert_eq!(size_of(&profile), 8);
        assert_eq!(find(&root).unwrap().bytes, 8);
        delete(&root).unwrap();
        assert!(external_file.exists());
    }

    #[cfg(windows)]
    fn make_junction(target: &Path, link: &Path) {
        let output = std::process::Command::new("cmd")
            .args(["/D", "/C", "mklink", "/J"])
            .args([link, target])
            .output()
            .unwrap();
        assert!(output.status.success(), "mklink /J failed: {output:?}");
    }

    #[cfg(windows)]
    fn try_windows_symlink(target: &Path, link: &Path, dir: bool) -> bool {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        const PRIVILEGE_NOT_HELD: i32 = 1314;
        let res = if dir { symlink_dir(target, link) } else { symlink_file(target, link) };
        match res {
            Ok(()) => true,
            Err(err) if err.raw_os_error() == Some(PRIVILEGE_NOT_HELD) => false,
            Err(err) => panic!("unexpected symlink error: {err}"),
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_junctions_symlinks_and_cycles_are_not_counted_or_followed() {
        let temp = tempfile::tempdir().unwrap();
        let external = temp.path().join("external");
        fs::create_dir_all(&external).unwrap();
        let external_file = external.join("big.bin");
        fs::write(&external_file, vec![b'z'; 16_384]).unwrap();

        // Top-level profile junction is ignored and never deletes the external target.
        let junc_root = temp.path().join("browser-junc");
        fs::create_dir_all(&junc_root).unwrap();
        make_junction(&external, &junc_root.join("profile"));
        assert_eq!(find(&junc_root), None);
        delete(&junc_root).unwrap();
        assert!(external_file.exists());

        // Nested junctions, cycles, broken junctions, and optional symlinks are skipped.
        let root = temp.path().join(ROOT_DIR);
        let profile = root.join("profile");
        write(profile.join("real.dat"), "12345678");
        make_junction(&external, &profile.join("junc-ext"));
        make_junction(&profile, &profile.join("junc-cycle"));
        let vanished = temp.path().join("vanished");
        fs::create_dir_all(&vanished).unwrap();
        make_junction(&vanished, &profile.join("junc-broken"));
        fs::remove_dir(&vanished).unwrap();

        if try_windows_symlink(&external_file, &profile.join("sym-file.bin"), false) {
            assert!(try_windows_symlink(&external, &profile.join("sym-dir"), true));
            assert!(try_windows_symlink(&profile, &profile.join("sym-cycle"), true));
        }

        // A junction passed directly as the root to `size_of` is not followed.
        let root_junction = temp.path().join("root-junction");
        make_junction(&profile, &root_junction);
        assert_eq!(size_of(&root_junction), 0);

        assert_eq!(size_of(&profile), 8);
        assert_eq!(find(&root).unwrap().bytes, 8);
        delete(&root).unwrap();
        assert!(external_file.exists());
        let _ = fs::remove_dir(&root_junction);
        let _ = fs::remove_dir(&junc_root.join("profile"));
    }

    #[cfg(windows)]
    #[test]
    fn size_of_reuses_directory_listing_metadata_without_per_file_opens() {
        #[repr(C)]
        #[derive(Default)]
        struct IoCounters {
            read_op_count: u64,
            write_op_count: u64,
            other_op_count: u64,
            read_transfer_count: u64,
            write_transfer_count: u64,
            other_transfer_count: u64,
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn GetCurrentProcess() -> *mut core::ffi::c_void;
            fn GetProcessIoCounters(
                process: *mut core::ffi::c_void,
                counters: *mut IoCounters,
            ) -> i32;
        }

        fn other_io_ops() -> u64 {
            let mut counters = IoCounters::default();
            let ok = unsafe { GetProcessIoCounters(GetCurrentProcess(), &mut counters) };
            assert_ne!(ok, 0);
            counters.other_op_count
        }

        let temp = tempfile::tempdir().unwrap();
        let cache = temp.path().join("profile").join("cache");
        fs::create_dir_all(&cache).unwrap();
        const FILE_COUNT: usize = 1_000;
        let mut expected = 0u64;
        for i in 0..FILE_COUNT {
            let payload = b"cache-entry-payload";
            fs::write(cache.join(format!("entry_{i:04}.dat")), payload).unwrap();
            expected += payload.len() as u64;
        }

        // Take the minimum delta across passes to filter out concurrent test-thread I/O.
        // Calling `fs::symlink_metadata` per entry performs >= 4,000 kernel metadata I/O ops
        // (~4/file); reusing `DirEntry` metadata from `FindNextFileW` takes ~25 ops total.
        let mut min_ops = u64::MAX;
        for _ in 0..7 {
            let before = other_io_ops();
            assert_eq!(size_of(&cache), expected);
            let delta = other_io_ops().saturating_sub(before);
            min_ops = min_ops.min(delta);
        }
        assert!(
            min_ops < FILE_COUNT as u64,
            "expected directory-listing reuse (< 1 I/O op/file for {FILE_COUNT} files), observed {min_ops}"
        );
    }
}
