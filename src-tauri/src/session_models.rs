//! The model the user chose for a session, remembered by Iris (`session-models.json`).
//!
//! A gateway accepts a per-session model through `POST /api/sessions/{id}/model`, but a turn
//! started through `POST /v1/runs` is served by whatever that request names, and by the agent's
//! default model when it names nothing. Iris therefore keeps the choice itself, sends it with
//! every run of that session, and shows it on the session, so the model on screen is the model
//! the next turn asks for. The file holds model and provider ids only, never a credential.

use crate::gateway_answers::MAX_SESSION_ID_BYTES;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Choices kept per agent. Beyond this the least recently chosen are dropped.
pub const SESSION_MODEL_LIMIT: usize = 2000;

const STORE_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionModelChoice {
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// The `model_options` object sent with the choice (for example a reasoning effort).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_options: Option<Value>,
    /// Unix seconds of the choice; only used to decide what to drop beyond the limit.
    #[serde(default)]
    pub updated_at: u64,
}

impl SessionModelChoice {
    pub fn new(model: &str, provider: Option<&str>, model_options: Option<&Value>) -> Option<Self> {
        let model = model.trim();
        if model.is_empty() {
            return None;
        }
        Some(Self {
            model: model.to_string(),
            provider: provider
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(ToString::to_string),
            model_options: model_options
                .filter(|o| o.as_object().is_some_and(|m| !m.is_empty()))
                .cloned(),
            updated_at: now_secs(),
        })
    }

    pub fn fast_mode(&self) -> Option<bool> {
        match self.model_options.as_ref()?.get("service_tier")?.as_str()? {
            "priority" => Some(true),
            "normal" => Some(false),
            _ => None,
        }
    }

    /// The reasoning effort the choice is sent with, when it carries one.
    pub fn reasoning_effort(&self) -> Option<String> {
        self.model_options
            .as_ref()?
            .get("reasoning_effort")?
            .as_str()
            .map(str::trim)
            .filter(|level| !level.is_empty())
            .map(ToString::to_string)
    }

    /// Reads a choice from the body of a model selection request
    /// (`{ provider, model, model_options }`).
    pub fn from_request_body(body: &Value) -> Option<Self> {
        let model = body.get("model").and_then(Value::as_str)?;
        Self::new(
            model,
            body.get("provider").and_then(Value::as_str),
            body.get("model_options"),
        )
    }
}

/// A session id comes from the gateway, so an endless one is not written to the store.
fn is_storable(session_id: &str) -> bool {
    !session_id.trim().is_empty() && session_id.len() <= MAX_SESSION_ID_BYTES
}

type ChoiceMap = BTreeMap<String, BTreeMap<String, SessionModelChoice>>;

#[derive(Serialize, Deserialize)]
struct StoreFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    sessions: ChoiceMap,
}

pub struct SessionModelStore {
    choices: Mutex<ChoiceMap>,
    path: Option<PathBuf>,
}

impl SessionModelStore {
    /// Loads the store from `path`. Without a path the choices live in memory only. A missing
    /// or damaged file is an empty store, never an error.
    pub fn load(path: Option<PathBuf>) -> Self {
        let choices = path.as_deref().map(read_store).unwrap_or_default();
        Self {
            choices: Mutex::new(choices),
            path,
        }
    }

    pub fn get(&self, agent_id: &str, session_id: &str) -> Option<SessionModelChoice> {
        self.choices
            .lock()
            .ok()
            .and_then(|guard| guard.get(agent_id).and_then(|m| m.get(session_id)).cloned())
    }

    pub fn remember(&self, agent_id: &str, session_id: &str, choice: SessionModelChoice) {
        if agent_id.is_empty() || !is_storable(session_id) {
            return;
        }
        let Ok(mut guard) = self.choices.lock() else {
            return;
        };
        insert_choice(&mut guard, agent_id, session_id, choice);
        self.persist(&guard);
    }

    /// Gives `session_id` the choice of `from_session_id` (a fork, or a session continued under
    /// a new id) unless it already has one of its own. Returns the choice it ends up with.
    ///
    /// The check and the copy happen under one lock, so a choice recorded for `session_id` at
    /// the same moment is never replaced by the inherited one. The copy counts as chosen now,
    /// so a full store does not drop it because the original was chosen long ago.
    pub fn inherit(
        &self,
        agent_id: &str,
        from_session_id: &str,
        session_id: &str,
    ) -> Option<SessionModelChoice> {
        if agent_id.is_empty() || !is_storable(session_id) {
            return None;
        }
        let mut guard = self.choices.lock().ok()?;
        let sessions = guard.get(agent_id)?;
        if let Some(own) = sessions.get(session_id) {
            return Some(own.clone());
        }
        let mut inherited = sessions.get(from_session_id)?.clone();
        inherited.updated_at = now_secs();
        insert_choice(&mut guard, agent_id, session_id, inherited.clone());
        self.persist(&guard);
        Some(inherited)
    }

    pub fn forget(&self, agent_id: &str, session_id: &str) {
        let Ok(mut guard) = self.choices.lock() else {
            return;
        };
        let removed = guard
            .get_mut(agent_id)
            .map(|m| m.remove(session_id).is_some())
            .unwrap_or(false);
        if removed {
            if guard.get(agent_id).is_some_and(BTreeMap::is_empty) {
                guard.remove(agent_id);
            }
            self.persist(&guard);
        }
    }

    /// Adds the session's chosen model to the body of a `POST /v1/runs` request. A body that
    /// already names a model or provider, or addresses a session without a choice, is returned
    /// unchanged.
    pub fn apply_to_run_body<'a>(&self, agent_id: &str, body: &'a Value) -> Cow<'a, Value> {
        let Some(map) = body.as_object() else {
            return Cow::Borrowed(body);
        };
        if has_text(map.get("model")) || has_text(map.get("provider")) {
            return Cow::Borrowed(body);
        }
        let Some(choice) = map
            .get("session_id")
            .and_then(Value::as_str)
            .and_then(|sid| self.get(agent_id, sid))
        else {
            return Cow::Borrowed(body);
        };
        let mut next = map.clone();
        next.insert("model".to_string(), Value::String(choice.model));
        if let Some(provider) = choice.provider {
            next.insert("provider".to_string(), Value::String(provider));
        }
        if let Some(options) = choice.model_options {
            if !next.get("model_options").is_some_and(Value::is_object) {
                next.insert("model_options".to_string(), options);
            }
        }
        Cow::Owned(Value::Object(next))
    }

    fn persist(&self, choices: &ChoiceMap) {
        if let Some(path) = self.path.as_deref() {
            let _ = write_store(path, choices);
        }
    }
}

/// Stores a choice and drops the least recently chosen ones of that agent beyond the limit.
fn insert_choice(
    choices: &mut ChoiceMap,
    agent_id: &str,
    session_id: &str,
    choice: SessionModelChoice,
) {
    let sessions = choices.entry(agent_id.to_string()).or_default();
    sessions.insert(session_id.to_string(), choice);
    while sessions.len() > SESSION_MODEL_LIMIT {
        let Some(oldest) = sessions
            .iter()
            .min_by_key(|(_, c)| c.updated_at)
            .map(|(sid, _)| sid.clone())
        else {
            break;
        };
        sessions.remove(&oldest);
    }
}

fn has_text(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn read_store(path: &Path) -> ChoiceMap {
    let Ok(text) = std::fs::read_to_string(path) else {
        return ChoiceMap::new();
    };
    let Ok(file) = serde_json::from_str::<StoreFile>(&text) else {
        return ChoiceMap::new();
    };
    file.sessions
        .into_iter()
        .filter_map(|(agent_id, sessions)| {
            let cleaned: BTreeMap<String, SessionModelChoice> = sessions
                .into_iter()
                .filter(|(sid, choice)| !sid.trim().is_empty() && !choice.model.trim().is_empty())
                .collect();
            (!agent_id.is_empty() && !cleaned.is_empty()).then_some((agent_id, cleaned))
        })
        .collect()
}

fn write_store(path: &Path, choices: &ChoiceMap) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        crate::private_files::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(&StoreFile {
        version: STORE_VERSION,
        sessions: choices.clone(),
    })
    .map_err(std::io::Error::other)?;
    let tmp = path.with_extension("json.tmp");
    crate::private_files::write(&tmp, json)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn choice(model: &str, provider: &str) -> SessionModelChoice {
        SessionModelChoice::new(model, Some(provider), None).expect("choice")
    }

    fn scratch_file(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("iris-session-models-{name}-{nanos}"))
            .join("session-models.json")
    }

    #[test]
    fn a_choice_names_the_reasoning_effort_it_is_sent_with() {
        let with = |options: Value| {
            SessionModelChoice::new("alpha-small", Some("provider-alpha"), Some(&options))
                .expect("choice")
                .reasoning_effort()
        };
        assert_eq!(with(json!({ "reasoning_effort": " xhigh " })).as_deref(), Some("xhigh"));
        assert_eq!(with(json!({ "reasoning_effort": "" })), None);
        assert_eq!(with(json!({ "reasoning_effort": 3 })), None);
        assert_eq!(with(json!({ "fast": true })), None);
        let plain = SessionModelChoice::new("alpha-small", None, None).expect("choice");
        assert_eq!(plain.reasoning_effort(), None);
    }

    #[test]
    fn a_run_of_a_session_with_a_choice_names_the_chosen_model() {
        let store = SessionModelStore::load(None);
        store.remember(
            "agent-alpha",
            "sess-1",
            SessionModelChoice::from_request_body(&json!({
                "provider": "provider-alpha",
                "model": "alpha-small",
                "model_options": { "reasoning_effort": "high", "service_tier": "priority" },
            }))
            .expect("choice"),
        );

        let body = json!({ "session_id": "sess-1", "input": "Hi" });
        let sent = store.apply_to_run_body("agent-alpha", &body);
        assert_eq!(sent["model"], "alpha-small");
        assert_eq!(sent["provider"], "provider-alpha");
        assert_eq!(sent["model_options"]["reasoning_effort"], "high");
        assert_eq!(sent["model_options"]["service_tier"], "priority");
        assert_eq!(sent["input"], "Hi");
        assert_eq!(sent["session_id"], "sess-1");
    }

    #[test]
    fn runs_without_a_choice_or_with_their_own_model_are_left_alone() {
        let store = SessionModelStore::load(None);
        store.remember("agent-alpha", "sess-1", choice("alpha-small", "provider-alpha"));

        let other_session = json!({ "session_id": "sess-2", "input": "Hi" });
        assert_eq!(*store.apply_to_run_body("agent-alpha", &other_session), other_session);

        let other_agent = json!({ "session_id": "sess-1", "input": "Hi" });
        assert_eq!(*store.apply_to_run_body("agent-beta", &other_agent), other_agent);

        let explicit = json!({ "session_id": "sess-1", "input": "Hi", "model": "alpha-large" });
        assert_eq!(*store.apply_to_run_body("agent-alpha", &explicit), explicit);

        let no_session = json!({ "input": "Hi" });
        assert_eq!(*store.apply_to_run_body("agent-alpha", &no_session), no_session);
    }

    #[test]
    fn choices_survive_a_restart_and_are_dropped_on_forget() {
        let path = scratch_file("restart");
        let store = SessionModelStore::load(Some(path.clone()));
        store.remember("agent:colon", "sess-1", choice("alpha-small", "provider-alpha"));
        store.remember("agent:colon", "sess-2", choice("alpha-large", "provider-alpha"));

        let restarted = SessionModelStore::load(Some(path.clone()));
        let kept = restarted.get("agent:colon", "sess-1").expect("kept");
        assert_eq!(kept.model, "alpha-small");
        assert_eq!(kept.provider.as_deref(), Some("provider-alpha"));

        restarted.forget("agent:colon", "sess-1");
        let again = SessionModelStore::load(Some(path.clone()));
        assert!(again.get("agent:colon", "sess-1").is_none());
        assert!(again.get("agent:colon", "sess-2").is_some());

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_damaged_file_is_an_empty_store() {
        let path = scratch_file("damaged");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{ not json").unwrap();
        let store = SessionModelStore::load(Some(path.clone()));
        assert!(store.get("agent-alpha", "sess-1").is_none());
        // The store still works and replaces the damaged file.
        store.remember("agent-alpha", "sess-1", choice("alpha-small", "provider-alpha"));
        assert!(SessionModelStore::load(Some(path.clone()))
            .get("agent-alpha", "sess-1")
            .is_some());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_fork_inherits_the_choice_but_keeps_one_of_its_own() {
        let store = SessionModelStore::load(None);
        store.remember("agent-alpha", "sess-1", choice("alpha-small", "provider-alpha"));

        let inherited = store.inherit("agent-alpha", "sess-1", "sess-fork").expect("inherited");
        assert_eq!(inherited.model, "alpha-small");
        assert_eq!(store.get("agent-alpha", "sess-fork").unwrap().model, "alpha-small");

        // A later change on the original does not follow into the fork.
        store.remember("agent-alpha", "sess-1", choice("alpha-large", "provider-alpha"));
        let own = store.inherit("agent-alpha", "sess-1", "sess-fork").expect("own");
        assert_eq!(own.model, "alpha-small");

        assert!(store.inherit("agent-alpha", "sess-unknown", "sess-other").is_none());
    }

    #[test]
    fn a_fork_made_in_a_full_store_is_kept_although_its_original_is_the_oldest() {
        let store = SessionModelStore::load(None);
        let mut original = choice("alpha-small", "provider-alpha");
        original.updated_at = 1;
        store.remember("agent-alpha", "sess-original", original);
        for i in 1..SESSION_MODEL_LIMIT {
            let mut c = choice("alpha-large", "provider-alpha");
            c.updated_at = 1000 + i as u64;
            store.remember("agent-alpha", &format!("sess-{i}"), c);
        }

        let inherited = store
            .inherit("agent-alpha", "sess-original", "sess-fork")
            .expect("inherited");
        assert_eq!(inherited.model, "alpha-small");
        assert!(inherited.updated_at > 1000 + SESSION_MODEL_LIMIT as u64);
        // The store was full: the oldest entry made room, and it was not the new fork.
        assert_eq!(store.get("agent-alpha", "sess-fork").unwrap().model, "alpha-small");
        assert!(store.get("agent-alpha", "sess-original").is_none());
    }

    #[test]
    fn blank_models_and_empty_options_are_not_stored() {
        assert!(SessionModelChoice::from_request_body(&json!({ "provider": "provider-alpha" })).is_none());
        assert!(SessionModelChoice::new("  ", Some("provider-alpha"), None).is_none());
        let plain = SessionModelChoice::from_request_body(&json!({
            "model": " alpha-small ", "provider": " ", "model_options": {},
        }))
        .expect("choice");
        assert_eq!(plain.model, "alpha-small");
        assert_eq!(plain.provider, None);
        assert_eq!(plain.model_options, None);
    }

    #[test]
    fn the_least_recently_chosen_are_dropped_beyond_the_limit() {
        let store = SessionModelStore::load(None);
        for i in 0..SESSION_MODEL_LIMIT {
            let mut c = choice("alpha-small", "provider-alpha");
            c.updated_at = 1000 + i as u64;
            store.remember("agent-alpha", &format!("sess-{i}"), c);
        }
        let mut newest = choice("alpha-large", "provider-alpha");
        newest.updated_at = 999_999;
        store.remember("agent-alpha", "sess-new", newest);

        assert!(store.get("agent-alpha", "sess-0").is_none());
        assert!(store.get("agent-alpha", "sess-1").is_some());
        assert!(store.get("agent-alpha", "sess-new").is_some());
    }

    #[test]
    fn a_session_id_of_unreasonable_length_is_never_stored() {
        let store = SessionModelStore::load(None);
        store.remember("agent-alpha", "sess-1", choice("alpha-small", "provider-alpha"));
        let long = "s".repeat(MAX_SESSION_ID_BYTES + 1);
        store.remember("agent-alpha", &long, choice("alpha-small", "provider-alpha"));
        assert!(store.get("agent-alpha", &long).is_none());
        assert!(store.inherit("agent-alpha", "sess-1", &long).is_none());
        assert!(store.get("agent-alpha", &long).is_none());
        assert!(store.inherit("agent-alpha", "sess-1", &long[1..]).is_some());
    }
}
