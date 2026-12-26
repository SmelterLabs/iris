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

/// In-memory cache and serialized writer for `session-seen.json`.
///
/// Keeping the map in memory lets delta patches merge under one lock without re-reading the
/// whole file, skips disk writes when a patch changes nothing, and lets concurrent clients
/// update different sessions without clobbering each other. Every real change still writes
/// atomically through a temp file and rename so clean closes and crashes keep the latest mark.
pub struct SessionSeenStore {
    path: PathBuf,
    markers: Mutex<SeenMarkers>,
}

impl SessionSeenStore {
    pub fn beside_config(config_path: &Path) -> Self {
        let path = session_seen_path(config_path);
        let markers = load_session_seen(&path);
        Self {
            path,
            markers: Mutex::new(markers),
        }
    }

    pub fn get(&self) -> SeenMarkers {
        self.markers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub fn replace(&self, mut next: SeenMarkers) -> std::io::Result<()> {
        next.retain(|key, _| !key.is_empty());
        if next.len() > MAX_MARKERS {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "too many session markers",
            ));
        }
        let mut guard = self
            .markers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if *guard == next {
            return Ok(());
        }
        save_session_seen_file(&self.path, &next)?;
        *guard = next;
        Ok(())
    }

    pub fn patch(&self, upsert: SeenMarkers, remove: Vec<String>) -> std::io::Result<()> {
        let mut guard = self
            .markers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut undo: Vec<(String, Option<SeenMarker>)> = Vec::new();

        for key in remove {
            if key.is_empty() || upsert.contains_key(&key) {
                continue;
            }
            if let Some(prev) = guard.remove(&key) {
                undo.push((key, Some(prev)));
            }
        }
        for (key, marker) in upsert {
            if key.is_empty() {
                continue;
            }
            if guard.get(&key) == Some(&marker) {
                continue;
            }
            let prev = guard.insert(key.clone(), marker);
            undo.push((key, prev));
        }

        if undo.is_empty() {
            return Ok(());
        }

        if guard.len() > MAX_MARKERS {
            rollback(&mut guard, undo);
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "too many session markers",
            ));
        }

        if let Err(err) = save_session_seen_file(&self.path, &guard) {
            rollback(&mut guard, undo);
            return Err(err);
        }
        Ok(())
    }
}

fn rollback(markers: &mut SeenMarkers, undo: Vec<(String, Option<SeenMarker>)>) {
    for (key, prev) in undo.into_iter().rev() {
        match prev {
            Some(marker) => {
                markers.insert(key, marker);
            }
            None => {
                markers.remove(&key);
            }
        }
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn get_session_seen(state: State<'_, AppState>) -> SeenMarkers {
    state.session_seen.get()
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn save_session_seen(state: State<'_, AppState>, markers: SeenMarkers) -> Result<(), String> {
    state
        .session_seen
        .replace(markers)
        .map_err(|e| format!("Could not save the read state of sessions: {e}"))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn patch_session_seen(
    state: State<'_, AppState>,
    upsert: Option<SeenMarkers>,
    remove: Option<Vec<String>>,
) -> Result<(), String> {
    state
        .session_seen
        .patch(upsert.unwrap_or_default(), remove.unwrap_or_default())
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

    #[test]
    fn patch_merges_upserts_and_removals_and_survives_reload() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("config.json");
        let seen_path = session_seen_path(&config_path);
        let mut initial = SeenMarkers::new();
        initial.insert(
            "agent-alpha:session-1".into(),
            SeenMarker { updated_at: 100, message_count: 2, ..Default::default() },
        );
        initial.insert(
            "agent-alpha:session-2".into(),
            SeenMarker { updated_at: 200, message_count: 4, ..Default::default() },
        );
        save_session_seen_file(&seen_path, &initial).unwrap();

        let store = SessionSeenStore::beside_config(&config_path);
        let mut upsert = SeenMarkers::new();
        upsert.insert(
            "agent-alpha:session-1".into(),
            SeenMarker { updated_at: 300, message_count: 6, ..Default::default() },
        );
        upsert.insert(
            "agent-alpha:session-3".into(),
            SeenMarker { updated_at: 400, message_count: 1, manual_unread: true, held_in_view: false },
        );
        store.patch(upsert, vec!["agent-alpha:session-2".into()]).unwrap();

        // Fresh store simulates process restart or recovery after crash.
        let reloaded = SessionSeenStore::beside_config(&config_path).get();
        assert_eq!(reloaded.len(), 2);
        assert_eq!(reloaded["agent-alpha:session-1"].message_count, 6);
        assert_eq!(reloaded["agent-alpha:session-1"].updated_at, 300);
        assert!(reloaded["agent-alpha:session-3"].manual_unread);
        assert!(!reloaded.contains_key("agent-alpha:session-2"));
    }

    #[test]
    fn patch_and_replace_skip_disk_write_when_nothing_changed() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("config.json");
        let seen_path = session_seen_path(&config_path);
        // Distinctive whitespace lets us detect whether disk was rewritten without sleeping.
        let sentinel = "{ \"agent-alpha:session-1\": { \"updatedAt\": 100, \"messageCount\": 4 } }\n";
        std::fs::write(&seen_path, sentinel).unwrap();

        let store = SessionSeenStore::beside_config(&config_path);
        let mut same = SeenMarkers::new();
        same.insert(
            "agent-alpha:session-1".into(),
            SeenMarker { updated_at: 100, message_count: 4, ..Default::default() },
        );
        store.patch(same.clone(), vec!["agent-alpha:missing".into()]).unwrap();
        assert_eq!(std::fs::read_to_string(&seen_path).unwrap(), sentinel);

        store.replace(same).unwrap();
        assert_eq!(std::fs::read_to_string(&seen_path).unwrap(), sentinel);

        let mut changed = SeenMarkers::new();
        changed.insert(
            "agent-alpha:session-1".into(),
            SeenMarker { updated_at: 101, message_count: 5, ..Default::default() },
        );
        store.patch(changed, vec![]).unwrap();
        assert_ne!(std::fs::read_to_string(&seen_path).unwrap(), sentinel);
        assert_eq!(load_session_seen(&seen_path)["agent-alpha:session-1"].message_count, 5);
    }

    #[test]
    fn concurrent_patches_from_multiple_clients_preserve_all_updates() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("config.json");
        let store = std::sync::Arc::new(SessionSeenStore::beside_config(&config_path));
        let mut handles = Vec::new();
        for worker in 0..8usize {
            let store = std::sync::Arc::clone(&store);
            handles.push(std::thread::spawn(move || {
                for item in 0..12usize {
                    let mut upsert = SeenMarkers::new();
                    upsert.insert(
                        format!("agent-alpha:w{worker}-s{item}"),
                        SeenMarker {
                            updated_at: (worker * 100 + item) as i64,
                            message_count: (item + 1) as u64,
                            ..Default::default()
                        },
                    );
                    store.patch(upsert, vec![]).unwrap();
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        let on_disk = load_session_seen(&session_seen_path(&config_path));
        assert_eq!(on_disk.len(), 96);
        assert_eq!(store.get(), on_disk);
        assert!(!session_seen_path(&config_path).with_extension("json.tmp").exists());
    }

    #[test]
    fn patch_enforces_max_markers_without_mutating_state() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("config.json");
        let initial: SeenMarkers = (0..MAX_MARKERS)
            .map(|i| (format!("agent-alpha:{i}"), SeenMarker { updated_at: i as i64, message_count: 1, ..Default::default() }))
            .collect();
        save_session_seen_file(&session_seen_path(&config_path), &initial).unwrap();

        let store = SessionSeenStore::beside_config(&config_path);
        let mut overflow = SeenMarkers::new();
        overflow.insert("agent-alpha:overflow".into(), SeenMarker { updated_at: 1, message_count: 1, ..Default::default() });
        assert!(store.patch(overflow, vec![]).is_err());
        assert_eq!(store.get().len(), MAX_MARKERS);
        assert!(!store.get().contains_key("agent-alpha:overflow"));

        // Updating an existing key or swapping one out at the limit still succeeds.
        let mut swap = SeenMarkers::new();
        swap.insert("agent-alpha:replacement".into(), SeenMarker { updated_at: 99, message_count: 2, ..Default::default() });
        store.patch(swap, vec!["agent-alpha:0".into()]).unwrap();
        assert_eq!(store.get().len(), MAX_MARKERS);
        assert!(store.get().contains_key("agent-alpha:replacement"));
        assert!(!store.get().contains_key("agent-alpha:0"));
    }
}
