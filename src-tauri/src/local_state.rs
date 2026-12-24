//! Local session state: a small JSON file next to the config file.
//!
//! It holds what Iris itself must remember about sessions between launches and that no gateway
//! knows: new sessions that have a draft but were never sent, empty sessions still waiting to
//! be deleted, and which agents already had their one-time cleanup. The webview owns the shape
//! of the content (`src/lib/pendingSessions.ts`); this module only reads and writes the file.

use crate::private_files;
use serde_json::Value;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub const LOCAL_STATE_FILE_NAME: &str = "session-state.json";

/// Upper bound for the file. Drafts are text, so anything near this is a bug, not a draft.
const MAX_STATE_BYTES: usize = 4 * 1024 * 1024;

/// The state file lives in the same folder as the config file, so a scratch config
/// (`IRIS_CONFIG_PATH`) gets its own scratch state.
pub fn local_state_path(config_path: &Path) -> PathBuf {
    config_path.with_file_name(LOCAL_STATE_FILE_NAME)
}

/// Read the state file. A missing, unreadable or malformed file is an empty state, never an
/// error: losing this file must not stop Iris from starting.
pub fn load_local_state(path: &Path) -> Value {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| Value::Object(serde_json::Map::new()))
}

/// Replace the state file (temp file, then rename).
pub fn save_local_state(path: &Path, state: &Value) -> io::Result<()> {
    if !state.is_object() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "session state must be a JSON object",
        ));
    }
    let body = serde_json::to_string_pretty(state)?;
    if body.len() > MAX_STATE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "session state is too large to save",
        ));
    }
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        private_files::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    private_files::write(&tmp, body)?;
    fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn state_file_sits_next_to_the_config_file() {
        let config = Path::new("workspace").join("iris-config").join("config.json");
        assert_eq!(
            local_state_path(&config),
            Path::new("workspace").join("iris-config").join(LOCAL_STATE_FILE_NAME)
        );
    }

    #[test]
    fn missing_file_loads_as_an_empty_object() {
        let dir = tempdir().expect("tempdir");
        let state = load_local_state(&dir.path().join(LOCAL_STATE_FILE_NAME));
        assert_eq!(state, json!({}));
    }

    #[test]
    fn malformed_or_non_object_content_loads_as_an_empty_object() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join(LOCAL_STATE_FILE_NAME);
        fs::write(&path, "{ not json").expect("write");
        assert_eq!(load_local_state(&path), json!({}));
        fs::write(&path, "[1, 2, 3]").expect("write");
        assert_eq!(load_local_state(&path), json!({}));
    }

    #[test]
    fn saved_state_round_trips_and_leaves_no_temp_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("nested").join(LOCAL_STATE_FILE_NAME);
        let state = json!({
            "version": 1,
            "pendingSessions": [{
                "id": "pending-abc",
                "agentId": "agent-alpha",
                "request": { "cwd": "/workspace/demo-app" },
                "createdAt": 1_700_000_000,
                "draft": "half-written question",
                "pinned": false
            }],
            "orphanedSessions": [],
            "leftoverCleanupAgents": ["agent-alpha"]
        });
        save_local_state(&path, &state).expect("save");
        assert_eq!(load_local_state(&path), state);
        assert!(!path.with_extension("json.tmp").exists());
    }

    #[test]
    fn saving_replaces_the_previous_content() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join(LOCAL_STATE_FILE_NAME);
        save_local_state(&path, &json!({ "pendingSessions": [{ "id": "pending-abc" }] }))
            .expect("first save");
        save_local_state(&path, &json!({ "pendingSessions": [] })).expect("second save");
        assert_eq!(load_local_state(&path), json!({ "pendingSessions": [] }));
    }

    #[test]
    fn rejects_content_that_is_not_an_object() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join(LOCAL_STATE_FILE_NAME);
        assert!(save_local_state(&path, &json!(["nope"])).is_err());
        assert!(!path.exists());
    }
}
