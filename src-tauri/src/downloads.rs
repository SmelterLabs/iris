//! Downloads started inside the main Iris window.
//!
//! A download the page starts (a media player's **Download**, a link with a `download`
//! attribute) is saved where the webview would save it anyway, the user's Downloads folder,
//! and reported to the interface as `iris://download` so it can say so. The Browser tab's
//! page has its own handler in [`crate::browser`] and still refuses downloads.
//!
//! The event never carries the address the file came from: a media player's address is a
//! temporary capability. **Show in folder** reveals only a file this module saw finish.

use serde::Serialize;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

/// Event the interface listens to.
pub const DOWNLOAD_EVENT: &str = "iris://download";
/// Downloads in progress that are remembered; older ones are forgotten.
const MAX_PENDING: usize = 64;
/// Finished files that **Show in folder** may still reveal.
const MAX_FINISHED: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DownloadState {
    Started,
    Completed,
    Failed,
}

/// Payload of [`DOWNLOAD_EVENT`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadNotice {
    /// Same for the `started` and the final event of one download.
    pub id: u64,
    pub state: DownloadState,
    /// Name of the saved file (or of the file that was to be saved).
    pub file_name: String,
    /// Full path of the saved file; `None` while it is in progress and when it failed.
    pub path: Option<String>,
    pub success: bool,
}

struct Pending {
    id: u64,
    url: String,
    destination: PathBuf,
}

#[derive(Default)]
pub struct DownloadTracker {
    next_id: AtomicU64,
    pending: Mutex<VecDeque<Pending>>,
    finished: Mutex<VecDeque<PathBuf>>,
}

impl DownloadTracker {
    /// A download was requested. Its destination is left as the webview chose it.
    ///
    /// The engine resumes an interrupted download by requesting it again; a request for an
    /// address and destination that are still unfinished keeps the earlier id, so the
    /// interface goes on updating one note.
    pub fn requested(&self, url: &str, destination: &Path) -> DownloadNotice {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let resumed = pending
            .iter()
            .find(|p| p.url == url && p.destination == destination)
            .map(|p| p.id);
        let id = resumed.unwrap_or_else(|| self.next_id.fetch_add(1, Ordering::Relaxed) + 1);
        if resumed.is_none() {
            if pending.len() >= MAX_PENDING {
                pending.pop_front();
            }
            pending.push_back(Pending {
                id,
                url: url.to_string(),
                destination: destination.to_path_buf(),
            });
        }
        DownloadNotice {
            id,
            state: DownloadState::Started,
            file_name: file_name_for(Some(destination), None, url),
            path: None,
            success: false,
        }
    }

    /// A download ended. The earliest unfinished request for the same address is matched.
    pub fn finished(&self, url: &str, path: Option<&Path>, success: bool) -> DownloadNotice {
        let started = {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending
                .iter()
                .position(|p| p.url == url)
                .and_then(|i| pending.remove(i))
        };
        let notice = finished_notice(started.as_ref(), url, path, success, || {
            self.next_id.fetch_add(1, Ordering::Relaxed) + 1
        });
        if let Some(saved) = notice.path.as_ref().filter(|_| notice.success) {
            let mut finished = self.finished.lock().unwrap_or_else(|e| e.into_inner());
            if finished.len() >= MAX_FINISHED {
                finished.pop_front();
            }
            finished.push_back(PathBuf::from(saved));
        }
        notice
    }

    /// Whether `path` is a file a download of this run saved.
    pub fn is_finished_download(&self, path: &Path) -> bool {
        let finished = self.finished.lock().unwrap_or_else(|e| e.into_inner());
        finished.iter().any(|p| p == path)
    }
}

fn finished_notice(
    started: Option<&Pending>,
    url: &str,
    path: Option<&Path>,
    success: bool,
    new_id: impl FnOnce() -> u64,
) -> DownloadNotice {
    // macOS reports no path; the requested destination is where the file went.
    let saved = path
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(|| started.map(|p| p.destination.as_path()).filter(|p| !p.as_os_str().is_empty()));
    DownloadNotice {
        id: started.map_or_else(new_id, |p| p.id),
        state: if success { DownloadState::Completed } else { DownloadState::Failed },
        file_name: file_name_for(saved, started.map(|p| p.destination.as_path()), url),
        path: saved.filter(|_| success).map(|p| p.to_string_lossy().into_owned()),
        success,
    }
}

/// The name shown for a download: the saved file's, else the requested destination's, else
/// the last segment of an `http(s)` address, else a generic word.
fn file_name_for(saved: Option<&Path>, requested: Option<&Path>, url: &str) -> String {
    let from_path = |p: Option<&Path>| {
        p.and_then(Path::file_name)
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.trim().is_empty())
    };
    from_path(saved)
        .or_else(|| from_path(requested))
        .or_else(|| url_file_name(url))
        .unwrap_or_else(|| "file".to_string())
}

fn url_file_name(url: &str) -> Option<String> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let path = rest.split(['?', '#']).next()?;
    let (_, path) = path.split_once('/')?;
    let last = path.rsplit('/').next()?.trim();
    (!last.is_empty()).then(|| last.to_string())
}

/// The main window's download handler: report the download and let it go ahead.
#[cfg(feature = "desktop")]
pub fn handle(app: &tauri::AppHandle, event: tauri::webview::DownloadEvent<'_>) -> bool {
    use tauri::webview::DownloadEvent;
    use tauri::{Emitter, Manager};
    let Some(tracker) = app.try_state::<DownloadTracker>() else {
        return true;
    };
    let notice = match event {
        DownloadEvent::Requested { url, destination } => tracker.requested(url.as_str(), destination),
        DownloadEvent::Finished { url, path, success } => {
            tracker.finished(url.as_str(), path.as_deref(), success)
        }
        _ => return true,
    };
    let _ = app.emit_to(crate::browser::MAIN_LABEL, DOWNLOAD_EVENT, notice);
    true
}

/// Show a file a download of this run saved, selected in the platform file manager.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn reveal_download(
    tracker: tauri::State<'_, DownloadTracker>,
    path: String,
) -> Result<(), String> {
    let path = PathBuf::from(path);
    if !tracker.is_finished_download(&path) {
        return Err("Only a file Iris downloaded can be shown.".into());
    }
    if !path.is_file() {
        return Err("The downloaded file was moved or deleted.".into());
    }
    let (program, args) = crate::workspace_files::selection_command(&path);
    std::process::Command::new(program)
        .args(args)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not open the folder with {program}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn downloads() -> PathBuf {
        PathBuf::from("downloads")
    }

    #[test]
    fn a_finished_download_reports_the_saved_file_under_the_started_id() {
        let tracker = DownloadTracker::default();
        let url = "http://127.0.0.1:4100/media/0123abcd";
        let started = tracker.requested(url, &downloads().join("voice-note.mp3"));
        assert_eq!(started.state, DownloadState::Started);
        assert_eq!(started.file_name, "voice-note.mp3");
        assert_eq!(started.path, None);

        let saved = downloads().join("voice-note (1).mp3");
        let done = tracker.finished(url, Some(&saved), true);
        assert_eq!(
            serde_json::to_value(&done).unwrap(),
            json!({
                "id": started.id,
                "state": "completed",
                "fileName": "voice-note (1).mp3",
                "path": saved.to_string_lossy(),
                "success": true,
            })
        );
        assert!(tracker.is_finished_download(&saved));
    }

    #[test]
    fn a_failed_download_keeps_the_requested_name_and_no_path() {
        let tracker = DownloadTracker::default();
        let url = "https://files.example.test/clips/demo.mp4";
        let started = tracker.requested(url, &downloads().join("demo.mp4"));
        let failed = tracker.finished(url, None, false);
        assert_eq!(failed.id, started.id);
        assert_eq!(failed.state, DownloadState::Failed);
        assert_eq!(failed.file_name, "demo.mp4");
        assert_eq!(failed.path, None);
        assert!(!failed.success);
        assert!(!tracker.is_finished_download(&downloads().join("demo.mp4")));
    }

    #[test]
    fn a_missing_path_falls_back_to_the_requested_destination() {
        let tracker = DownloadTracker::default();
        let url = "https://files.example.test/a.wav";
        let dest = downloads().join("a.wav");
        tracker.requested(url, &dest);
        let done = tracker.finished(url, Some(Path::new("")), true);
        assert_eq!(done.path.as_deref(), Some(dest.to_string_lossy().as_ref()));
        assert!(tracker.is_finished_download(&dest));
    }

    #[test]
    fn an_unmatched_finish_gets_a_new_id_and_a_name_from_the_address() {
        let tracker = DownloadTracker::default();
        let first = tracker.requested("https://files.example.test/one.ogg", &downloads().join("one.ogg"));
        let other = tracker.finished("https://files.example.test/dir/two.ogg?x=1#t", None, false);
        assert_ne!(other.id, first.id);
        assert_eq!(other.file_name, "two.ogg");
        let blob = tracker.finished("blob:https://app.example.test/1234", None, false);
        assert_eq!(blob.file_name, "file");
    }

    #[test]
    fn a_resumed_download_keeps_its_id_and_one_entry() {
        let tracker = DownloadTracker::default();
        let url = "https://files.example.test/big.mp4";
        let dest = downloads().join("big.mp4");
        let first = tracker.requested(url, &dest);
        let again = tracker.requested(url, &dest);
        assert_eq!(again.id, first.id);
        assert_eq!(tracker.pending.lock().unwrap().len(), 1);
        assert_eq!(tracker.finished(url, Some(&dest), true).id, first.id);
        assert!(tracker.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn two_downloads_of_one_address_finish_in_order() {
        let tracker = DownloadTracker::default();
        let url = "https://files.example.test/same.mp3";
        let a = tracker.requested(url, &downloads().join("same.mp3"));
        let b = tracker.requested(url, &downloads().join("same (1).mp3"));
        assert_eq!(tracker.finished(url, None, false).id, a.id);
        assert_eq!(tracker.finished(url, None, false).id, b.id);
    }

    #[test]
    fn only_files_a_download_saved_can_be_revealed() {
        let tracker = DownloadTracker::default();
        assert!(!tracker.is_finished_download(Path::new("anything.txt")));
    }
}
