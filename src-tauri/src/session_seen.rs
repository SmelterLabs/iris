//! Seen markers for the unread state of the session list.
//!
//! For each session, Iris remembers the last activity that was seen on this installation.
//! The markers live in `session-seen.json` beside `config.json`: they are local interface
//! state, hold no secret, and are never sent to a gateway. The webview decides what is
//! unread; this module only loads and stores the map.

use crate::AppState;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use crate::IrisState as State;

pub const SESSION_SEEN_FILE: &str = "session-seen.json";

/// Upper bound on stored markers, so a faulty caller cannot grow the file without limit.
const MAX_MARKERS: usize = 20_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeenMarker {
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub message_count: u64,
    /// The user marked the session as unread.
    #[serde(default, skip_serializing_if = "is_false")]
    pub manual_unread: bool,
    /// Marked as unread while in view: kept until the user leaves the session and returns.
    #[serde(default, skip_serializing_if = "is_false")]
    pub held_in_view: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// Markers keyed by `<agent id>:<session id>`.
pub type SeenMarkers = BTreeMap<String, SeenMarker>;

// One writer at a time: two saves share the same temp file name.
static SAVE_LOCK: Mutex<()> = Mutex::new(());

pub fn session_seen_path(config_path: &Path) -> PathBuf {
    config_path
        .parent()
        .map(|dir| dir.join(SESSION_SEEN_FILE))
        .unwrap_or_else(|| PathBuf::from(SESSION_SEEN_FILE))
}

/// A missing or unreadable file is an empty map: every session then counts as read.
pub fn load_session_seen(path: &Path) -> SeenMarkers {
    let Ok(text) = std::fs::read_to_string(path) else {
        return SeenMarkers::new();
    };
    let mut markers = serde_json::from_str::<SeenMarkers>(&text).unwrap_or_default();
    markers.retain(|key, _| !key.is_empty());
    markers
}

pub fn save_session_seen_file(path: &Path, markers: &SeenMarkers) -> std::io::Result<()> {
    if markers.len() > MAX_MARKERS {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "too many session markers",
        ));
    }
    let _guard = SAVE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(parent) = path.parent() {
        crate::private_files::create_dir_all(parent)?;
    }
    let json = serde_json::to_string(markers).map_err(std::io::Error::other)?;
    let tmp = path.with_extension("json.tmp");
    crate::private_files::write(&tmp, json)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn get_session_seen(state: State<'_, AppState>) -> SeenMarkers {
    load_session_seen(&session_seen_path(&state.config_path))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn save_session_seen(state: State<'_, AppState>, markers: SeenMarkers) -> Result<(), String> {
    save_session_seen_file(&session_seen_path(&state.config_path), &markers)
        .map_err(|e| format!("Could not save the read state of sessions: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stores_markers_beside_the_config_file() {
        let path = session_seen_path(Path::new("/workspace/config/config.json"));
        assert_eq!(path, Path::new("/workspace/config").join(SESSION_SEEN_FILE));
    }

    #[test]
    fn round_trips_markers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join(SESSION_SEEN_FILE);
        let mut markers = SeenMarkers::new();
        markers.insert(
            "agent-alpha:session-1".to_string(),
            SeenMarker { updated_at: 1_700_000_500, message_count: 4, ..Default::default() },
        );

        save_session_seen_file(&path, &markers).unwrap();

        assert_eq!(load_session_seen(&path), markers);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("\"messageCount\":4"));
        assert!(!path.with_extension("json.tmp").exists());
    }

    #[test]
    fn keeps_a_manual_unread_mark_and_omits_it_when_unset() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SESSION_SEEN_FILE);
        let mut markers = SeenMarkers::new();
        markers.insert(
            "agent-alpha:session-1".to_string(),
            SeenMarker { updated_at: 10, message_count: 2, manual_unread: true, held_in_view: true },
        );
        markers.insert(
            "agent-alpha:session-2".to_string(),
            SeenMarker { updated_at: 20, message_count: 3, ..Default::default() },
        );

        save_session_seen_file(&path, &markers).unwrap();

        assert_eq!(load_session_seen(&path), markers);
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.matches("\"manualUnread\":true").count(), 1);
        assert_eq!(text.matches("\"heldInView\":true").count(), 1);
        assert!(!text.contains("false"));
    }

    #[test]
    fn missing_or_corrupt_file_is_an_empty_map() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SESSION_SEEN_FILE);
        assert!(load_session_seen(&path).is_empty());

        std::fs::write(&path, "{ not json").unwrap();
        assert!(load_session_seen(&path).is_empty());
    }

    #[test]
    fn refuses_an_oversized_map() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SESSION_SEEN_FILE);
        let markers: SeenMarkers = (0..=MAX_MARKERS)
            .map(|i| (format!("agent-alpha:{i}"), SeenMarker::default()))
            .collect();
        assert!(save_session_seen_file(&path, &markers).is_err());
        assert!(!path.exists());
    }
}
