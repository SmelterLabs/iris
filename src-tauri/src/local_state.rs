//! Local session state: a small JSON file next to the config file.
//!
//! It holds what Iris itself must remember about sessions between launches and that no gateway
//! knows: new sessions that have a draft but were never sent, optional desktop existing-chat
//! drafts, empty sessions still waiting to be deleted, title records, and which agents already
//! had their one-time cleanup. Multiple clients (the desktop window and paired web/phone
//! sessions) can write to this file concurrently, so mutations go through key-level patches
//! merged atomically under a process-wide mutex.

use crate::private_files;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const LOCAL_STATE_FILE_NAME: &str = "session-state.json";

/// Upper bound for the file. Drafts are text, so anything near this is a bug, not a draft.
const MAX_STATE_BYTES: usize = 4 * 1024 * 1024;

// Serialize reads and atomic read-modify-write updates so concurrent writers (e.g. desktop +
// paired phone via `web_server.rs`) never race on the temp file or clobber each other's entries.
static STATE_LOCK: Mutex<()> = Mutex::new(());

/// One unsent composer draft stored for an existing session (`<agentId>:<sessionId>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDraftRecord {
    pub text: String,
    #[serde(default)]
    pub updated_at: u64,
}

fn deserialize_double_option<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

/// Key-level delta applied atomically to `session-state.json` under `STATE_LOCK`.
///
/// Only keys named in the patch are modified or removed; unrelated entries written by another
/// client or device are preserved verbatim.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalStatePatch {
    /// Pending new-session records to insert or update (keyed by `<agentId>:<id>`).
    #[serde(default)]
    pub upsert_pending_sessions: Vec<Value>,
    /// Pending session keys (`<agentId>:<id>`) or ids explicitly removed by this client.
    #[serde(default)]
    pub remove_pending_sessions: Vec<String>,
    /// Existing-session drafts to insert or update (keyed by `<agentId>:<sessionId>`).
    #[serde(default)]
    pub upsert_session_drafts: BTreeMap<String, SessionDraftRecord>,
    /// Existing-session draft keys explicitly cleared by this client.
    #[serde(default)]
    pub remove_session_drafts: Vec<String>,
    /// Orphaned session refs (`{ agentId, sessionId }`) to add.
    #[serde(default)]
    pub add_orphaned_sessions: Vec<Value>,
    /// Orphaned session refs (`{ agentId, sessionId }`) to remove.
    #[serde(default)]
    pub remove_orphaned_sessions: Vec<Value>,
    /// Agents whose one-time empty-session cleanup finished (set union).
    #[serde(default)]
    pub add_leftover_cleanup_agents: Vec<String>,
    /// Session title records to insert or update (keyed by `<agentId>:<sessionId>`).
    #[serde(default)]
    pub upsert_title_records: Map<String, Value>,
    /// Session title record keys explicitly removed by this client.
    #[serde(default)]
    pub remove_title_records: Vec<String>,
    /// Absent leaves `usualReasoningEffort` untouched; `Some(None)` clears it; `Some(Some(v))` sets it.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub usual_reasoning_effort: Option<Option<String>>,
}

/// The state file lives in the same folder as the config file, so a scratch config
/// (`IRIS_CONFIG_PATH`) gets its own scratch state.
pub fn local_state_path(config_path: &Path) -> PathBuf {
    config_path.with_file_name(LOCAL_STATE_FILE_NAME)
}

fn load_unlocked(path: &Path) -> Value {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| Value::Object(Map::new()))
}

fn write_unlocked(path: &Path, state: &Value) -> io::Result<()> {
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
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

/// Read the state file. A missing, unreadable or malformed file is an empty state, never an
/// error: losing this file must not stop Iris from starting.
pub fn load_local_state(path: &Path) -> Value {
    let _guard = STATE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    load_unlocked(path)
}

/// Replace the state file atomically under `STATE_LOCK` (temp file, then rename).
pub fn save_local_state(path: &Path, state: &Value) -> io::Result<()> {
    let _guard = STATE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    write_unlocked(path, state)
}

fn str_field<'a>(obj: &'a Value, field: &str) -> Option<&'a str> {
    obj.get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn pending_session_key(val: &Value) -> Option<(String, String)> {
    let agent_id = str_field(val, "agentId")?;
    let id = str_field(val, "id")?;
    Some((format!("{agent_id}:{id}"), id.to_string()))
}

fn orphan_key(val: &Value) -> Option<String> {
    let agent_id = str_field(val, "agentId")?;
    let session_id = str_field(val, "sessionId")?;
    Some(format!("{agent_id}:{session_id}"))
}

fn entry_updated_at(val: &Value) -> u64 {
    val.get("updatedAt").and_then(Value::as_u64).unwrap_or(0)
}

fn merge_local_state(base: &mut Map<String, Value>, patch: &LocalStatePatch) {
    if !base.contains_key("version") {
        base.insert("version".to_string(), Value::from(1));
    }

    // 1. Pending sessions: key-level upsert + explicit remove, never clobbering unrelated drafts.
    if !patch.upsert_pending_sessions.is_empty() || !patch.remove_pending_sessions.is_empty() {
        let remove_set: HashSet<&str> = patch
            .remove_pending_sessions
            .iter()
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .collect();

        let mut merged: Vec<(String, String, Value)> = Vec::new();
        if let Some(arr) = base.get("pendingSessions").and_then(Value::as_array) {
            for item in arr {
                if let Some((key, id)) = pending_session_key(item) {
                    if remove_set.contains(key.as_str()) || remove_set.contains(id.as_str()) {
                        continue;
                    }
                    if let Some(slot) = merged.iter_mut().find(|(k, _, _)| k == &key) {
                        slot.2 = item.clone();
                    } else {
                        merged.push((key, id, item.clone()));
                    }
                }
            }
        }

        for incoming in &patch.upsert_pending_sessions {
            let Some((key, id)) = pending_session_key(incoming) else {
                continue;
            };
            let incoming_ts = entry_updated_at(incoming);
            if let Some(slot) = merged.iter_mut().find(|(k, _, _)| k == &key) {
                let existing_ts = entry_updated_at(&slot.2);
                if existing_ts > 0 && incoming_ts > 0 && incoming_ts < existing_ts {
                    continue;
                }
                slot.2 = incoming.clone();
            } else {
                merged.push((key, id, incoming.clone()));
            }
        }

        base.insert(
            "pendingSessions".to_string(),
            Value::Array(merged.into_iter().map(|(_, _, v)| v).collect()),
        );
    }

    // 2. Existing-session drafts: key-level upsert + explicit remove with updatedAt guard.
    if !patch.upsert_session_drafts.is_empty() || !patch.remove_session_drafts.is_empty() {
        let mut drafts = base
            .get("sessionDrafts")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        for key in &patch.remove_session_drafts {
            if !key.is_empty() {
                drafts.remove(key);
            }
        }

        for (key, record) in &patch.upsert_session_drafts {
            if key.trim().is_empty() {
                continue;
            }
            if record.text.trim().is_empty() {
                drafts.remove(key);
                continue;
            }
            if let Some(existing) = drafts.get(key) {
                let existing_ts = entry_updated_at(existing);
                if existing_ts > 0 && record.updated_at > 0 && record.updated_at < existing_ts {
                    continue;
                }
            }
            let mut obj = Map::new();
            obj.insert("text".to_string(), Value::String(record.text.clone()));
            obj.insert("updatedAt".to_string(), Value::from(record.updated_at));
            drafts.insert(key.clone(), Value::Object(obj));
        }

        if drafts.is_empty() {
            base.remove("sessionDrafts");
        } else {
            base.insert("sessionDrafts".to_string(), Value::Object(drafts));
        }
    }

    // 3. Orphaned sessions: deduplicated add + explicit remove.
    if !patch.add_orphaned_sessions.is_empty() || !patch.remove_orphaned_sessions.is_empty() {
        let remove_set: HashSet<String> = patch
            .remove_orphaned_sessions
            .iter()
            .filter_map(orphan_key)
            .collect();
        let mut merged: Vec<(String, Value)> = Vec::new();
        if let Some(arr) = base.get("orphanedSessions").and_then(Value::as_array) {
            for item in arr {
                if let Some(key) = orphan_key(item) {
                    if !remove_set.contains(&key) && !merged.iter().any(|(k, _)| k == &key) {
                        merged.push((key, item.clone()));
                    }
                }
            }
        }
        for incoming in &patch.add_orphaned_sessions {
            if let Some(key) = orphan_key(incoming) {
                if !merged.iter().any(|(k, _)| k == &key) {
                    merged.push((key, incoming.clone()));
                }
            }
        }
        base.insert(
            "orphanedSessions".to_string(),
            Value::Array(merged.into_iter().map(|(_, v)| v).collect()),
        );
    }

    // 4. Leftover cleanup agents: monotonic set union.
    if !patch.add_leftover_cleanup_agents.is_empty() {
        let mut agents: Vec<String> = base
            .get("leftoverCleanupAgents")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        for agent_id in &patch.add_leftover_cleanup_agents {
            let trimmed = agent_id.trim();
            if !trimmed.is_empty() && !agents.iter().any(|existing| existing == trimmed) {
                agents.push(trimmed.to_string());
            }
        }
        base.insert(
            "leftoverCleanupAgents".to_string(),
            Value::Array(agents.into_iter().map(Value::String).collect()),
        );
    }

    // 5. Title records: key-level upsert + explicit remove.
    if !patch.upsert_title_records.is_empty() || !patch.remove_title_records.is_empty() {
        let mut records = base
            .get("titleRecords")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        for key in &patch.remove_title_records {
            if !key.is_empty() {
                records.remove(key);
            }
        }
        for (key, value) in &patch.upsert_title_records {
            if key.trim().is_empty() {
                continue;
            }
            if let Some(existing) = records.get(key) {
                let existing_ts = entry_updated_at(existing);
                let incoming_ts = entry_updated_at(value);
                if existing_ts > 0 && incoming_ts > 0 && incoming_ts < existing_ts {
                    continue;
                }
            }
            records.insert(key.clone(), value.clone());
        }
        base.insert("titleRecords".to_string(), Value::Object(records));
    }

    // 6. Usual reasoning effort: updated only when explicitly provided in the patch.
    if let Some(effort_update) = &patch.usual_reasoning_effort {
        match effort_update {
            Some(effort) if !effort.trim().is_empty() => {
                base.insert(
                    "usualReasoningEffort".to_string(),
                    Value::String(effort.trim().to_string()),
                );
            }
            _ => {
                base.remove("usualReasoningEffort");
            }
        }
    }

    // 7. Monotonic revision counter.
    let next_revision = base
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .saturating_add(1);
    base.insert("revision".to_string(), Value::from(next_revision));
}

/// Apply a key-level patch to the state file under `STATE_LOCK` and return the new revision.
pub fn patch_local_state(path: &Path, patch: &LocalStatePatch) -> io::Result<u64> {
    let _guard = STATE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut state = load_unlocked(path);
    let obj = state
        .as_object_mut()
        .expect("load_unlocked always returns a JSON object");
    merge_local_state(obj, patch);
    let revision = obj.get("revision").and_then(Value::as_u64).unwrap_or(1);
    write_unlocked(path, &state)?;
    Ok(revision)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;
    use std::thread;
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

    #[test]
    fn patch_merges_two_clients_writing_different_pending_sessions_and_drafts() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join(LOCAL_STATE_FILE_NAME);

        // Desktop adds pending-desktop and an existing-chat draft on session-1.
        let mut desktop_patch = LocalStatePatch::default();
        desktop_patch.upsert_pending_sessions.push(json!({
            "id": "pending-desktop",
            "agentId": "agent-alpha",
            "request": { "cwd": "/workspace/demo-app" },
            "createdAt": 1_700_000_001,
            "updatedAt": 1_700_000_100,
            "draft": "desktop draft",
            "pinned": false
        }));
        desktop_patch.upsert_session_drafts.insert(
            "agent-alpha:sess-1".to_string(),
            SessionDraftRecord {
                text: "follow up on logs".to_string(),
                updated_at: 1_700_000_100,
            },
        );
        let rev1 = patch_local_state(&path, &desktop_patch).expect("desktop patch");
        assert_eq!(rev1, 1);

        // Paired phone (unaware of desktop's edits) adds pending-phone and draft on session-2.
        let mut phone_patch = LocalStatePatch::default();
        phone_patch.upsert_pending_sessions.push(json!({
            "id": "pending-phone",
            "agentId": "agent-beta",
            "request": {},
            "createdAt": 1_700_000_002,
            "updatedAt": 1_700_000_200,
            "draft": "phone draft",
            "pinned": false
        }));
        phone_patch.upsert_session_drafts.insert(
            "agent-beta:sess-2".to_string(),
            SessionDraftRecord {
                text: "check deploy status".to_string(),
                updated_at: 1_700_000_200,
            },
        );
        let rev2 = patch_local_state(&path, &phone_patch).expect("phone patch");
        assert_eq!(rev2, 2);

        let loaded = load_local_state(&path);
        let pending = loaded["pendingSessions"].as_array().expect("pending array");
        assert_eq!(pending.len(), 2);
        assert!(pending.iter().any(|p| p["id"] == "pending-desktop" && p["draft"] == "desktop draft"));
        assert!(pending.iter().any(|p| p["id"] == "pending-phone" && p["draft"] == "phone draft"));
        assert_eq!(loaded["sessionDrafts"]["agent-alpha:sess-1"]["text"], "follow up on logs");
        assert_eq!(loaded["sessionDrafts"]["agent-beta:sess-2"]["text"], "check deploy status");
        assert_eq!(loaded["revision"], 2);
    }

    #[test]
    fn patch_preserves_newer_entry_when_stale_timestamp_arrives_late() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join(LOCAL_STATE_FILE_NAME);

        let mut newer = LocalStatePatch::default();
        newer.upsert_pending_sessions.push(json!({
            "id": "pending-shared",
            "agentId": "agent-alpha",
            "request": {},
            "createdAt": 100,
            "updatedAt": 2_000,
            "draft": "newer text",
            "pinned": false
        }));
        newer.upsert_session_drafts.insert(
            "agent-alpha:sess-1".to_string(),
            SessionDraftRecord { text: "newer draft".to_string(), updated_at: 2_000 },
        );
        patch_local_state(&path, &newer).expect("newer patch");

        let mut stale = LocalStatePatch::default();
        stale.upsert_pending_sessions.push(json!({
            "id": "pending-shared",
            "agentId": "agent-alpha",
            "request": {},
            "createdAt": 100,
            "updatedAt": 1_500,
            "draft": "older text",
            "pinned": false
        }));
        stale.upsert_session_drafts.insert(
            "agent-alpha:sess-1".to_string(),
            SessionDraftRecord { text: "older draft".to_string(), updated_at: 1_500 },
        );
        patch_local_state(&path, &stale).expect("stale patch");

        let loaded = load_local_state(&path);
        assert_eq!(loaded["pendingSessions"][0]["draft"], "newer text");
        assert_eq!(loaded["sessionDrafts"]["agent-alpha:sess-1"]["text"], "newer draft");
    }

    #[test]
    fn patch_removes_only_targeted_entries_without_touching_siblings() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join(LOCAL_STATE_FILE_NAME);

        let mut seed = LocalStatePatch::default();
        seed.upsert_pending_sessions.push(json!({
            "id": "pending-a",
            "agentId": "agent-alpha",
            "request": {},
            "createdAt": 1,
            "draft": "a",
            "pinned": false
        }));
        seed.upsert_pending_sessions.push(json!({
            "id": "pending-b",
            "agentId": "agent-beta",
            "request": {},
            "createdAt": 2,
            "draft": "b",
            "pinned": false
        }));
        seed.upsert_session_drafts.insert(
            "agent-alpha:s1".to_string(),
            SessionDraftRecord { text: "draft 1".to_string(), updated_at: 10 },
        );
        seed.upsert_session_drafts.insert(
            "agent-beta:s2".to_string(),
            SessionDraftRecord { text: "draft 2".to_string(), updated_at: 20 },
        );
        seed.usual_reasoning_effort = Some(Some("high".to_string()));
        patch_local_state(&path, &seed).expect("seed");

        let mut remove = LocalStatePatch::default();
        remove.remove_pending_sessions.push("agent-alpha:pending-a".to_string());
        remove.remove_session_drafts.push("agent-alpha:s1".to_string());
        patch_local_state(&path, &remove).expect("remove");

        let loaded = load_local_state(&path);
        let pending = loaded["pendingSessions"].as_array().expect("pending");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0]["id"], "pending-b");
        assert!(loaded["sessionDrafts"].get("agent-alpha:s1").is_none());
        assert_eq!(loaded["sessionDrafts"]["agent-beta:s2"]["text"], "draft 2");
        assert_eq!(loaded["usualReasoningEffort"], "high");
    }

    #[test]
    fn concurrent_threads_patching_distinct_drafts_preserve_every_entry() {
        let dir = tempdir().expect("tempdir");
        let path = Arc::new(dir.path().join(LOCAL_STATE_FILE_NAME));
        let workers = 8usize;
        let mut handles = Vec::with_capacity(workers);

        for i in 0..workers {
            let path = Arc::clone(&path);
            handles.push(thread::spawn(move || {
                let mut patch = LocalStatePatch::default();
                patch.upsert_pending_sessions.push(json!({
                    "id": format!("pending-worker-{i}"),
                    "agentId": "agent-alpha",
                    "request": {},
                    "createdAt": 1_700_000_000 + i as u64,
                    "updatedAt": 1_700_000_000 + i as u64,
                    "draft": format!("draft from worker {i}"),
                    "pinned": false
                }));
                patch.upsert_session_drafts.insert(
                    format!("agent-alpha:sess-{i}"),
                    SessionDraftRecord {
                        text: format!("existing draft {i}"),
                        updated_at: 1_700_000_000 + i as u64,
                    },
                );
                patch.add_leftover_cleanup_agents.push(format!("agent-{i}"));
                patch_local_state(&path, &patch).expect("concurrent patch");
            }));
        }

        for handle in handles {
            handle.join().expect("thread join");
        }

        let loaded = load_local_state(&path);
        let pending = loaded["pendingSessions"].as_array().expect("pending array");
        assert_eq!(pending.len(), workers);
        let drafts = loaded["sessionDrafts"].as_object().expect("drafts object");
        assert_eq!(drafts.len(), workers);
        let cleanup = loaded["leftoverCleanupAgents"].as_array().expect("cleanup array");
        assert_eq!(cleanup.len(), workers);
        assert_eq!(loaded["revision"], workers as u64);
        for i in 0..workers {
            assert!(pending.iter().any(|p| p["id"] == format!("pending-worker-{i}")));
            assert_eq!(drafts[&format!("agent-alpha:sess-{i}")]["text"], format!("existing draft {i}"));
        }
    }
}
