//! Durable restart-resume journal, pre-restart capture, and idempotent post-restart recovery.
//!
//! When Iris restarts for an update/rebuild or restarts a local Hermes gateway, active sessions
//! are snapshotted atomically to `restart-resume.json` beside `config.json` (never storing
//! secrets or bearer tokens). Once the target gateway is healthy again, Iris reconciles each
//! captured session at most once:
//! - Sessions waiting for user approval or clarify input are NEVER auto-resumed; Iris only
//!   re-attaches so their prompt card surfaces.
//! - After an Iris-only restart (`gatewayRestarted == false`), still-running sessions are
//!   re-attached so live streaming resumes immediately.
//! - After a gateway restart (`gatewayRestarted == true`), Iris attaches via `session.resume`,
//!   unblocks any `unknown` pending admissions via `prompt.resolve_unknown`, verifies no turn is
//!   already inflight and the turn did not already complete after capture, and—when
//!   `ui.autoResumeAfterRestart` is enabled—submits a single continuation turn with a
//!   deterministic idempotency key preserving the session's saved model and reasoning effort.

use crate::config::IrisConfig;
use crate::deploy::{classify_gateway_health, GatewayProbe};
use crate::gateway::GatewayClient;
use crate::native_gateway;
use crate::running_sessions;
use crate::session_link::{ModelPick, SessionLinks, SessionTurn};
use crate::{AppState, EventEmitter, IrisState as State};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast;
use tokio::task::AbortHandle;
use uuid::Uuid;

pub mod stopped_tasks;
pub use stopped_tasks::MAX_BACKGROUND_TASKS_PER_SESSION;

pub const JOURNAL_FILENAME: &str = "restart-resume.json";
pub const DEFAULT_TTL_SECS: u64 = 1800;
pub const EVENT_RESTART_RESUME_UPDATED: &str = "iris://restart-resume-updated";

pub const SKIP_WAITING_USER: &str = "waiting for user input/approval";
pub const SKIP_ALREADY_COMPLETED: &str = "already completed";
pub const SKIP_AUTO_RESUME_DISABLED: &str = "auto-resume disabled";
pub const SKIP_TURN_STARTED: &str = "a turn was already running";
const FAILED_REASON_PREFIX: &str = "failed: ";
pub const SKIP_INTERRUPTED_RESUME: &str = "failed: interrupted before resume completed";

pub const RESTART_CONTINUATION_PROMPT: &str = "The Hermes gateway restarted for an update while your previous turn was still in progress. Please inspect the current workspace and conversation transcript, verify what work was already completed, and continue from where you left off without repeating completed side effects.";

/// Reading one agent's background tasks before a restart is given up on after this long.
const BACKGROUND_CAPTURE_TIMEOUT: Duration = Duration::from_secs(8);

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[cfg(not(test))]
const HOST_WAIT_ATTEMPTS: usize = 20;
#[cfg(test)]
const HOST_WAIT_ATTEMPTS: usize = 6;

#[cfg(not(test))]
const HOST_WAIT_INITIAL_MS: u64 = 250;
#[cfg(test)]
const HOST_WAIT_INITIAL_MS: u64 = 20;

#[cfg(not(test))]
const HOST_WAIT_MAX_MS: u64 = 1500;
#[cfg(test)]
const HOST_WAIT_MAX_MS: u64 = 60;

fn default_ttl_secs() -> u64 {
    DEFAULT_TTL_SECS
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Returns the deterministic idempotency / submission key for resuming a session after a restart.
pub fn resume_idempotency_key(restart_id: &str, session_id: &str) -> String {
    format!("iris-restart-resume-{restart_id}-{session_id}")
}

/// Path to `restart-resume.json` beside `config.json`.
pub fn restart_resume_path(config_path: &Path) -> PathBuf {
    match config_path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.join(JOURNAL_FILENAME),
        _ => PathBuf::from(JOURNAL_FILENAME),
    }
}

/// Currently open chat session in the frontend so Iris can reopen it after a restart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveSessionHint {
    pub agent_id: String,
    pub session_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RestartSessionStatus {
    Running,
    NeedsApproval,
    NeedsInput,
    /// The session's turn had finished, but it owned background tasks the gateway restart stops.
    Idle,
}

impl RestartSessionStatus {
    /// Higher caution wins when merging multiple capture sources for the same session.
    fn merge(self, other: Self) -> Self {
        match (self, other) {
            (Self::NeedsApproval, _) | (_, Self::NeedsApproval) => Self::NeedsApproval,
            (Self::NeedsInput, _) | (_, Self::NeedsInput) => Self::NeedsInput,
            (Self::Idle, Self::Idle) => Self::Idle,
            _ => Self::Running,
        }
    }

    pub fn requires_user_consent(self) -> bool {
        matches!(self, Self::NeedsApproval | Self::NeedsInput)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RestartSessionState {
    Pending,
    Resuming,
    Resumed,
    Reattached,
    Skipped,
}

impl RestartSessionState {
    pub fn is_settled(self) -> bool {
        matches!(self, Self::Resumed | Self::Reattached | Self::Skipped)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartSessionEntry {
    pub agent_id: String,
    pub host_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub status: RestartSessionStatus,
    pub state: RestartSessionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_reason: Option<String>,
    /// Background tasks this session owned that the gateway restart stops (gateway restarts only).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub background_tasks: Vec<StoppedBackgroundTask>,
    /// Further stopped tasks of this session beyond `MAX_BACKGROUND_TASKS_PER_SESSION`.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub background_tasks_omitted: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// One background task (a command an agent started with a background terminal call) that was
/// running when Iris restarted its gateway. Hermes ends every such process when its gateway shuts
/// down, so after the restart the owning agent is told what was stopped. No environment is kept,
/// and a command that looks like it holds a secret is stored redacted with `commandWithheld`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoppedBackgroundTask {
    pub task_id: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_secs: Option<u64>,
    /// Whether the task was started to outlive the agent's turn; absent when the bridge plugin
    /// does not report it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persist_on_release: Option<bool>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub command_withheld: bool,
}

impl RestartSessionEntry {
    fn is_failed(&self) -> bool {
        self.state == RestartSessionState::Skipped
            && self
                .skip_reason
                .as_deref()
                .is_some_and(|r| r.starts_with(FAILED_REASON_PREFIX))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartResumeJournal {
    pub restart_id: String,
    pub captured_at_secs: u64,
    #[serde(default = "default_ttl_secs")]
    pub ttl_secs: u64,
    pub gateway_restarted: bool,
    /// True between pre-restart capture and the local gateway actually completing its restart.
    /// While true, entries on the restarting host are not reconciled so an unrelated
    /// `iris://host-link-ready` event cannot re-attach to the old still-running gateway.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub awaiting_restart: bool,
    /// True when an Iris-only rebuild/installer capture merged into this gateway-restart journal
    /// (for example during a combined plugin + app update). If the gateway restart then fails,
    /// cancelling the gateway restart downgrades the journal to Iris-only instead of deleting it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub iris_restart_merged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restarted_host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_session: Option<ActiveSessionHint>,
    #[serde(default)]
    pub sessions: Vec<RestartSessionEntry>,
}

impl RestartResumeJournal {
    pub fn is_expired_at(&self, now: u64) -> bool {
        self.ttl_secs == 0 || now.saturating_sub(self.captured_at_secs) >= self.ttl_secs
    }

    pub fn is_settled(&self) -> bool {
        self.sessions.iter().all(|e| e.state.is_settled())
    }

    pub fn has_pending(&self) -> bool {
        self.sessions
            .iter()
            .any(|e| e.state == RestartSessionState::Pending)
    }

    /// True when this entry belongs to a gateway whose restart has been captured but has not yet
    /// completed, so reconciling it now would talk to the old pre-restart gateway.
    pub fn is_entry_blocked_by_awaiting_restart(&self, entry: &RestartSessionEntry) -> bool {
        self.awaiting_restart && self.host_gateway_restarted(&entry.host_id)
    }

    /// True if at least one `Pending` entry is armed and eligible to be reconciled right now.
    pub fn has_runnable_pending(&self) -> bool {
        self.sessions.iter().any(|e| {
            e.state == RestartSessionState::Pending
                && !self.is_entry_blocked_by_awaiting_restart(e)
        })
    }

    /// True if the given entry belongs to a host whose gateway actually restarted.
    pub fn host_gateway_restarted(&self, host_id: &str) -> bool {
        self.gateway_restarted
            && self
                .restarted_host_id
                .as_deref()
                .map_or(true, |restarted| restarted == host_id)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartResumeCounts {
    pub pending: u32,
    pub resuming: u32,
    pub resumed: u32,
    pub reattached: u32,
    pub skipped: u32,
    pub failed: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartResumeState {
    pub restart_id: String,
    pub captured_at_secs: u64,
    pub ttl_secs: u64,
    pub gateway_restarted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restarted_host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_session: Option<ActiveSessionHint>,
    pub sessions: Vec<RestartSessionEntry>,
    pub counts: RestartResumeCounts,
    pub settled: bool,
}

impl RestartResumeState {
    pub fn from_journal(journal: &RestartResumeJournal) -> Self {
        let mut counts = RestartResumeCounts::default();
        for entry in &journal.sessions {
            match entry.state {
                RestartSessionState::Pending => counts.pending += 1,
                RestartSessionState::Resuming => counts.resuming += 1,
                RestartSessionState::Resumed => counts.resumed += 1,
                RestartSessionState::Reattached => counts.reattached += 1,
                RestartSessionState::Skipped => {
                    if entry.is_failed() {
                        counts.failed += 1;
                    } else {
                        counts.skipped += 1;
                    }
                }
            }
        }
        Self {
            restart_id: journal.restart_id.clone(),
            captured_at_secs: journal.captured_at_secs,
            ttl_secs: journal.ttl_secs,
            gateway_restarted: journal.gateway_restarted,
            restarted_host_id: journal.restarted_host_id.clone(),
            active_session: journal.active_session.clone(),
            sessions: journal.sessions.clone(),
            counts,
            settled: journal.is_settled(),
        }
    }

    pub fn is_expired_at(&self, now: u64) -> bool {
        self.ttl_secs == 0 || now.saturating_sub(self.captured_at_secs) >= self.ttl_secs
    }

    pub fn to_updated_event(&self) -> RestartResumeUpdatedEvent {
        let mut session_ids = Vec::new();
        let mut resumed_session_ids = Vec::new();
        let mut reattached_session_ids = Vec::new();
        let mut skipped_session_ids = Vec::new();
        let mut failed_session_ids = Vec::new();
        for entry in &self.sessions {
            session_ids.push(entry.session_id.clone());
            match entry.state {
                RestartSessionState::Resumed => resumed_session_ids.push(entry.session_id.clone()),
                RestartSessionState::Reattached => {
                    reattached_session_ids.push(entry.session_id.clone())
                }
                RestartSessionState::Skipped => {
                    if entry.is_failed() {
                        failed_session_ids.push(entry.session_id.clone());
                    } else {
                        skipped_session_ids.push(entry.session_id.clone());
                    }
                }
                RestartSessionState::Pending | RestartSessionState::Resuming => {}
            }
        }
        RestartResumeUpdatedEvent {
            restart_id: self.restart_id.clone(),
            gateway_restarted: self.gateway_restarted,
            restarted_host_id: self.restarted_host_id.clone(),
            active_session: self.active_session.clone(),
            pending: self.counts.pending,
            resuming: self.counts.resuming,
            resumed: self.counts.resumed,
            reattached: self.counts.reattached,
            skipped: self.counts.skipped,
            failed: self.counts.failed,
            session_ids,
            resumed_session_ids,
            reattached_session_ids,
            skipped_session_ids,
            failed_session_ids,
            settled: self.settled,
            sessions: self.sessions.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartResumeUpdatedEvent {
    pub restart_id: String,
    pub gateway_restarted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restarted_host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_session: Option<ActiveSessionHint>,
    pub pending: u32,
    pub resuming: u32,
    pub resumed: u32,
    pub reattached: u32,
    pub skipped: u32,
    pub failed: u32,
    pub session_ids: Vec<String>,
    pub resumed_session_ids: Vec<String>,
    pub reattached_session_ids: Vec<String>,
    pub skipped_session_ids: Vec<String>,
    pub failed_session_ids: Vec<String>,
    pub settled: bool,
    pub sessions: Vec<RestartSessionEntry>,
}

// ---------------------------------------------------------------------------------------
// Low-level atomic journal disk helpers
// ---------------------------------------------------------------------------------------

/// Loads a journal from `path`, pruning it from disk if it has exceeded its TTL.
pub fn load_journal_at(path: &Path, now: u64) -> Option<RestartResumeJournal> {
    let raw = std::fs::read_to_string(path).ok()?;
    let Ok(mut journal) = serde_json::from_str::<RestartResumeJournal>(&raw) else {
        return None;
    };
    if journal.restart_id.trim().is_empty() || journal.is_expired_at(now) {
        let _ = std::fs::remove_file(path);
        return None;
    }
    journal.sessions.retain(|e| {
        !e.agent_id.trim().is_empty()
            && !e.host_id.trim().is_empty()
            && !e.session_id.trim().is_empty()
    });
    Some(journal)
}

/// Persists a journal atomically using a unique sibling temp file and rename.
pub fn save_journal_atomic(path: &Path, journal: &RestartResumeJournal) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            crate::private_files::create_dir_all(parent)?;
        }
    }
    let body = serde_json::to_string_pretty(journal).map_err(std::io::Error::other)?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("json.{}.{}.tmp", std::process::id(), seq));
    crate::private_files::write(&tmp, body)?;
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

fn remove_journal(path: &Path) {
    let _ = std::fs::remove_file(path);
}

// ---------------------------------------------------------------------------------------
// RestartResumeManager: coordinates atomic disk claims, active hint & recent state
// ---------------------------------------------------------------------------------------

pub struct RestartResumeManager {
    path: PathBuf,
    file_lock: Mutex<()>,
    reconcile_lock: tokio::sync::Mutex<()>,
    active_hint: Mutex<Option<ActiveSessionHint>>,
    recent_state: Mutex<Option<RestartResumeState>>,
}

impl RestartResumeManager {
    pub fn beside_config(config_path: &Path) -> Self {
        Self::new(restart_resume_path(config_path))
    }

    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            file_lock: Mutex::new(()),
            reconcile_lock: tokio::sync::Mutex::new(()),
            active_hint: Mutex::new(None),
            recent_state: Mutex::new(None),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn set_active_hint(&self, agent_id: Option<String>, session_id: Option<String>) {
        let cleaned = match (agent_id, session_id) {
            (Some(a), Some(s)) => {
                let a = a.trim().to_string();
                let s = s.trim().to_string();
                (!a.is_empty() && !s.is_empty()).then_some(ActiveSessionHint {
                    agent_id: a,
                    session_id: s,
                })
            }
            _ => None,
        };
        if let Ok(mut guard) = self.active_hint.lock() {
            *guard = cleaned;
        }
    }

    pub fn active_hint(&self) -> Option<ActiveSessionHint> {
        self.active_hint.lock().ok().and_then(|g| g.clone())
    }

    pub fn load_live_journal(&self) -> Option<RestartResumeJournal> {
        self.load_live_journal_at(now_secs())
    }

    pub fn load_live_journal_at(&self, now: u64) -> Option<RestartResumeJournal> {
        let _guard = self.file_lock.lock().unwrap_or_else(|p| p.into_inner());
        load_journal_at(&self.path, now)
    }

    /// Writes a newly captured pre-restart journal atomically.
    ///
    /// When an Iris-only capture (`gateway_restarted == false`) arrives while an unexpired
    /// `gateway_restarted == true` journal still has pending entries (for example during a
    /// combined plugin + app update), merges new sessions into the existing journal so the
    /// pending gateway-restart resume is never downgraded or lost.
    pub fn write_captured_journal(
        &self,
        gateway_restarted: bool,
        restarted_host_id: Option<String>,
        entries: Vec<RestartSessionEntry>,
    ) -> Result<RestartResumeJournal, String> {
        self.write_captured_journal_at(gateway_restarted, restarted_host_id, entries, now_secs())
    }

    pub fn write_captured_journal_at(
        &self,
        gateway_restarted: bool,
        restarted_host_id: Option<String>,
        entries: Vec<RestartSessionEntry>,
        now: u64,
    ) -> Result<RestartResumeJournal, String> {
        self.write_captured_journal_with_arm_at(
            gateway_restarted,
            restarted_host_id,
            entries,
            false,
            now,
        )
    }

    pub fn write_captured_journal_with_arm_at(
        &self,
        gateway_restarted: bool,
        restarted_host_id: Option<String>,
        entries: Vec<RestartSessionEntry>,
        awaiting_restart: bool,
        now: u64,
    ) -> Result<RestartResumeJournal, String> {
        let _guard = self.file_lock.lock().unwrap_or_else(|p| p.into_inner());
        let active_session = self.active_hint();

        if !gateway_restarted {
            if let Some(mut existing) = load_journal_at(&self.path, now) {
                if existing.gateway_restarted && existing.has_pending() {
                    existing.iris_restart_merged = true;
                    if let Some(hint) = active_session {
                        existing.active_session = Some(hint);
                    }
                    for entry in entries {
                        let dup = existing.sessions.iter().any(|e| {
                            e.agent_id == entry.agent_id && e.session_id == entry.session_id
                        });
                        if !dup {
                            existing.sessions.push(entry);
                        }
                    }
                    save_journal_atomic(&self.path, &existing)
                        .map_err(|e| format!("failed to write restart-resume journal: {e}"))?;
                    return Ok(existing);
                }
            }
        }

        let journal = RestartResumeJournal {
            restart_id: Uuid::new_v4().to_string(),
            captured_at_secs: now,
            ttl_secs: DEFAULT_TTL_SECS,
            gateway_restarted,
            awaiting_restart: gateway_restarted && awaiting_restart,
            iris_restart_merged: false,
            restarted_host_id,
            active_session,
            sessions: entries,
        };

        if let Ok(mut recent) = self.recent_state.lock() {
            *recent = None;
        }

        if journal.sessions.is_empty() && journal.active_session.is_none() {
            remove_journal(&self.path);
            return Ok(journal);
        }

        save_journal_atomic(&self.path, &journal)
            .map_err(|e| format!("failed to write restart-resume journal: {e}"))?;
        Ok(journal)
    }

    /// Marks a captured gateway-restart journal as armed once the gateway restart has actually
    /// completed (or entered post-stop `StillStarting`), allowing reconciliation to proceed.
    pub fn arm_gateway_restart(&self, restart_id: Option<&str>) -> bool {
        self.arm_gateway_restart_at(restart_id, now_secs())
    }

    pub fn arm_gateway_restart_at(&self, restart_id: Option<&str>, now: u64) -> bool {
        let _guard = self.file_lock.lock().unwrap_or_else(|p| p.into_inner());
        let Some(mut journal) = load_journal_at(&self.path, now) else {
            return false;
        };
        if let Some(expected) = restart_id {
            if journal.restart_id != expected {
                return false;
            }
        }
        if !journal.awaiting_restart {
            return false;
        }
        journal.awaiting_restart = false;
        save_journal_atomic(&self.path, &journal).is_ok()
    }

    /// Cancels an unarmed gateway-restart journal when the restart command fails before the
    /// gateway restarts. If an Iris-only rebuild/installer capture merged into the journal
    /// (combined update), downgrades it in place to an Iris-only journal (`gateway_restarted = false`,
    /// `awaiting_restart = false`) so the relaunched app still reopens the active chat and
    /// re-attaches running turns; otherwise removes the journal file.
    pub fn cancel_unarmed_journal(&self, restart_id: Option<&str>) -> bool {
        self.cancel_unarmed_journal_at(restart_id, now_secs())
    }

    pub fn cancel_unarmed_journal_at(&self, restart_id: Option<&str>, now: u64) -> bool {
        let _guard = self.file_lock.lock().unwrap_or_else(|p| p.into_inner());
        let Some(mut journal) = load_journal_at(&self.path, now) else {
            return false;
        };
        if !journal.awaiting_restart {
            return false;
        }
        if let Some(expected) = restart_id {
            if journal.restart_id != expected {
                return false;
            }
        }
        if journal.iris_restart_merged {
            journal.gateway_restarted = false;
            journal.awaiting_restart = false;
            journal.restarted_host_id = None;
            // The gateway did not restart, so its background tasks are still running.
            journal
                .sessions
                .retain(|e| e.status != RestartSessionStatus::Idle);
            for entry in &mut journal.sessions {
                entry.background_tasks.clear();
                entry.background_tasks_omitted = 0;
            }
            return save_journal_atomic(&self.path, &journal).is_ok();
        }
        remove_journal(&self.path);
        true
    }

    /// Recovers stale in-flight journal state left on disk when a previous Iris process exited:
    /// - Any entry still marked `Resuming` was interrupted before completion and is settled as
    ///   `Skipped` (`SKIP_INTERRUPTED_RESUME`) so it never wedges the journal or absorbs later
    ///   Iris-only captures.
    /// - Any `awaiting_restart` flag from a prior process is cleared so pending entries can be
    ///   reconciled once hosts connect.
    /// - If every entry is now settled, caches the state in memory and prunes the journal file.
    pub fn recover_stale_on_startup(&self) -> Option<RestartResumeState> {
        self.recover_stale_on_startup_at(now_secs())
    }

    pub fn recover_stale_on_startup_at(&self, now: u64) -> Option<RestartResumeState> {
        let _guard = self.file_lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut journal = load_journal_at(&self.path, now)?;
        let mut changed = false;
        for entry in &mut journal.sessions {
            if entry.state == RestartSessionState::Resuming {
                entry.state = RestartSessionState::Skipped;
                entry.skip_reason = Some(SKIP_INTERRUPTED_RESUME.to_string());
                changed = true;
            }
        }
        if journal.awaiting_restart {
            journal.awaiting_restart = false;
            changed = true;
        }
        if !changed {
            return None;
        }
        let state = RestartResumeState::from_journal(&journal);
        if journal.is_settled() {
            if let Ok(mut recent) = self.recent_state.lock() {
                *recent = Some(state.clone());
            }
            remove_journal(&self.path);
        } else {
            let _ = save_journal_atomic(&self.path, &journal);
        }
        Some(state)
    }

    /// Atomically transitions one `Pending` entry to `Resuming` on disk before any network send.
    /// Returns `None` if the entry was already claimed, settled, expired, or removed.
    pub fn claim_pending_entry(
        &self,
        restart_id: &str,
        agent_id: &str,
        session_id: &str,
    ) -> Option<RestartSessionEntry> {
        self.claim_pending_entry_at(restart_id, agent_id, session_id, now_secs())
    }

    pub fn claim_pending_entry_at(
        &self,
        restart_id: &str,
        agent_id: &str,
        session_id: &str,
        now: u64,
    ) -> Option<RestartSessionEntry> {
        let _guard = self.file_lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut journal = load_journal_at(&self.path, now)?;
        if journal.restart_id != restart_id {
            return None;
        }
        let blocked_host = journal.awaiting_restart;
        let restarted_host = journal.restarted_host_id.clone();
        let gw_restarted = journal.gateway_restarted;
        let entry = journal.sessions.iter_mut().find(|e| {
            let entry_blocked = blocked_host
                && gw_restarted
                && restarted_host
                    .as_deref()
                    .map_or(true, |restarted| restarted == e.host_id);
            e.agent_id == agent_id
                && e.session_id == session_id
                && e.state == RestartSessionState::Pending
                && !entry_blocked
        })?;
        entry.state = RestartSessionState::Resuming;
        let claimed = entry.clone();
        if save_journal_atomic(&self.path, &journal).is_err() {
            return None;
        }
        Some(claimed)
    }

    /// Updates a claimed entry to its settled state, pruning `restart-resume.json` once every
    /// entry in the journal is settled while caching the recent state in memory.
    pub fn settle_entry(
        &self,
        restart_id: &str,
        agent_id: &str,
        session_id: &str,
        new_state: RestartSessionState,
        new_run_id: Option<String>,
        skip_reason: Option<String>,
    ) -> Option<RestartResumeState> {
        self.settle_entry_at(
            restart_id,
            agent_id,
            session_id,
            new_state,
            new_run_id,
            skip_reason,
            now_secs(),
        )
    }

    pub fn settle_entry_at(
        &self,
        restart_id: &str,
        agent_id: &str,
        session_id: &str,
        new_state: RestartSessionState,
        new_run_id: Option<String>,
        skip_reason: Option<String>,
        now: u64,
    ) -> Option<RestartResumeState> {
        let _guard = self.file_lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut journal = load_journal_at(&self.path, now)?;
        if journal.restart_id != restart_id {
            return None;
        }
        if let Some(entry) = journal
            .sessions
            .iter_mut()
            .find(|e| e.agent_id == agent_id && e.session_id == session_id)
        {
            entry.state = new_state;
            if let Some(rid) = new_run_id {
                entry.run_id = Some(rid);
            }
            entry.skip_reason = skip_reason;
        }
        let state = RestartResumeState::from_journal(&journal);
        if journal.is_settled() {
            if let Ok(mut recent) = self.recent_state.lock() {
                *recent = Some(state.clone());
            }
            remove_journal(&self.path);
        } else {
            let _ = save_journal_atomic(&self.path, &journal);
        }
        Some(state)
    }

    /// If a journal exists on disk and has zero unsettled entries (for example only an
    /// `activeSession` hint), caches it into memory and prunes `restart-resume.json`.
    pub fn prune_if_settled(&self) -> Option<RestartResumeState> {
        let _guard = self.file_lock.lock().unwrap_or_else(|p| p.into_inner());
        let now = now_secs();
        let journal = load_journal_at(&self.path, now)?;
        let state = RestartResumeState::from_journal(&journal);
        if journal.is_settled() {
            if let Ok(mut recent) = self.recent_state.lock() {
                *recent = Some(state.clone());
            }
            remove_journal(&self.path);
        }
        Some(state)
    }

    /// Returns pending journal state on disk or the most recent settled recovery state
    /// (including `activeSession` so the frontend can reopen the user's chat after restart).
    pub fn get_state(&self) -> Option<RestartResumeState> {
        self.get_state_at(now_secs())
    }

    pub fn get_state_at(&self, now: u64) -> Option<RestartResumeState> {
        let _guard = self.file_lock.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(journal) = load_journal_at(&self.path, now) {
            return Some(RestartResumeState::from_journal(&journal));
        }
        if let Ok(mut recent) = self.recent_state.lock() {
            if let Some(st) = recent.as_ref() {
                if st.is_expired_at(now) {
                    *recent = None;
                } else {
                    return Some(st.clone());
                }
            }
        }
        None
    }
}

// ---------------------------------------------------------------------------------------
// Shared execution context (cloneable across deploy, updater, startup listeners, tests)
// ---------------------------------------------------------------------------------------

#[derive(Clone)]
pub struct RestartResumeContext {
    pub config: Arc<RwLock<IrisConfig>>,
    pub gateway: Arc<GatewayClient>,
    pub links: Arc<SessionLinks>,
    pub manager: Arc<RestartResumeManager>,
    pub active_streams: Arc<Mutex<std::collections::HashMap<String, AbortHandle>>>,
    pub local_model_lock: Arc<tokio::sync::RwLock<()>>,
    pub emitter: EventEmitter,
}

impl RestartResumeContext {
    pub fn from_app_state(state: &AppState) -> Self {
        Self {
            config: Arc::clone(&state.config),
            gateway: Arc::clone(&state.gateway),
            links: Arc::clone(&state.links),
            manager: Arc::clone(&state.restart_resume),
            active_streams: Arc::clone(&state.active_streams),
            local_model_lock: Arc::clone(&state.local_model_lock),
            emitter: state.event_emitter(),
        }
    }

    pub fn snapshot_config(&self) -> Result<IrisConfig, String> {
        self.config
            .read()
            .map(|c| c.clone())
            .map_err(|_| "config lock poisoned".to_string())
    }
}

// ---------------------------------------------------------------------------------------
// Pre-restart capture
// ---------------------------------------------------------------------------------------

/// Snapshots currently running sessions, open approval/clarify prompts, and the active
/// frontend session hint into `restart-resume.json` before a gateway or Iris restart.
pub async fn capture_before_restart(
    ctx: &RestartResumeContext,
    gateway_restarted: bool,
    restarted_host_id: Option<String>,
) -> Result<RestartResumeJournal, String> {
    let cfg = ctx.snapshot_config()?;
    let target_host_filter = if gateway_restarted {
        restarted_host_id.as_deref()
    } else {
        None
    };

    let mut collected: Collected = BTreeMap::new();
    let mut record = |collected: &mut Collected,
                      agent_id: &str,
                      host_id: &str,
                      session_id: &str,
                      run_id: Option<String>,
                      status: RestartSessionStatus| {
        record_session(
            collected,
            target_host_filter,
            agent_id,
            host_id,
            session_id,
            run_id,
            status,
        )
    };

    // 1. In-memory native SessionLinks active non-terminal runs & open approval/clarify prompts.
    for active in ctx.links.active_non_terminal_sessions() {
        let status = if active.has_approval {
            RestartSessionStatus::NeedsApproval
        } else if active.has_clarify {
            RestartSessionStatus::NeedsInput
        } else {
            RestartSessionStatus::Running
        };
        record(
            &mut collected,
            &active.agent_id,
            &active.host_id,
            &active.session_id,
            active.run_id,
            status,
        );
    }

    // 2. Gateway-wide running sessions (native WS `session.list(scope="live")` + legacy HTTP bridge).
    let api_only_cfg = IrisConfig {
        agents: cfg
            .agents
            .iter()
            .filter(|a| cfg.agent_uses_legacy_http_api(&a.id))
            .cloned()
            .collect(),
        ..cfg.clone()
    };

    let (native_running, legacy_running, pending_approvals) = tokio::join!(
        ctx.links.running_session_keys(),
        async {
            if api_only_cfg.agents.is_empty() {
                Vec::new()
            } else {
                running_sessions::fetch_running_session_keys(&ctx.gateway, &api_only_cfg).await
            }
        },
        native_gateway::list_pending_approvals_hybrid_with(&ctx.links, &ctx.gateway, None, &cfg),
    );

    for key in native_running.into_iter().chain(legacy_running.into_iter()) {
        if let Some((agent_id, session_id)) = key.split_once(':') {
            if let Some((_, host)) = cfg.host_for_agent(agent_id) {
                record(
                    &mut collected,
                    agent_id,
                    &host.id,
                    session_id,
                    None,
                    RestartSessionStatus::Running,
                );
            }
        }
    }

    // 3. Active legacy SSE streams (`active_streams` keyed as `<agentId>:<runId>`).
    let stream_keys: Vec<(String, String)> = ctx
        .active_streams
        .lock()
        .map(|m| {
            m.keys()
                .filter_map(|k| {
                    k.split_once(':')
                        .map(|(a, r)| (a.to_string(), r.to_string()))
                })
                .collect()
        })
        .unwrap_or_default();

    let stream_probes = join_all(stream_keys.into_iter().map(|(agent_id, run_id)| {
        let gw = Arc::clone(&ctx.gateway);
        let cfg_ref = &cfg;
        async move {
            let res = tokio::time::timeout(
                Duration::from_secs(4),
                gw.get_run(cfg_ref, &agent_id, &run_id),
            )
            .await;
            (agent_id, run_id, res.ok().and_then(Result::ok))
        }
    }))
    .await;

    for (agent_id, run_id, run_opt) in stream_probes {
        let Some((_, host)) = cfg.host_for_agent(&agent_id) else {
            continue;
        };
        let Some(run) = run_opt else {
            continue;
        };
        let status_word = run
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if matches!(
            status_word.as_str(),
            "completed" | "cancelled" | "failed" | "interrupted"
        ) {
            continue;
        }
        let Some(session_id) = run.get("session_id").and_then(Value::as_str) else {
            continue;
        };
        let status = classify_run_status(&run);
        record(&mut collected, &agent_id, &host.id, session_id, Some(run_id), status);
    }

    // 4. Flag any session with an open gateway-wide pending approval so it is NEVER auto-resumed.
    for approval in pending_approvals {
        record(
            &mut collected,
            &approval.agent_id,
            &approval.host_id,
            &approval.session_id,
            approval.run_id,
            RestartSessionStatus::NeedsApproval,
        );
    }

    // 5. Background tasks on the gateway about to restart. Hermes ends them all on shutdown, so
    //    record them under the session that started them, including sessions whose turn had
    //    already finished (`Idle`). Only a gateway restart stops them.
    let mut stopped: BTreeMap<(String, String), (Vec<StoppedBackgroundTask>, u32)> = BTreeMap::new();
    if gateway_restarted {
        if let Some(host_id) = restarted_host_id.as_deref() {
            let listed = capture_background_tasks(ctx, &cfg, host_id).await;
            for (agent_id, task) in listed {
                let candidates = stopped_tasks::owner_candidates(&task);
                let Some(owner) = candidates
                    .iter()
                    .find(|sid| collected.contains_key(&(agent_id.clone(), (*sid).clone())))
                    .or_else(|| candidates.first())
                    .cloned()
                else {
                    continue; // no session to tell
                };
                let Some(record_task) = stopped_tasks::stopped_task_from_listing(&task) else {
                    continue;
                };
                record(
                    &mut collected,
                    &agent_id,
                    host_id,
                    &owner,
                    None,
                    RestartSessionStatus::Idle,
                );
                let slot = stopped.entry((agent_id, owner)).or_default();
                if slot.0.len() < MAX_BACKGROUND_TASKS_PER_SESSION {
                    slot.0.push(record_task);
                } else {
                    slot.1 = slot.1.saturating_add(1);
                }
            }
        }
    }

    let entries: Vec<RestartSessionEntry> = collected
        .into_iter()
        .map(|((agent_id, session_id), (host_id, run_id, status))| {
            let (background_tasks, background_tasks_omitted) = stopped
                .remove(&(agent_id.clone(), session_id.clone()))
                .unwrap_or_default();
            RestartSessionEntry {
                agent_id,
                host_id,
                session_id,
                run_id,
                status,
                state: RestartSessionState::Pending,
                skip_reason: None,
                background_tasks,
                background_tasks_omitted,
            }
        })
        // A session recorded only for its tasks keeps its place only while it still has some.
        .filter(|e| e.status != RestartSessionStatus::Idle || !e.background_tasks.is_empty())
        .collect();

    ctx.manager.write_captured_journal_with_arm_at(
        gateway_restarted,
        restarted_host_id,
        entries,
        gateway_restarted,
        now_secs(),
    )
}

type Collected = BTreeMap<(String, String), (String, Option<String>, RestartSessionStatus)>;

/// Adds one captured session, merging with an earlier record of it (the more cautious status
/// wins). Sessions on other hosts than `host_filter` are ignored.
fn record_session(
    collected: &mut Collected,
    host_filter: Option<&str>,
    agent_id: &str,
    host_id: &str,
    session_id: &str,
    run_id: Option<String>,
    status: RestartSessionStatus,
) {
    let agent_id = agent_id.trim();
    let host_id = host_id.trim();
    let session_id = session_id.trim();
    if agent_id.is_empty() || host_id.is_empty() || session_id.is_empty() {
        return;
    }
    if let Some(filter_host) = host_filter {
        if host_id != filter_host {
            return;
        }
    }
    let key = (agent_id.to_string(), session_id.to_string());
    match collected.get_mut(&key) {
        Some(existing) => {
            if existing.1.is_none() {
                existing.1 = run_id;
            }
            existing.2 = existing.2.merge(status);
        }
        None => {
            collected.insert(key, (host_id.to_string(), run_id, status));
        }
    }
}

/// The running background tasks of every agent on `host_id`, read through the bridge plugin in
/// parallel, as `(agent_id, normalized task)`. An agent whose tasks cannot be read (no plugin,
/// HTTP API host, no answer in time) adds nothing. A process reported to several profiles of one
/// gateway is kept once.
async fn capture_background_tasks(
    ctx: &RestartResumeContext,
    cfg: &IrisConfig,
    host_id: &str,
) -> Vec<(String, Value)> {
    let Some(host) = cfg.hosts.iter().find(|h| h.id == host_id) else {
        return Vec::new();
    };
    let calls = cfg
        .agents
        .iter()
        .filter(|a| a.host_id == host_id)
        .map(|agent| async move {
            let listed = tokio::time::timeout(
                BACKGROUND_CAPTURE_TIMEOUT,
                crate::background_tasks::list_running_for_restart(&ctx.links, cfg, agent, host),
            )
            .await
            .ok()
            .flatten()
            .unwrap_or_default();
            (agent.id.clone(), listed)
        });
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for (agent_id, tasks) in join_all(calls).await {
        for task in tasks {
            let id = task.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            if !id.is_empty() && seen.insert(id) {
                out.push((agent_id.clone(), task));
            }
        }
    }
    out
}

fn classify_run_status(run: &Value) -> RestartSessionStatus {
    let status = run
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if status == "waiting_for_approval" || status == "needs_approval" {
        return RestartSessionStatus::NeedsApproval;
    }
    if status == "waiting_for_input" || status == "needs_input" || status == "waiting_for_clarify" {
        return RestartSessionStatus::NeedsInput;
    }
    if let Some(controls) = run.get("pending_controls").and_then(Value::as_array) {
        for ctrl in controls {
            match ctrl.get("kind").and_then(Value::as_str) {
                Some("approval") => return RestartSessionStatus::NeedsApproval,
                Some("clarify") | Some("input") => return RestartSessionStatus::NeedsInput,
                _ => {}
            }
        }
    }
    RestartSessionStatus::Running
}

// ---------------------------------------------------------------------------------------
// Stored message completion check (pure)
// ---------------------------------------------------------------------------------------

/// Parses a message timestamp (Unix seconds, Unix milliseconds, or ISO-8601 UTC/offset string)
/// into whole Unix epoch seconds.
pub fn parse_timestamp_secs(value: &Value) -> Option<u64> {
    match value {
        Value::Number(n) => {
            let raw = n.as_f64()?;
            if !raw.is_finite() || raw <= 0.0 {
                return None;
            }
            if raw >= 1_000_000_000_000.0 {
                Some((raw / 1000.0) as u64)
            } else {
                Some(raw as u64)
            }
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            if let Ok(raw) = trimmed.parse::<f64>() {
                if raw.is_finite() && raw > 0.0 {
                    return Some(if raw >= 1_000_000_000_000.0 {
                        (raw / 1000.0) as u64
                    } else {
                        raw as u64
                    });
                }
            }
            parse_iso8601_secs(trimmed)
        }
        _ => None,
    }
}

/// Parses `YYYY-MM-DDTHH:MM:SS[.frac](Z|+HH:MM|-HH:MM)` into Unix epoch seconds.
fn parse_iso8601_secs(raw: &str) -> Option<u64> {
    let bytes = raw.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let sep = bytes[10];
    if bytes[4] != b'-' || bytes[7] != b'-' || (sep != b'T' && sep != b't' && sep != b' ') {
        return None;
    }
    if bytes[13] != b':' || bytes[16] != b':' {
        return None;
    }
    let year: i64 = raw.get(0..4)?.parse().ok()?;
    let month: u32 = raw.get(5..7)?.parse().ok()?;
    let day: u32 = raw.get(8..10)?.parse().ok()?;
    let hour: i64 = raw.get(11..13)?.parse().ok()?;
    let minute: i64 = raw.get(14..16)?.parse().ok()?;
    let second: i64 = raw.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let mut rest = raw.get(19..)?;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot
            .bytes()
            .take_while(|b| b.is_ascii_digit())
            .count();
        rest = after_dot.get(digits..)?;
    }
    let offset_secs: i64 = if rest.is_empty() || rest.eq_ignore_ascii_case("Z") {
        0
    } else if rest.len() >= 6 && (rest.starts_with('+') || rest.starts_with('-')) {
        let sign: i64 = if rest.starts_with('+') { 1 } else { -1 };
        let off_h: i64 = rest.get(1..3)?.parse().ok()?;
        let off_m: i64 = rest.get(4..6)?.parse().ok()?;
        sign * (off_h * 3600 + off_m * 60)
    } else {
        return None;
    };

    // Howard Hinnant's civil-to-days algorithm (days since 1970-01-01).
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + (doe as i64) - 719_468;
    let total = days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs;
    u64::try_from(total).ok()
}

fn message_has_text_content(msg: &Value) -> bool {
    let content = msg.get("content").or_else(|| msg.get("text"));
    match content {
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(Value::Array(parts)) => parts.iter().any(|p| {
            p.get("text")
                .and_then(Value::as_str)
                .is_some_and(|t| !t.trim().is_empty())
        }),
        _ => false,
    }
}

fn message_has_tool_calls(msg: &Value) -> bool {
    msg.get("tool_calls")
        .and_then(Value::as_array)
        .is_some_and(|calls| !calls.is_empty())
}

fn message_timestamp_secs(msg: &Value) -> Option<u64> {
    msg.get("timestamp")
        .or_else(|| msg.get("created_at"))
        .or_else(|| msg.get("createdAt"))
        .and_then(parse_timestamp_secs)
}

/// Returns `true` when the latest stored non-system message in `payload` is a clean final
/// assistant reply (no pending `tool_calls`, non-empty text) timestamped at or after
/// `captured_at_secs`.
pub fn did_turn_complete_after_capture(payload: &Value, captured_at_secs: u64) -> bool {
    let Some(items) = payload
        .get("messages")
        .or_else(|| payload.get("rows"))
        .and_then(Value::as_array)
    else {
        return false;
    };
    let non_system: Vec<&Value> = items
        .iter()
        .filter(|m| {
            !matches!(
                m.get("role")
                    .and_then(Value::as_str)
                    .map(|r| r.trim().to_ascii_lowercase())
                    .as_deref(),
                Some("system")
            )
        })
        .collect();
    if non_system.is_empty() {
        return false;
    }
    // Transcripts are normally oldest-to-newest; tolerate newest-first responses defensively.
    let first = non_system[0];
    let last = *non_system.last().unwrap();
    let latest = match (message_timestamp_secs(first), message_timestamp_secs(last)) {
        (Some(ft), Some(lt)) if ft > lt => first,
        _ => last,
    };

    let is_assistant = latest
        .get("role")
        .and_then(Value::as_str)
        .is_some_and(|r| r.trim().eq_ignore_ascii_case("assistant"));
    if !is_assistant {
        return false;
    }
    if message_has_tool_calls(latest) || !message_has_text_content(latest) {
        return false;
    }
    let Some(ts) = message_timestamp_secs(latest) else {
        return false;
    };
    ts >= captured_at_secs
}

// ---------------------------------------------------------------------------------------
// Post-restart host readiness & reconciliation
// ---------------------------------------------------------------------------------------

async fn wait_for_host_ready(ctx: &RestartResumeContext, cfg: &IrisConfig, host_id: &str) -> bool {
    let mut delay_ms = HOST_WAIT_INITIAL_MS;
    for attempt in 0..HOST_WAIT_ATTEMPTS {
        if let Some(host_link) = ctx.links.host_link(cfg, host_id) {
            if host_link.is_connected() || host_link.ensure_connected().await.is_ok() {
                return true;
            }
        } else {
            let health = ctx.gateway.host_health(cfg, host_id).await;
            if classify_gateway_health(&health) == GatewayProbe::Healthy {
                return true;
            }
        }
        if attempt + 1 < HOST_WAIT_ATTEMPTS {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            delay_ms = (delay_ms.saturating_mul(2)).min(HOST_WAIT_MAX_MS);
        }
    }
    false
}

/// Idempotently reconciles & resumes any pending sessions in `restart-resume.json`.
///
/// Safe to call concurrently or repeatedly: each entry is claimed atomically on disk
/// (`pending` -> `resuming`) before any turn is submitted, so a session can be resumed at most
/// once per `restartId`.
pub async fn run_restart_resume_with_context(
    ctx: &RestartResumeContext,
) -> Result<Option<RestartResumeState>, String> {
    let _reconcile_guard = ctx.manager.reconcile_lock.lock().await;
    let cfg = ctx.snapshot_config()?;

    let Some(journal) = ctx.manager.load_live_journal() else {
        return Ok(ctx.manager.get_state());
    };

    if !journal.has_runnable_pending() {
        if journal.is_settled() {
            let settled = ctx.manager.prune_if_settled();
            return Ok(settled.or_else(|| ctx.manager.get_state()));
        }
        return Ok(ctx.manager.get_state());
    }

    // Collect distinct host IDs that have armed pending entries and wait for them to become healthy.
    let pending_hosts: Vec<String> = {
        let mut seen = HashSet::new();
        journal
            .sessions
            .iter()
            .filter(|e| {
                e.state == RestartSessionState::Pending
                    && !journal.is_entry_blocked_by_awaiting_restart(e)
            })
            .filter_map(|e| seen.insert(e.host_id.clone()).then_some(e.host_id.clone()))
            .collect()
    };

    let cfg_ref = &cfg;
    let readiness = join_all(pending_hosts.into_iter().map(|host_id| async move {
        let ready = wait_for_host_ready(ctx, cfg_ref, &host_id).await;
        (host_id, ready)
    }))
    .await;
    let ready_hosts: HashSet<String> = readiness
        .into_iter()
        .filter_map(|(host_id, ready)| ready.then_some(host_id))
        .collect();

    let mut latest_state: Option<RestartResumeState> = None;

    for candidate in &journal.sessions {
        if candidate.state != RestartSessionState::Pending {
            continue;
        }
        if journal.is_entry_blocked_by_awaiting_restart(candidate) {
            continue;
        }
        if !ready_hosts.contains(&candidate.host_id) {
            continue;
        }
        let Some(entry) = ctx.manager.claim_pending_entry(
            &journal.restart_id,
            &candidate.agent_id,
            &candidate.session_id,
        ) else {
            continue;
        };

        let (next_state, next_run_id, skip_reason) =
            reconcile_claimed_entry(ctx, &cfg, &journal, &entry).await;

        if let Some(updated) = ctx.manager.settle_entry(
            &journal.restart_id,
            &entry.agent_id,
            &entry.session_id,
            next_state,
            next_run_id,
            skip_reason,
        ) {
            ctx.emitter
                .emit(EVENT_RESTART_RESUME_UPDATED, &updated.to_updated_event());
            latest_state = Some(updated);
        }
    }

    if latest_state.is_none() {
        latest_state = ctx.manager.prune_if_settled().or_else(|| ctx.manager.get_state());
    }
    Ok(latest_state)
}

async fn reconcile_claimed_entry(
    ctx: &RestartResumeContext,
    cfg: &IrisConfig,
    journal: &RestartResumeJournal,
    entry: &RestartSessionEntry,
) -> (RestartSessionState, Option<String>, Option<String>) {
    let uses_link = crate::session_link::session_uses_link(cfg, &entry.agent_id);
    let link_opt = if uses_link {
        ctx.links.link(cfg, &entry.agent_id)
    } else {
        None
    };

    // Rule 1: Never auto-resume a session waiting for user approval or clarify input.
    if entry.status.requires_user_consent() {
        if let Some(ref link) = link_opt {
            let _ = link.watch(Some(&entry.session_id)).await;
        }
        return (
            RestartSessionState::Skipped,
            None,
            Some(SKIP_WAITING_USER.to_string()),
        );
    }

    let gateway_restarted = journal.host_gateway_restarted(&entry.host_id);

    // Rule 2: Iris-only restart (or host whose gateway did NOT restart) -> re-attach only.
    if !gateway_restarted {
        if let Some(ref link) = link_opt {
            return match link.watch(Some(&entry.session_id)).await {
                Ok(()) => (RestartSessionState::Reattached, None, None),
                Err(err) => (
                    RestartSessionState::Skipped,
                    None,
                    Some(format!("{FAILED_REASON_PREFIX}{err}")),
                ),
            };
        }
        // Legacy HTTP API host: refresh active run so any live turn can be re-subscribed.
        if let Some(ref run_id) = entry.run_id {
            match ctx.gateway.get_run(cfg, &entry.agent_id, run_id).await {
                Ok(run) => {
                    let status_word = run
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    if status_word == "completed" {
                        return (
                            RestartSessionState::Skipped,
                            None,
                            Some(SKIP_ALREADY_COMPLETED.to_string()),
                        );
                    }
                    let classified = classify_run_status(&run);
                    if classified.requires_user_consent() {
                        return (
                            RestartSessionState::Skipped,
                            None,
                            Some(SKIP_WAITING_USER.to_string()),
                        );
                    }
                    if matches!(status_word.as_str(), "running" | "queued") {
                        ctx.emitter.emit(
                            "iris://session-turn",
                            &SessionTurn {
                                agent_id: entry.agent_id.clone(),
                                session_id: entry.session_id.clone(),
                                run_id: run_id.clone(),
                                origin: "external".to_string(),
                                display_kind: None,
                                display_text: None,
                                text: None,
                                in_progress: true,
                            },
                        );
                    }
                    return (RestartSessionState::Reattached, None, None);
                }
                Err(err) => {
                    return (
                        RestartSessionState::Skipped,
                        None,
                        Some(format!("{FAILED_REASON_PREFIX}{err}")),
                    );
                }
            }
        }
        return match ctx
            .gateway
            .get_session(cfg, &entry.agent_id, &entry.session_id)
            .await
        {
            Ok(_) => (RestartSessionState::Reattached, None, None),
            Err(err) => (
                RestartSessionState::Skipped,
                None,
                Some(format!("{FAILED_REASON_PREFIX}{err}")),
            ),
        };
    }

    // Rule 3: Gateway restarted (`gateway_restarted == true`).
    // Step 3.1: Attach / inspect current gateway state and unblock `unknown` admissions.
    if let Some(ref link) = link_opt {
        match link.attach_for_resume(&entry.session_id).await {
            Ok(info) => {
                if info.has_open_approval || info.has_open_clarify {
                    return (
                        RestartSessionState::Skipped,
                        None,
                        Some(SKIP_WAITING_USER.to_string()),
                    );
                }
                if info.has_inflight {
                    // A turn already runs; an extra one would queue behind it. The stopped
                    // tasks stay recorded for the restart notice.
                    let reason = (entry.status == RestartSessionStatus::Idle)
                        .then(|| SKIP_TURN_STARTED.to_string());
                    if reason.is_some() {
                        return (RestartSessionState::Skipped, None, reason);
                    }
                    return (RestartSessionState::Reattached, None, None);
                }
            }
            Err(err) => {
                return (
                    RestartSessionState::Skipped,
                    None,
                    Some(format!("{FAILED_REASON_PREFIX}{err}")),
                );
            }
        }
    } else if let Some(ref run_id) = entry.run_id {
        if let Ok(run) = ctx.gateway.get_run(cfg, &entry.agent_id, run_id).await {
            let status_word = run
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let classified = classify_run_status(&run);
            if classified.requires_user_consent() {
                return (
                    RestartSessionState::Skipped,
                    None,
                    Some(SKIP_WAITING_USER.to_string()),
                );
            }
            if matches!(status_word.as_str(), "running" | "queued") {
                return (RestartSessionState::Reattached, None, None);
            }
            if status_word == "completed" {
                return (
                    RestartSessionState::Skipped,
                    None,
                    Some(SKIP_ALREADY_COMPLETED.to_string()),
                );
            }
        }
    }

    // Step 3.2: Check latest stored messages / timestamps; if already completed cleanly, skip.
    let messages_opt = if uses_link {
        match native_gateway::get_session_messages_native_with(
            &ctx.links,
            &ctx.gateway,
            cfg,
            &entry.agent_id,
            &entry.session_id,
            Some(20),
            None,
            None,
        )
        .await
        {
            Ok(Some(val)) => Some(val),
            _ => {
                if let Some((host_link, profile)) =
                    ctx.links.host_link_for_agent(cfg, &entry.agent_id)
                {
                    host_link
                        .rpc_call(
                            profile.as_deref(),
                            "session.transcript",
                            json!({
                                "session_id": entry.session_id,
                                "order": "latest",
                                "limit": 20,
                            }),
                            Duration::from_secs(10),
                        )
                        .await
                        .ok()
                } else {
                    None
                }
            }
        }
    } else {
        ctx.gateway
            .get_session_messages(cfg, &entry.agent_id, &entry.session_id, Some(20), None, None)
            .await
            .ok()
    };

    // A session captured only for its background tasks had finished its turn before the
    // restart; for it this check does not apply.
    let has_stopped_tasks =
        !entry.background_tasks.is_empty() || entry.background_tasks_omitted > 0;
    let mut tasks_only = entry.status == RestartSessionStatus::Idle;
    if !tasks_only {
        if let Some(ref messages) = messages_opt {
            if did_turn_complete_after_capture(messages, journal.captured_at_secs) {
                if !has_stopped_tasks {
                    return (
                        RestartSessionState::Skipped,
                        None,
                        Some(SKIP_ALREADY_COMPLETED.to_string()),
                    );
                }
                // The turn finished before the gateway stopped, but its tasks did not survive.
                tasks_only = true;
            }
        }
    }
    let Some(prompt) = continuation_prompt(entry, journal.captured_at_secs, tasks_only) else {
        return (
            RestartSessionState::Skipped,
            None,
            Some(SKIP_ALREADY_COMPLETED.to_string()),
        );
    };

    // Step 3.3: Respect `autoResumeAfterRestart` preference before submitting a continuation turn.
    if !cfg.ui.auto_resume_after_restart {
        return (
            RestartSessionState::Skipped,
            None,
            Some(SKIP_AUTO_RESUME_DISABLED.to_string()),
        );
    }

    // Step 3.4: Submit a single continuation turn preserving saved model & reasoning effort.
    let _model_guard = if cfg.host_for_agent(&entry.agent_id).is_some_and(|(_, host)| crate::deploy::is_local_base_url(&host.base_url)) {
        Some(ctx.local_model_lock.read().await)
    } else { None };
    let idempotency_key = resume_idempotency_key(&journal.restart_id, &entry.session_id);
    if let Some(ref link) = link_opt {
        let pick = ctx
            .gateway
            .session_model_choice(&entry.agent_id, &entry.session_id)
            .map(|choice| ModelPick {
                effort: choice.reasoning_effort(),
                model: choice.model,
                provider: choice.provider,
            });
        match link
            .send_turn(
                &entry.session_id,
                &prompt,
                Vec::new(),
                pick.as_ref(),
                &idempotency_key,
            )
            .await
        {
            Ok((run_id, _status)) => {
                ctx.emitter.emit(
                    "iris://session-turn",
                    &SessionTurn {
                        agent_id: entry.agent_id.clone(),
                        session_id: entry.session_id.clone(),
                        run_id: run_id.clone(),
                        origin: "external".to_string(),
                        display_kind: None,
                        display_text: None,
                        text: Some(prompt.clone()),
                        in_progress: false,
                    },
                );
                (RestartSessionState::Resumed, Some(run_id), None)
            }
            Err(err) => (
                RestartSessionState::Skipped,
                None,
                Some(format!("{FAILED_REASON_PREFIX}{err}")),
            ),
        }
    } else {
        let body = json!({
            "session_id": entry.session_id,
            "input": prompt,
        });
        match ctx
            .gateway
            .start_run(cfg, &entry.agent_id, &body, Some(&idempotency_key))
            .await
        {
            Ok(answer) => {
                let run_id = answer
                    .get("run_id")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if let Some(ref rid) = run_id {
                    ctx.emitter.emit(
                        "iris://session-turn",
                        &SessionTurn {
                            agent_id: entry.agent_id.clone(),
                            session_id: entry.session_id.clone(),
                            run_id: rid.clone(),
                            origin: "external".to_string(),
                            display_kind: None,
                            display_text: None,
                            text: Some(prompt.clone()),
                            in_progress: false,
                        },
                    );
                }
                (RestartSessionState::Resumed, run_id, None)
            }
            Err(err) => (
                RestartSessionState::Skipped,
                None,
                Some(format!("{FAILED_REASON_PREFIX}{err}")),
            ),
        }
    }
}

/// The one continuation message a captured session is sent after a gateway restart: the
/// interrupted-turn prompt followed by the stopped background tasks, or only the stopped tasks
/// (`tasks_only`) for a session whose turn had finished. `None` when there is nothing to say.
pub fn continuation_prompt(
    entry: &RestartSessionEntry,
    captured_at_secs: u64,
    tasks_only: bool,
) -> Option<String> {
    if tasks_only {
        return stopped_tasks::idle_background_prompt(
            &entry.background_tasks,
            entry.background_tasks_omitted,
            captured_at_secs,
        );
    }
    Some(
        match stopped_tasks::background_tasks_section(
            &entry.background_tasks,
            entry.background_tasks_omitted,
            captured_at_secs,
        ) {
            Some(section) => format!("{RESTART_CONTINUATION_PROMPT}\n\n{section}"),
            None => RESTART_CONTINUATION_PROMPT.to_string(),
        },
    )
}

/// Spawns a lightweight background listener that triggers `run_restart_resume_with_context`
/// whenever `iris://host-link-ready` fires on startup while a pending journal exists, plus a
/// one-shot non-blocking check for any pending legacy-HTTP hosts that do not emit
/// `iris://host-link-ready`. Runs also with `auto_resume_after_restart` off: entries then settle
/// as skipped without sending anything, and the restart notice is still emitted.
pub fn spawn_startup_resume_listener(
    ctx: RestartResumeContext,
    mut host_link_ready: broadcast::Receiver<()>,
) {
    // Settle any stale `Resuming` entries or orphaned `awaiting_restart` flags left by a prior
    // Iris exit before background listeners or frontend bootstrap inspect the journal.
    if let Some(recovered) = ctx.manager.recover_stale_on_startup() {
        ctx.emitter
            .emit(EVENT_RESTART_RESUME_UPDATED, &recovered.to_updated_event());
    }

    let ctx_for_events = ctx.clone();
    tokio::spawn(async move {
        loop {
            match host_link_ready.recv().await {
                Ok(()) => {
                    // Runs whatever `autoResumeAfterRestart` says: with it off, reconciliation
                    // sends nothing but still settles the entries and emits the restart notice.
                    let should_run = ctx_for_events
                        .manager
                        .load_live_journal()
                        .is_some_and(|j| j.has_runnable_pending());
                    if should_run {
                        let bg = ctx_for_events.clone();
                        tokio::spawn(async move {
                            let _ = run_restart_resume_with_context(&bg).await;
                        });
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    // Also reconcile legacy HTTP API hosts or active-session-only journals without stalling startup.
    tokio::spawn(async move {
        let Some(journal) = ctx.manager.load_live_journal() else {
            return;
        };
        let Ok(cfg) = ctx.snapshot_config() else {
            return;
        };
        if !journal.has_runnable_pending() {
            if journal.is_settled() {
                let _ = ctx.manager.prune_if_settled();
            }
            return;
        }
        let has_legacy_or_ready_native = journal.sessions.iter().any(|e| {
            e.state == RestartSessionState::Pending
                && !journal.is_entry_blocked_by_awaiting_restart(e)
                && (cfg.host_uses_legacy_http_api(&e.host_id)
                    || ctx
                        .links
                        .host_link(&cfg, &e.host_id)
                        .is_some_and(|h| h.is_connected()))
        });
        if has_legacy_or_ready_native {
            let _ = run_restart_resume_with_context(&ctx).await;
        }
    });
}

// ---------------------------------------------------------------------------------------
// IPC commands (registered in both `lib.rs` and `web_server.rs`)
// ---------------------------------------------------------------------------------------

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn set_active_session_hint(
    state: State<'_, AppState>,
    agent_id: Option<String>,
    session_id: Option<String>,
) -> Result<(), String> {
    state.restart_resume.set_active_hint(agent_id, session_id);
    Ok(())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn get_restart_resume_state(
    state: State<'_, AppState>,
) -> Result<Option<RestartResumeState>, String> {
    Ok(state.restart_resume.get_state())
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn run_restart_resume(
    state: State<'_, AppState>,
) -> Result<Option<RestartResumeState>, String> {
    let ctx = RestartResumeContext::from_app_state(&state);
    run_restart_resume_with_context(&ctx).await
}

// ---------------------------------------------------------------------------------------
// Unit & integration tests
// ---------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::WebEvent;
    use crate::config::{AgentConfig, HostConfig, SessionConnection};
    use crate::secrets::MemorySecretStore;
    use crate::session_link::{AttachGrant, AttachTarget, PROTOCOL};
    use futures_util::{SinkExt, StreamExt};
    use std::collections::HashMap;
    use std::sync::atomic::AtomicUsize;
    use tempfile::tempdir;
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
    use tokio_tungstenite::tungstenite::Message;

    fn sample_entry(session_id: &str, status: RestartSessionStatus) -> RestartSessionEntry {
        RestartSessionEntry {
            agent_id: "agent-alpha".to_string(),
            host_id: "host-local".to_string(),
            session_id: session_id.to_string(),
            run_id: Some(format!("adm_old_{session_id}")),
            status,
            state: RestartSessionState::Pending,
            skip_reason: None,
            background_tasks: Vec::new(),
            background_tasks_omitted: 0,
        }
    }

    #[test]
    fn journal_persists_atomically_and_prunes_after_ttl() {
        let dir = tempdir().expect("tempdir");
        let cfg_path = dir.path().join("config.json");
        let mgr = RestartResumeManager::beside_config(&cfg_path);
        mgr.set_active_hint(Some("agent-alpha".into()), Some("sess-1".into()));

        let journal = mgr
            .write_captured_journal_at(
                true,
                Some("host-local".into()),
                vec![sample_entry("sess-1", RestartSessionStatus::Running)],
                1000,
            )
            .expect("write journal");

        assert!(mgr.path().is_file());
        // No leftover temp files beside the journal.
        let leftover_tmps: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmps.is_empty());

        let loaded = mgr.load_live_journal_at(1000 + DEFAULT_TTL_SECS - 1).expect("live");
        assert_eq!(loaded.restart_id, journal.restart_id);
        assert_eq!(loaded.active_session.as_ref().unwrap().session_id, "sess-1");
        assert_eq!(loaded.sessions.len(), 1);

        // Once TTL has elapsed, load prunes the stale file from disk.
        assert!(mgr.load_live_journal_at(1000 + DEFAULT_TTL_SECS).is_none());
        assert!(!mgr.path().exists(), "expired journal file must be pruned");
    }

    #[test]
    fn single_claim_idempotency_allows_at_most_one_claim_and_prunes_when_settled() {
        let dir = tempdir().expect("tempdir");
        let mgr = RestartResumeManager::beside_config(&dir.path().join("config.json"));
        let journal = mgr
            .write_captured_journal_at(
                true,
                Some("host-local".into()),
                vec![sample_entry("sess-1", RestartSessionStatus::Running)],
                2000,
            )
            .expect("write");

        let first = mgr.claim_pending_entry_at(&journal.restart_id, "agent-alpha", "sess-1", 2005);
        assert!(first.is_some());
        assert_eq!(first.unwrap().state, RestartSessionState::Resuming);

        // Second claim attempt for the same session MUST be rejected.
        let second = mgr.claim_pending_entry_at(&journal.restart_id, "agent-alpha", "sess-1", 2006);
        assert!(second.is_none());

        // Settling the last entry prunes the file on disk while keeping recent state in memory.
        let settled = mgr
            .settle_entry_at(
                &journal.restart_id,
                "agent-alpha",
                "sess-1",
                RestartSessionState::Resumed,
                Some("adm_new_1".into()),
                None,
                2010,
            )
            .expect("settled");
        assert!(settled.settled);
        assert_eq!(settled.counts.resumed, 1);
        assert!(!mgr.path().exists(), "settled journal must be pruned from disk");

        // Recent state remains readable for frontend startup until TTL.
        let recent = mgr.get_state_at(2020).expect("recent state kept in memory");
        assert!(recent.settled);
        assert_eq!(recent.counts.resumed, 1);
        assert!(mgr.get_state_at(2000 + DEFAULT_TTL_SECS + 1).is_none());
    }

    #[test]
    fn iris_only_capture_merges_without_downgrading_pending_gateway_restart() {
        let dir = tempdir().expect("tempdir");
        let mgr = RestartResumeManager::beside_config(&dir.path().join("config.json"));
        let first = mgr
            .write_captured_journal_at(
                true,
                Some("host-local".into()),
                vec![sample_entry("sess-1", RestartSessionStatus::Running)],
                3000,
            )
            .expect("write gateway capture");

        mgr.set_active_hint(Some("agent-alpha".into()), Some("sess-2".into()));
        let merged = mgr
            .write_captured_journal_at(
                false,
                None,
                vec![sample_entry("sess-2", RestartSessionStatus::Running)],
                3005,
            )
            .expect("merge iris-only capture");

        assert_eq!(merged.restart_id, first.restart_id);
        assert!(merged.gateway_restarted);
        assert_eq!(merged.restarted_host_id.as_deref(), Some("host-local"));
        assert_eq!(merged.sessions.len(), 2);
        assert_eq!(merged.active_session.as_ref().unwrap().session_id, "sess-2");
    }

    #[test]
    fn detects_completed_turns_accurately_from_messages_and_timestamps() {
        // Completed final assistant reply after capturedAtSecs -> true.
        let completed_epoch = json!({
            "messages": [
                { "role": "user", "content": "Do work", "timestamp": 1000 },
                { "role": "assistant", "content": "Finished everything.", "timestamp": 1015 }
            ]
        });
        assert!(did_turn_complete_after_capture(&completed_epoch, 1010));

        // ISO-8601 timestamp after capture -> true.
        let completed_iso = json!({
            "messages": [
                { "role": "assistant", "content": "Done", "timestamp": "2026-12-16T15:00:30Z" }
            ]
        });
        let capture_iso = parse_iso8601_secs("2026-12-16T15:00:00Z").expect("iso");
        assert!(did_turn_complete_after_capture(&completed_iso, capture_iso));

        // Assistant message BEFORE capture -> false (turn that was interrupted happened after).
        let old_reply = json!({
            "messages": [
                { "role": "assistant", "content": "Previous answer", "timestamp": 900 }
            ]
        });
        assert!(!did_turn_complete_after_capture(&old_reply, 1000));

        // Last message is user or tool -> false (interrupted mid-turn).
        let interrupted_user = json!({
            "messages": [
                { "role": "assistant", "content": "Old", "timestamp": 900 },
                { "role": "user", "content": "New request", "timestamp": 1005 }
            ]
        });
        assert!(!did_turn_complete_after_capture(&interrupted_user, 1000));

        let interrupted_tool = json!({
            "messages": [
                { "role": "tool", "content": "command output", "timestamp": 1005 }
            ]
        });
        assert!(!did_turn_complete_after_capture(&interrupted_tool, 1000));

        // Assistant message with pending tool_calls -> false (mid tool loop).
        let mid_tool_call = json!({
            "messages": [
                {
                    "role": "assistant",
                    "content": "Running check",
                    "tool_calls": [{ "id": "call-1", "name": "terminal" }],
                    "timestamp": 1005
                }
            ]
        });
        assert!(!did_turn_complete_after_capture(&mid_tool_call, 1000));
    }

    fn local_test_config(auto_resume: bool) -> IrisConfig {
        let mut cfg = IrisConfig::default();
        cfg.ui.auto_resume_after_restart = auto_resume;
        cfg.hosts = vec![HostConfig {
            id: "host-local".to_string(),
            name: "Local Test".to_string(),
            base_url: "http://127.0.0.1:8642".to_string(),
            secret_ref: "iris:host:host-local".to_string(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Auto,
        }];
        cfg.agents = vec![AgentConfig {
            id: "agent-alpha".to_string(),
            host_id: "host-local".to_string(),
            profile: None,
            name: "Alpha".to_string(),
            color: "#6366f1".to_string(),
            default_project: None,
        }];
        cfg
    }

    async fn start_scripted_ws_gateway(
        script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync>,
    ) -> (String, Arc<Mutex<Vec<(String, Value)>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = format!("ws://{}/api/ws", listener.local_addr().unwrap());
        let calls: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&calls);

        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let script = Arc::clone(&script);
                let seen = Arc::clone(&seen);
                tokio::spawn(async move {
                    let accept = tokio_tungstenite::accept_hdr_async(
                        stream,
                        |_req: &Request, mut resp: Response| {
                            resp.headers_mut()
                                .insert("Sec-WebSocket-Protocol", PROTOCOL.parse().unwrap());
                            Ok(resp)
                        },
                    );
                    let Ok(mut socket) = accept.await else {
                        return;
                    };
                    while let Some(Ok(Message::Text(text))) = socket.next().await {
                        let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else {
                            continue;
                        };
                        let Some(method) = frame.get("method").and_then(Value::as_str) else {
                            continue;
                        };
                        let params = frame.get("params").cloned().unwrap_or(Value::Null);
                        let id = frame.get("id").cloned().unwrap_or(Value::Null);
                        seen.lock().unwrap().push((method.to_string(), params.clone()));
                        let result = script(method, &params);
                        // A script answers `{"__error": {...}}` to make the gateway refuse.
                        let reply = match result.get("__error") {
                            Some(err) => json!({ "jsonrpc": "2.0", "id": id, "error": err }),
                            None => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                        };
                        let _ = socket.send(Message::text(reply.to_string())).await;
                    }
                });
            }
        });
        (url, calls)
    }

    fn build_test_context(
        dir: &Path,
        cfg: IrisConfig,
        ws_url: String,
    ) -> (RestartResumeContext, broadcast::Receiver<WebEvent>) {
        let (ctx, rx, _) = build_test_context_with_events(dir, cfg, ws_url);
        (ctx, rx)
    }

    /// As `build_test_context`, with a second receiver of the same events.
    fn build_test_context_with_events(
        dir: &Path,
        cfg: IrisConfig,
        ws_url: String,
    ) -> (
        RestartResumeContext,
        broadcast::Receiver<WebEvent>,
        broadcast::Receiver<WebEvent>,
    ) {
        let (tx, rx) = broadcast::channel(128);
        let second = tx.subscribe();
        let emitter = EventEmitter::for_channel(tx);
        let attach = Arc::new(move |_target: AttachTarget| {
            let url = ws_url.clone();
            Box::pin(async move {
                Ok(AttachGrant {
                    url,
                    protocols: vec![PROTOCOL.to_string(), "ticket.test".to_string()],
                })
            })
                as std::pin::Pin<
                    Box<dyn std::future::Future<Output = Result<AttachGrant, String>> + Send>,
                >
        });
        let links = Arc::new(SessionLinks::with_attach(emitter.clone(), attach));
        let gateway = Arc::new(GatewayClient::with_local_stores(
            Arc::new(MemorySecretStore::default()),
            Some(dir.join("session-folders.json")),
            Some(dir.join("session-models.json")),
        ));
        let manager = Arc::new(RestartResumeManager::beside_config(&dir.join("config.json")));
        let ctx = RestartResumeContext {
            config: Arc::new(RwLock::new(cfg)),
            gateway,
            links,
            manager,
            active_streams: Arc::new(Mutex::new(HashMap::new())),
            local_model_lock: Default::default(),
            emitter,
        };
        (ctx, rx, second)
    }

    #[tokio::test]
    async fn gateway_restart_resolves_unknown_sends_single_continuation_with_saved_model_and_refuses_double_send() {
        let submit_count = Arc::new(AtomicUsize::new(0));
        let submit_counter = Arc::clone(&submit_count);
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd", "model", "provider", "reasoning"] },
                }),
                "session.resume" => {
                    let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
                    json!({
                        "session_id": sid,
                        "stored_session_id": sid,
                        "running": false,
                        "last_sequence": 5,
                        "replay_epoch": "epoch-2",
                        "revision": 3,
                        "execution_generation": 4,
                        "pending": [{
                            "admission_id": "lost-adm-1",
                            "status": "unknown",
                            "execution_generation": 4
                        }],
                        "prompts": [],
                        "info": { "model": "old-model", "provider": "provider-a" }
                    })
                }
                "prompt.resolve_unknown" => json!({ "resolved": true }),
                "session.transcript" => json!({
                    "rows": [
                        { "row_id": 1, "role": "user", "text": "Finish the refactor", "timestamp": 1000 }
                    ]
                }),
                "session.mutate" => json!({ "revision": 4, "execution_generation": 4, "status": "ok" }),
                "prompt.submit" => {
                    let n = submit_counter.fetch_add(1, Ordering::SeqCst) + 1;
                    json!({ "admission_id": format!("resumed-{n}"), "status": "queued" })
                }
                _ => json!({}),
            });

        let (ws_url, calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, mut events) = build_test_context(dir.path(), local_test_config(true), ws_url);

        // Remember a saved per-session model & reasoning effort.
        ctx.gateway.remember_session_model(
            "agent-alpha",
            "sess-interrupted",
            &json!({
                "provider": "provider-alpha",
                "model": "alpha-large",
                "model_options": { "reasoning_effort": "high" }
            }),
        );

        let journal = ctx
            .manager
            .write_captured_journal(
                true,
                Some("host-local".into()),
                vec![
                    sample_entry("sess-interrupted", RestartSessionStatus::Running),
                    sample_entry("sess-approval", RestartSessionStatus::NeedsApproval),
                    sample_entry("sess-clarify", RestartSessionStatus::NeedsInput),
                ],
            )
            .expect("write journal");

        // First reconciliation run.
        let first_state = run_restart_resume_with_context(&ctx)
            .await
            .expect("run resume")
            .expect("state");
        assert!(first_state.settled);
        assert_eq!(first_state.counts.resumed, 1);
        assert_eq!(first_state.counts.skipped, 2);
        assert_eq!(first_state.counts.failed, 0);
        assert!(!ctx.manager.path().exists(), "journal pruned once settled");

        // Second reconciliation run MUST NOT double-send.
        let second_state = run_restart_resume_with_context(&ctx)
            .await
            .expect("second run")
            .expect("cached recent state");
        assert!(second_state.settled);
        assert_eq!(submit_count.load(Ordering::SeqCst), 1, "must send exactly once");

        // Verify `prompt.resolve_unknown` was sent for `lost-adm-1`, `session.mutate` preserved
        // model + reasoning effort, and `prompt.submit` carried the deterministic submission_id.
        let recorded = calls.lock().unwrap().clone();
        let resolve_calls: Vec<_> = recorded
            .iter()
            .filter(|(m, p)| {
                m == "prompt.resolve_unknown"
                    && p.get("session_id").and_then(Value::as_str) == Some("sess-interrupted")
            })
            .collect();
        assert_eq!(resolve_calls.len(), 1);
        assert_eq!(resolve_calls[0].1["admission_id"], "lost-adm-1");
        assert_eq!(resolve_calls[0].1["execution_generation"], 4);

        let model_mutates: Vec<_> = recorded
            .iter()
            .filter(|(m, p)| {
                m == "session.mutate"
                    && p.get("operation").and_then(Value::as_str) == Some("model")
                    && p.get("session_id").and_then(Value::as_str) == Some("sess-interrupted")
            })
            .collect();
        assert_eq!(model_mutates.len(), 1);
        assert_eq!(model_mutates[0].1["payload"]["model"], "alpha-large");
        assert_eq!(model_mutates[0].1["payload"]["provider"], "provider-alpha");
        assert_eq!(model_mutates[0].1["payload"]["reasoning"], "high");

        let submits: Vec<_> = recorded
            .iter()
            .filter(|(m, _)| m == "prompt.submit")
            .collect();
        assert_eq!(submits.len(), 1);
        assert_eq!(submits[0].1["session_id"], "sess-interrupted");
        assert_eq!(
            submits[0].1["submission_id"],
            resume_idempotency_key(&journal.restart_id, "sess-interrupted")
        );

        // Verify `iris://restart-resume-updated` was emitted with final counts.
        let mut saw_settled_event = false;
        while let Ok(ev) = events.try_recv() {
            let payload = ev.payload_value();
            if ev.event.as_ref() == EVENT_RESTART_RESUME_UPDATED && payload["settled"] == true {
                assert_eq!(payload["resumed"], 1);
                assert_eq!(payload["skipped"], 2);
                assert_eq!(payload["failed"], 0);
                saw_settled_event = true;
            }
        }
        assert!(saw_settled_event, "must emit settled iris://restart-resume-updated");
    }

    #[tokio::test]
    async fn gateway_restart_skips_already_completed_and_reattaches_inflight_without_sending() {
        let now = now_secs();
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.resume" => {
                    let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
                    if sid == "sess-inflight" {
                        json!({
                            "session_id": sid,
                            "running": true,
                            "last_sequence": 10,
                            "replay_epoch": "epoch-2",
                            "revision": 2,
                            "execution_generation": 2,
                            "pending": [{ "admission_id": "live-1", "status": "started", "execution_generation": 2 }],
                            "inflight": { "user": "working", "assistant": "still going" },
                            "prompts": []
                        })
                    } else {
                        json!({
                            "session_id": sid,
                            "running": false,
                            "last_sequence": 10,
                            "replay_epoch": "epoch-2",
                            "revision": 2,
                            "execution_generation": 2,
                            "pending": [],
                            "prompts": []
                        })
                    }
                }
                "session.transcript" => json!({
                    "rows": [
                        { "row_id": 1, "role": "user", "text": "Finish up", "timestamp": now.saturating_sub(10) },
                        { "row_id": 2, "role": "assistant", "text": "All done!", "timestamp": now + 5 }
                    ]
                }),
                _ => json!({}),
            });

        let (ws_url, calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, _rx) = build_test_context(dir.path(), local_test_config(true), ws_url);

        ctx.manager
            .write_captured_journal_at(
                true,
                Some("host-local".into()),
                vec![
                    sample_entry("sess-inflight", RestartSessionStatus::Running),
                    sample_entry("sess-completed", RestartSessionStatus::Running),
                ],
                now,
            )
            .expect("write");

        let state = run_restart_resume_with_context(&ctx)
            .await
            .expect("run")
            .expect("state");
        assert!(state.settled);
        assert_eq!(state.counts.resumed, 0);
        assert_eq!(state.counts.reattached, 1);
        assert_eq!(state.counts.skipped, 1);

        let completed = state
            .sessions
            .iter()
            .find(|s| s.session_id == "sess-completed")
            .unwrap();
        assert_eq!(completed.skip_reason.as_deref(), Some(SKIP_ALREADY_COMPLETED));

        let submits: Vec<_> = calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(m, _)| m == "prompt.submit")
            .cloned()
            .collect();
        assert!(submits.is_empty(), "must never submit when inflight or already completed");
    }

    #[tokio::test]
    async fn respects_disabled_auto_resume_setting_without_sending() {
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.resume" => {
                    let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
                    json!({
                        "session_id": sid,
                        "running": false,
                        "last_sequence": 1,
                        "replay_epoch": "epoch-2",
                        "revision": 1,
                        "execution_generation": 2,
                        "pending": [{ "admission_id": "lost-1", "status": "unknown", "execution_generation": 2 }],
                        "prompts": []
                    })
                }
                "session.transcript" => json!({ "rows": [] }),
                _ => json!({}),
            });

        let (ws_url, calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, _rx) = build_test_context(dir.path(), local_test_config(false), ws_url);

        ctx.manager
            .write_captured_journal(
                true,
                Some("host-local".into()),
                vec![sample_entry("sess-1", RestartSessionStatus::Running)],
            )
            .expect("write");

        let state = run_restart_resume_with_context(&ctx)
            .await
            .expect("run")
            .expect("state");
        assert!(state.settled);
        assert_eq!(state.counts.resumed, 0);
        assert_eq!(state.counts.skipped, 1);
        assert_eq!(
            state.sessions[0].skip_reason.as_deref(),
            Some(SKIP_AUTO_RESUME_DISABLED)
        );

        let recorded = calls.lock().unwrap();
        assert!(
            recorded.iter().any(|(m, _)| m == "prompt.resolve_unknown"),
            "still unblocks unknown admission even when auto-resume is disabled"
        );
        assert!(
            !recorded.iter().any(|(m, _)| m == "prompt.submit"),
            "must not submit continuation when autoResumeAfterRestart is false"
        );
    }

    #[tokio::test]
    async fn iris_only_restart_reattaches_without_submitting_continuation() {
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.resume" => {
                    let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
                    json!({
                        "session_id": sid,
                        "running": true,
                        "last_sequence": 3,
                        "replay_epoch": "epoch-1",
                        "revision": 1,
                        "execution_generation": 1,
                        "pending": [{ "admission_id": "still-running", "status": "started", "execution_generation": 1 }],
                        "inflight": { "user": "Run build", "assistant": "Building..." },
                        "prompts": []
                    })
                }
                "session.events.since" => json!({ "events": [] }),
                _ => json!({}),
            });

        let (ws_url, calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, _rx) = build_test_context(dir.path(), local_test_config(true), ws_url);
        ctx.manager
            .set_active_hint(Some("agent-alpha".into()), Some("sess-live".into()));
        ctx.manager
            .write_captured_journal(
                false,
                None,
                vec![sample_entry("sess-live", RestartSessionStatus::Running)],
            )
            .expect("write");

        let state = run_restart_resume_with_context(&ctx)
            .await
            .expect("run")
            .expect("state");
        assert!(state.settled);
        assert_eq!(state.counts.reattached, 1);
        assert_eq!(state.counts.resumed, 0);
        assert_eq!(state.active_session.as_ref().unwrap().session_id, "sess-live");

        let recorded = calls.lock().unwrap();
        assert!(recorded.iter().any(|(m, _)| m == "session.resume"));
        assert!(!recorded.iter().any(|(m, _)| m == "prompt.submit"));
    }

    #[tokio::test]
    async fn capture_before_restart_flags_running_approval_and_clarify_sessions() {
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.resume" => {
                    let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
                    match sid {
                        "sess-approval" => json!({
                            "session_id": sid,
                            "running": true,
                            "last_sequence": 1,
                            "replay_epoch": "e1",
                            "revision": 1,
                            "execution_generation": 1,
                            "pending": [{ "admission_id": "a-appr", "status": "started", "execution_generation": 1 }],
                            "prompts": [{ "kind": "approval", "prompt_id": "p-appr", "execution_generation": 1, "command": "rm -rf /tmp/x" }]
                        }),
                        "sess-clarify" => json!({
                            "session_id": sid,
                            "running": true,
                            "last_sequence": 1,
                            "replay_epoch": "e1",
                            "revision": 1,
                            "execution_generation": 1,
                            "pending": [{ "admission_id": "a-clar", "status": "started", "execution_generation": 1 }],
                            "prompts": [{ "kind": "clarify", "prompt_id": "p-clar", "execution_generation": 1, "question": "Proceed?" }]
                        }),
                        _ => json!({
                            "session_id": sid,
                            "running": true,
                            "last_sequence": 1,
                            "replay_epoch": "e1",
                            "revision": 1,
                            "execution_generation": 1,
                            "pending": [{ "admission_id": "a-run", "status": "started", "execution_generation": 1 }],
                            "prompts": []
                        }),
                    }
                }
                "session.list" => json!({
                    "sessions": [
                        { "session_id": "sess-run", "running": true },
                        { "session_id": "sess-approval", "running": true },
                        { "session_id": "sess-clarify", "running": true }
                    ]
                }),
                _ => json!({}),
            });

        let (ws_url, _calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, _rx) = build_test_context(dir.path(), local_test_config(true), ws_url);
        let cfg = ctx.snapshot_config().unwrap();
        let link = ctx.links.link(&cfg, "agent-alpha").expect("link");
        link.watch(Some("sess-run")).await.expect("watch run");
        link.watch(Some("sess-approval"))
            .await
            .expect("watch approval");
        link.watch(Some("sess-clarify"))
            .await
            .expect("watch clarify");

        ctx.manager
            .set_active_hint(Some("agent-alpha".into()), Some("sess-run".into()));

        let journal = capture_before_restart(&ctx, true, Some("host-local".into()))
            .await
            .expect("capture");
        assert!(journal.gateway_restarted);
        assert_eq!(journal.active_session.as_ref().unwrap().session_id, "sess-run");
        assert_eq!(journal.sessions.len(), 3);

        let status_of = |sid: &str| {
            journal
                .sessions
                .iter()
                .find(|s| s.session_id == sid)
                .map(|s| s.status)
        };
        assert_eq!(status_of("sess-run"), Some(RestartSessionStatus::Running));
        assert_eq!(
            status_of("sess-approval"),
            Some(RestartSessionStatus::NeedsApproval)
        );
        assert_eq!(
            status_of("sess-clarify"),
            Some(RestartSessionStatus::NeedsInput)
        );
    }

    #[tokio::test]
    async fn startup_listener_triggers_resume_when_host_link_ready_fires() {
        let submit_count = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&submit_count);
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.resume" => {
                    let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
                    json!({
                        "session_id": sid,
                        "running": false,
                        "last_sequence": 1,
                        "replay_epoch": "e2",
                        "revision": 1,
                        "execution_generation": 2,
                        "pending": [{ "admission_id": "lost-startup", "status": "unknown", "execution_generation": 2 }],
                        "prompts": []
                    })
                }
                "session.transcript" => json!({ "rows": [] }),
                "prompt.submit" => {
                    counter.fetch_add(1, Ordering::SeqCst);
                    json!({ "admission_id": "resumed-startup", "status": "queued" })
                }
                _ => json!({}),
            });

        let (ws_url, _calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, _rx) = build_test_context(dir.path(), local_test_config(true), ws_url);

        ctx.manager
            .write_captured_journal(
                true,
                Some("host-local".into()),
                vec![sample_entry("sess-startup", RestartSessionStatus::Running)],
            )
            .expect("write");

        spawn_startup_resume_listener(ctx.clone(), ctx.emitter.subscribe_host_link_ready());
        let cfg = ctx.snapshot_config().unwrap();
        let host = ctx.links.host_link(&cfg, "host-local").expect("host");
        host.ensure_connected().await.expect("connect fires iris://host-link-ready");

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if ctx.manager.get_state().is_some_and(|s| s.settled) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        let final_state = ctx.manager.get_state().expect("settled state");
        assert!(final_state.settled);
        assert_eq!(final_state.counts.resumed, 1);
        assert_eq!(submit_count.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn startup_listener_settles_and_reports_stopped_tasks_with_auto_resume_off() {
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.resume" => idle_resume_answer(
                    params.get("session_id").and_then(Value::as_str).unwrap_or(""),
                ),
                "session.transcript" => json!({ "rows": [] }),
                _ => json!({}),
            });
        let (ws_url, calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, _rx, mut events) =
            build_test_context_with_events(dir.path(), local_test_config(false), ws_url);
        ctx.manager
            .write_captured_journal(
                true,
                Some("host-local".into()),
                vec![entry_with_tasks(
                    "sess-idle",
                    RestartSessionStatus::Idle,
                    vec![task_record("proc_b", "python -m http.server 8000")],
                )],
            )
            .expect("write");

        spawn_startup_resume_listener(ctx.clone(), ctx.emitter.subscribe_host_link_ready());
        let cfg = ctx.snapshot_config().unwrap();
        let host = ctx.links.host_link(&cfg, "host-local").expect("host");
        host.ensure_connected().await.expect("connect fires iris://host-link-ready");

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if ctx.manager.get_state().is_some_and(|s| s.settled) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let state = ctx.manager.get_state().expect("state");
        assert!(state.settled, "the journal is reconciled even with auto-resume off");
        assert!(!ctx.manager.path().exists(), "and pruned, so a later toggle cannot resume it");
        assert_eq!(state.sessions[0].skip_reason.as_deref(), Some(SKIP_AUTO_RESUME_DISABLED));
        assert!(!calls.lock().unwrap().iter().any(|(m, _)| m == "prompt.submit"));

        let mut notice_tasks = 0;
        while let Ok(ev) = events.try_recv() {
            let payload = ev.payload_value();
            if ev.event.as_ref() == EVENT_RESTART_RESUME_UPDATED && payload["settled"] == true {
                notice_tasks = payload["sessions"][0]["backgroundTasks"]
                    .as_array()
                    .map_or(0, Vec::len);
            }
        }
        assert_eq!(notice_tasks, 1, "the restart notice is emitted with the stopped task");
    }

    #[tokio::test]
    async fn unarmed_gateway_restart_journal_is_not_reconciled_until_armed() {
        let gateway_has_restarted = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let restarted_flag = Arc::clone(&gateway_has_restarted);
        let submit_count = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&submit_count);

        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.list" => json!({
                    "sessions": [{ "session_id": "sess-race", "running": true }]
                }),
                "session.resume" => {
                    let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
                    if !restarted_flag.load(Ordering::SeqCst) {
                        // Old gateway is still alive and the turn is still inflight!
                        json!({
                            "session_id": sid,
                            "running": true,
                            "last_sequence": 2,
                            "replay_epoch": "epoch-1",
                            "revision": 1,
                            "execution_generation": 1,
                            "pending": [{ "admission_id": "adm-old", "status": "started", "execution_generation": 1 }],
                            "inflight": { "user": "Keep going", "assistant": "Working..." },
                            "prompts": []
                        })
                    } else {
                        // New restarted gateway reports lost turn as `unknown`.
                        json!({
                            "session_id": sid,
                            "running": false,
                            "last_sequence": 2,
                            "replay_epoch": "epoch-2",
                            "revision": 1,
                            "execution_generation": 2,
                            "pending": [{ "admission_id": "adm-old", "status": "unknown", "execution_generation": 2 }],
                            "prompts": []
                        })
                    }
                }
                "session.transcript" => json!({ "rows": [] }),
                "prompt.submit" => {
                    counter.fetch_add(1, Ordering::SeqCst);
                    json!({ "admission_id": "adm-continued", "status": "queued" })
                }
                _ => json!({}),
            });

        let (ws_url, calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, _rx) = build_test_context(dir.path(), local_test_config(true), ws_url);
        let cfg = ctx.snapshot_config().unwrap();

        // Start listener BEFORE pre-restart capture (matching a live Iris app).
        spawn_startup_resume_listener(ctx.clone(), ctx.emitter.subscribe_host_link_ready());

        // Watch the running session and capture a gateway-restart journal (starts unarmed).
        let link = ctx.links.link(&cfg, "agent-alpha").expect("link");
        link.watch(Some("sess-race")).await.expect("watch");
        let journal = capture_before_restart(&ctx, true, Some("host-local".into()))
            .await
            .expect("capture");
        assert!(journal.awaiting_restart);
        assert!(!journal.has_runnable_pending());

        // Emit an unrelated `iris://host-link-ready` AND call `run_restart_resume_with_context`
        // directly while the old gateway is still running.
        ctx.emitter
            .emit("iris://host-link-ready", &json!({ "hostId": "host-other" }));
        tokio::time::sleep(Duration::from_millis(80)).await;
        let premature = run_restart_resume_with_context(&ctx)
            .await
            .expect("run while unarmed")
            .expect("state");
        assert!(!premature.settled, "must not settle before gateway actually restarts");
        assert_eq!(premature.counts.pending, 1);
        assert_eq!(premature.counts.reattached, 0);
        assert_eq!(premature.counts.resumed, 0);
        assert!(
            ctx.manager.load_live_journal().is_some(),
            "unarmed journal must stay on disk until the gateway restarts"
        );
        assert_eq!(submit_count.load(Ordering::SeqCst), 0);

        // Now simulate the gateway finishing its restart and `deploy.rs` arming the journal.
        gateway_has_restarted.store(true, Ordering::SeqCst);
        assert!(ctx.manager.arm_gateway_restart(Some(&journal.restart_id)));

        let settled = run_restart_resume_with_context(&ctx)
            .await
            .expect("run after armed")
            .expect("state");
        assert!(settled.settled);
        assert_eq!(settled.counts.resumed, 1);
        assert_eq!(submit_count.load(Ordering::SeqCst), 1);
        assert!(
            calls
                .lock()
                .unwrap()
                .iter()
                .any(|(m, _)| m == "prompt.resolve_unknown"),
            "armed post-restart reconcile must unblock unknown admission"
        );
        assert!(ctx.manager.load_live_journal().is_none());

        // Also verify cancel_unarmed_journal removes a failed restart's unarmed journal.
        let failed_journal = ctx
            .manager
            .write_captured_journal_with_arm_at(
                true,
                Some("host-local".into()),
                vec![sample_entry("sess-cancel", RestartSessionStatus::Running)],
                true,
                1_700_000_500,
            )
            .expect("write unarmed");
        assert!(ctx
            .manager
            .cancel_unarmed_journal_at(Some(&failed_journal.restart_id), 1_700_000_505));
        assert!(ctx.manager.load_live_journal_at(1_700_000_505).is_none());
    }

    #[test]
    fn stale_resuming_entries_settle_on_startup_and_do_not_absorb_iris_only_captures() {
        let dir = tempdir().expect("tempdir");
        let cfg_path = dir.path().join("config.json");
        let mgr = RestartResumeManager::beside_config(&cfg_path);
        mgr.set_active_hint(Some("agent-alpha".into()), Some("sess-mid-send".into()));

        // 1. Capture a gateway-restart journal and claim its only entry (`Resuming`),
        //    then simulate Iris exiting before `settle_entry`.
        let gw_journal = mgr
            .write_captured_journal_at(
                true,
                Some("host-local".into()),
                vec![sample_entry("sess-mid-send", RestartSessionStatus::Running)],
                1_700_000_000,
            )
            .expect("write gw journal");
        assert!(mgr
            .claim_pending_entry_at(
                &gw_journal.restart_id,
                "agent-alpha",
                "sess-mid-send",
                1_700_000_005,
            )
            .is_some());

        // An Iris-only capture arriving while only `Resuming` remains (zero `Pending`) MUST NOT
        // merge into the old gateway-restart journal or inherit its timestamp/semantics.
        let iris_journal = mgr
            .write_captured_journal_at(
                false,
                None,
                vec![sample_entry("sess-fresh", RestartSessionStatus::Running)],
                1_700_000_100,
            )
            .expect("write iris-only journal");
        assert_ne!(iris_journal.restart_id, gw_journal.restart_id);
        assert!(!iris_journal.gateway_restarted);
        assert_eq!(iris_journal.captured_at_secs, 1_700_000_100);
        assert_eq!(iris_journal.sessions.len(), 1);
        assert_eq!(iris_journal.sessions[0].session_id, "sess-fresh");

        // 2. Startup recovery when only a stale `Resuming` entry exists settles & prunes the file
        //    while keeping `recent_state` (including `activeSession`) for the UI.
        let mgr2 = RestartResumeManager::beside_config(&cfg_path);
        mgr2.set_active_hint(Some("agent-alpha".into()), Some("sess-crashed".into()));
        let crashed = mgr2
            .write_captured_journal_at(
                true,
                Some("host-local".into()),
                vec![sample_entry("sess-crashed", RestartSessionStatus::Running)],
                1_700_000_200,
            )
            .expect("write crashed");
        assert!(mgr2
            .claim_pending_entry_at(
                &crashed.restart_id,
                "agent-alpha",
                "sess-crashed",
                1_700_000_201,
            )
            .is_some());

        let recovered = mgr2
            .recover_stale_on_startup_at(1_700_000_220)
            .expect("startup recovery state");
        assert!(recovered.settled);
        assert_eq!(recovered.counts.resuming, 0);
        assert_eq!(recovered.counts.failed, 1);
        assert_eq!(
            recovered.sessions[0].skip_reason.as_deref(),
            Some(SKIP_INTERRUPTED_RESUME)
        );
        assert_eq!(
            recovered.active_session.as_ref().unwrap().session_id,
            "sess-crashed"
        );
        assert!(
            mgr2.load_live_journal_at(1_700_000_220).is_none(),
            "settled journal must be pruned from disk"
        );
        assert_eq!(
            mgr2.get_state_at(1_700_000_220)
                .expect("cached recent state")
                .counts
                .failed,
            1
        );

        // 3a. Startup recovery with mixed `Resuming` + `Pending` settles the stale `Resuming`
        //     entry and preserves the `Pending` entry on disk.
        let mixed = mgr2
            .write_captured_journal_at(
                true,
                Some("host-local".into()),
                vec![
                    sample_entry("sess-stale", RestartSessionStatus::Running),
                    sample_entry("sess-still-pending", RestartSessionStatus::Running),
                ],
                1_700_000_300,
            )
            .expect("write mixed");
        assert!(mgr2
            .claim_pending_entry_at(
                &mixed.restart_id,
                "agent-alpha",
                "sess-stale",
                1_700_000_301,
            )
            .is_some());

        let partial = mgr2
            .recover_stale_on_startup_at(1_700_000_320)
            .expect("partial recovery");
        assert!(!partial.settled);
        assert_eq!(partial.counts.resuming, 0);
        assert_eq!(partial.counts.failed, 1);
        assert_eq!(partial.counts.pending, 1);
        let remaining = mgr2
            .load_live_journal_at(1_700_000_320)
            .expect("pending journal remains on disk");
        assert!(!remaining.awaiting_restart);
        assert!(remaining.has_runnable_pending());

        // 3b. An orphaned `awaiting_restart: true` journal from a prior process cannot be claimed
        //     while unarmed, and fresh startup clears `awaiting_restart` so it becomes runnable.
        let orphaned_unarmed = mgr2
            .write_captured_journal_with_arm_at(
                true,
                Some("host-local".into()),
                vec![sample_entry("sess-orphaned", RestartSessionStatus::Running)],
                true,
                1_700_000_400,
            )
            .expect("write orphaned unarmed");
        assert!(
            mgr2.claim_pending_entry_at(
                &orphaned_unarmed.restart_id,
                "agent-alpha",
                "sess-orphaned",
                1_700_000_401,
            )
            .is_none(),
            "claim_pending_entry must refuse unarmed gateway-restart entries"
        );
        let armed_on_startup = mgr2
            .recover_stale_on_startup_at(1_700_000_420)
            .expect("startup clears orphaned awaiting_restart");
        assert!(!armed_on_startup.settled);
        assert_eq!(armed_on_startup.counts.pending, 1);
        let after_startup = mgr2
            .load_live_journal_at(1_700_000_420)
            .expect("still pending on disk");
        assert!(!after_startup.awaiting_restart);
        assert!(after_startup.has_runnable_pending());
    }

    #[test]
    fn failed_gateway_restart_preserves_merged_iris_only_capture() {
        let dir = tempdir().expect("tempdir");
        let cfg_path = dir.path().join("config.json");
        let mgr = RestartResumeManager::beside_config(&cfg_path);

        // 1. Combined update: restart_local_gateway writes an unarmed gateway-restart journal.
        mgr.set_active_hint(Some("agent-alpha".into()), Some("sess-local".into()));
        let gw_journal = mgr
            .write_captured_journal_with_arm_at(
                true,
                Some("host-local".into()),
                vec![sample_entry("sess-local", RestartSessionStatus::Running)],
                true,
                1_700_000_000,
            )
            .expect("write unarmed gateway journal");
        assert!(gw_journal.awaiting_restart);
        assert!(!gw_journal.iris_restart_merged);

        // 2. start_background_rebuild then merges an Iris-only capture (including remote host
        //    session and activeSession hint) into the pending gateway journal.
        let mut remote_entry = sample_entry("sess-remote", RestartSessionStatus::Running);
        remote_entry.agent_id = "agent-remote".to_string();
        remote_entry.host_id = "host-remote".to_string();
        mgr.set_active_hint(Some("agent-remote".into()), Some("sess-remote".into()));
        let merged = mgr
            .write_captured_journal_at(false, None, vec![remote_entry], 1_700_000_005)
            .expect("merge iris-only capture");
        assert_eq!(merged.restart_id, gw_journal.restart_id);
        assert!(merged.gateway_restarted);
        assert!(merged.awaiting_restart);
        assert!(merged.iris_restart_merged);
        assert_eq!(merged.sessions.len(), 2);

        // 3. Gateway restart command fails -> cancel_unarmed_journal downgrades in place to an
        //    Iris-only journal instead of deleting the file, preserving activeSession + sessions.
        assert!(mgr.cancel_unarmed_journal_at(Some(&gw_journal.restart_id), 1_700_000_010));
        let preserved = mgr
            .load_live_journal_at(1_700_000_015)
            .expect("merged Iris-only journal must survive gateway restart failure");
        assert_eq!(preserved.restart_id, gw_journal.restart_id);
        assert!(!preserved.gateway_restarted);
        assert!(!preserved.awaiting_restart);
        assert_eq!(preserved.restarted_host_id, None);
        assert_eq!(
            preserved.active_session.as_ref().map(|h| h.session_id.as_str()),
            Some("sess-remote")
        );
        assert_eq!(preserved.sessions.len(), 2);
        assert!(preserved.has_runnable_pending());
    }

    // -----------------------------------------------------------------------------------
    // Background tasks stopped by a gateway restart
    // -----------------------------------------------------------------------------------

    const BRIDGE_LIST: &str = "plugin.iris-gateway-bridge.background_processes_list";

    fn bridge_process(id: &str, session: Option<&str>, command: &str) -> Value {
        json!({
            "id": id,
            "command": command,
            "label": command,
            "session_id": session,
            "session_key": session,
            "cwd": "/workspace/demo-app",
            "status": "running",
            "started_at": 1000.0,
            "pid": 4100,
            "can_stop": true,
            "persist_on_release": id.ends_with("persist"),
            "command_redacted": false,
        })
    }

    fn running_resume_answer(sid: &str) -> Value {
        json!({
            "session_id": sid,
            "running": true,
            "last_sequence": 1,
            "replay_epoch": "e1",
            "revision": 1,
            "execution_generation": 1,
            "pending": [{ "admission_id": "a-run", "status": "started", "execution_generation": 1 }],
            "prompts": []
        })
    }

    fn idle_resume_answer(sid: &str) -> Value {
        json!({
            "session_id": sid,
            "running": false,
            "last_sequence": 5,
            "replay_epoch": "epoch-2",
            "revision": 3,
            "execution_generation": 4,
            "pending": [],
            "prompts": []
        })
    }

    fn task_record(id: &str, command: &str) -> StoppedBackgroundTask {
        StoppedBackgroundTask {
            task_id: id.to_string(),
            command: command.to_string(),
            cwd: Some("/workspace/demo-app".to_string()),
            label: None,
            started_at_secs: Some(1000),
            persist_on_release: Some(false),
            command_withheld: false,
        }
    }

    fn entry_with_tasks(
        session_id: &str,
        status: RestartSessionStatus,
        tasks: Vec<StoppedBackgroundTask>,
    ) -> RestartSessionEntry {
        let mut entry = sample_entry(session_id, status);
        if status == RestartSessionStatus::Idle {
            entry.run_id = None;
        }
        entry.background_tasks = tasks;
        entry
    }

    #[tokio::test]
    async fn capture_records_stopped_tasks_per_session_with_idle_sessions_caps_and_redaction() {
        let list_calls = Arc::new(AtomicUsize::new(0));
        let list_counter = Arc::clone(&list_calls);
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.resume" => {
                    let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
                    running_resume_answer(sid)
                }
                "session.list" => json!({ "sessions": [{ "session_id": "sess-run", "running": true }] }),
                BRIDGE_LIST => {
                    list_counter.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(params["include_exited"], false, "only running tasks are asked for");
                    let mut processes = vec![
                        bridge_process("proc_run_dev", Some("sess-run"), "pnpm run dev --port 5173"),
                        bridge_process("proc_idle_persist", Some("sess-idle"), "python -m http.server 8000"),
                        bridge_process("proc_secret", Some("sess-idle"), "API_TOKEN=abc123 node api.js"),
                        bridge_process("proc_orphan", None, "sleep 600"),
                    ];
                    for i in 0..10 {
                        processes.push(bridge_process(
                            &format!("proc_many_{i}"),
                            Some("sess-many"),
                            &format!("npm run watch:{i}"),
                        ));
                    }
                    json!({ "supported": true, "capabilities": { "stop": true }, "processes": processes, "truncated": false })
                }
                _ => json!({}),
            });

        let (ws_url, _calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, _rx) = build_test_context(dir.path(), local_test_config(true), ws_url);
        let cfg = ctx.snapshot_config().unwrap();
        let link = ctx.links.link(&cfg, "agent-alpha").expect("link");
        link.watch(Some("sess-run")).await.expect("watch run");

        let journal = capture_before_restart(&ctx, true, Some("host-local".into()))
            .await
            .expect("capture");
        assert_eq!(list_calls.load(Ordering::SeqCst), 1);

        let by_id = |sid: &str| journal.sessions.iter().find(|s| s.session_id == sid).cloned();
        let run = by_id("sess-run").expect("running session");
        assert_eq!(run.status, RestartSessionStatus::Running, "a task never downgrades a running turn");
        assert_eq!(run.background_tasks.len(), 1);
        assert_eq!(run.background_tasks[0].command, "pnpm run dev --port 5173");
        assert_eq!(run.background_tasks[0].cwd.as_deref(), Some("/workspace/demo-app"));
        assert_eq!(run.background_tasks[0].started_at_secs, Some(1000));

        let idle = by_id("sess-idle").expect("idle session with tasks is captured");
        assert_eq!(idle.status, RestartSessionStatus::Idle);
        assert_eq!(idle.background_tasks.len(), 2);
        assert_eq!(idle.background_tasks[0].persist_on_release, Some(true));
        let secret = &idle.background_tasks[1];
        assert!(secret.command_withheld);
        assert_eq!(secret.command, "API_TOKEN=*** node api.js");

        let many = by_id("sess-many").expect("capped session");
        assert_eq!(many.background_tasks.len(), MAX_BACKGROUND_TASKS_PER_SESSION);
        assert_eq!(many.background_tasks_omitted, 2);

        assert_eq!(journal.sessions.len(), 3, "a task without a session is not attached anywhere");
        let on_disk = std::fs::read_to_string(ctx.manager.path()).unwrap();
        assert!(!on_disk.contains("abc123"), "the secret never reaches the journal");

        // An Iris-only restart leaves the gateway (and its tasks) running: nothing is listed.
        ctx.manager.cancel_unarmed_journal(Some(&journal.restart_id));
        let iris_only = capture_before_restart(&ctx, false, None).await.expect("capture");
        assert_eq!(list_calls.load(Ordering::SeqCst), 1, "no bridge call for an Iris-only restart");
        assert!(iris_only.sessions.iter().all(|s| s.background_tasks.is_empty()
            && s.status != RestartSessionStatus::Idle));
    }

    #[tokio::test]
    async fn capture_without_the_bridge_plugin_records_no_tasks_and_no_error() {
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.resume" => {
                    let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
                    running_resume_answer(sid)
                }
                "session.list" => json!({ "sessions": [{ "session_id": "sess-run", "running": true }] }),
                BRIDGE_LIST => json!({ "__error": { "code": -32601, "message": "Method not found" } }),
                _ => json!({}),
            });
        let (ws_url, calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, _rx) = build_test_context(dir.path(), local_test_config(true), ws_url);
        let cfg = ctx.snapshot_config().unwrap();
        ctx.links
            .link(&cfg, "agent-alpha")
            .expect("link")
            .watch(Some("sess-run"))
            .await
            .expect("watch");

        let journal = capture_before_restart(&ctx, true, Some("host-local".into()))
            .await
            .expect("capture succeeds without the plugin");
        assert!(calls.lock().unwrap().iter().any(|(m, _)| m == BRIDGE_LIST));
        assert_eq!(journal.sessions.len(), 1);
        assert_eq!(journal.sessions[0].status, RestartSessionStatus::Running);
        assert!(journal.sessions[0].background_tasks.is_empty());
    }

    #[tokio::test]
    async fn resume_sends_one_turn_per_session_carrying_stopped_tasks_at_most_once() {
        let submits: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&submits);
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.resume" => {
                    let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
                    if sid == "sess-approval" {
                        let mut answer = idle_resume_answer(sid);
                        answer["prompts"] = json!([{ "kind": "approval", "prompt_id": "p1", "execution_generation": 4, "command": "rm -rf build" }]);
                        answer
                    } else {
                        idle_resume_answer(sid)
                    }
                }
                // The idle session's last reply is older than the capture; the interrupted one
                // ended on the user's message.
                "session.transcript" => json!({
                    "rows": [{ "row_id": 1, "role": "user", "text": "Start the server", "timestamp": 900 }]
                }),
                "prompt.submit" => {
                    let mut list = seen.lock().unwrap();
                    list.push(params.clone());
                    json!({ "admission_id": format!("adm-{}", list.len()), "status": "queued" })
                }
                _ => json!({}),
            });
        let (ws_url, _calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, _rx) = build_test_context(dir.path(), local_test_config(true), ws_url);

        let journal = ctx
            .manager
            .write_captured_journal(
                true,
                Some("host-local".into()),
                vec![
                    entry_with_tasks(
                        "sess-busy",
                        RestartSessionStatus::Running,
                        vec![task_record("proc_a", "pnpm run dev")],
                    ),
                    entry_with_tasks(
                        "sess-idle",
                        RestartSessionStatus::Idle,
                        vec![task_record("proc_b", "python -m http.server 8000")],
                    ),
                    entry_with_tasks(
                        "sess-approval",
                        RestartSessionStatus::NeedsApproval,
                        vec![task_record("proc_c", "npm run watch")],
                    ),
                ],
            )
            .expect("write");

        let state = run_restart_resume_with_context(&ctx).await.unwrap().unwrap();
        assert!(state.settled);
        assert_eq!(state.counts.resumed, 2);
        assert_eq!(state.counts.skipped, 1);
        let approval = state.sessions.iter().find(|s| s.session_id == "sess-approval").unwrap();
        assert_eq!(approval.skip_reason.as_deref(), Some(SKIP_WAITING_USER));
        assert_eq!(approval.background_tasks.len(), 1, "the list is kept for the notice");

        // A second pass, as after a repeated host-ready event, sends nothing more.
        run_restart_resume_with_context(&ctx).await.unwrap();
        let sent = submits.lock().unwrap().clone();
        assert_eq!(sent.len(), 2, "exactly one turn per session, never two");

        let text_for = |sid: &str| {
            let found: Vec<&Value> = sent.iter().filter(|p| p["session_id"] == sid).collect();
            assert_eq!(found.len(), 1, "{sid} gets one turn");
            assert_eq!(
                found[0]["submission_id"],
                resume_idempotency_key(&journal.restart_id, sid)
            );
            found[0]["text"].as_str().unwrap().to_string()
        };
        let busy = text_for("sess-busy");
        assert!(busy.starts_with(RESTART_CONTINUATION_PROMPT));
        assert!(busy.contains("`pnpm run dev` in `/workspace/demo-app`"));
        assert!(busy.contains("not because they failed"));
        let idle = text_for("sess-idle");
        assert!(!idle.contains(RESTART_CONTINUATION_PROMPT), "an idle session gets only the task list");
        assert!(idle.contains("`python -m http.server 8000`"));
        assert!(idle.contains("Do not repeat one-shot jobs"));
    }

    #[tokio::test]
    async fn auto_resume_off_sends_nothing_and_keeps_the_stopped_tasks_for_the_notice() {
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.resume" => {
                    idle_resume_answer(params.get("session_id").and_then(Value::as_str).unwrap_or(""))
                }
                "session.transcript" => json!({ "rows": [] }),
                _ => json!({}),
            });
        let (ws_url, calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, mut events) = build_test_context(dir.path(), local_test_config(false), ws_url);
        ctx.manager
            .write_captured_journal(
                true,
                Some("host-local".into()),
                vec![entry_with_tasks(
                    "sess-idle",
                    RestartSessionStatus::Idle,
                    vec![task_record("proc_b", "python -m http.server 8000")],
                )],
            )
            .unwrap();
        let state = run_restart_resume_with_context(&ctx).await.unwrap().unwrap();
        assert_eq!(state.counts.skipped, 1);
        assert_eq!(state.sessions[0].skip_reason.as_deref(), Some(SKIP_AUTO_RESUME_DISABLED));
        assert_eq!(state.sessions[0].background_tasks.len(), 1);
        assert!(!calls.lock().unwrap().iter().any(|(m, _)| m == "prompt.submit"));
        let mut event_tasks = 0;
        while let Ok(ev) = events.try_recv() {
            if ev.event.as_ref() == EVENT_RESTART_RESUME_UPDATED {
                event_tasks = ev.payload_value()["sessions"][0]["backgroundTasks"]
                    .as_array()
                    .map_or(0, Vec::len);
            }
        }
        assert_eq!(event_tasks, 1, "the frontend learns how many tasks were stopped");
    }

    #[tokio::test]
    async fn idle_session_with_a_turn_already_running_is_not_sent_a_second_turn() {
        let script: Arc<dyn Fn(&str, &Value) -> Value + Send + Sync> =
            Arc::new(move |method, params| match method {
                "runtime.describe" => json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1"],
                    "session_create": { "sources": ["tui"], "parameters": ["cwd"] },
                }),
                "session.resume" => {
                    let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
                    let mut answer = running_resume_answer(sid);
                    answer["inflight"] = json!({ "user": "new question", "assistant": "" });
                    answer
                }
                "session.events.since" => json!({ "events": [] }),
                _ => json!({}),
            });
        let (ws_url, calls) = start_scripted_ws_gateway(script).await;
        let dir = tempdir().expect("tempdir");
        let (ctx, _rx) = build_test_context(dir.path(), local_test_config(true), ws_url);
        ctx.manager
            .write_captured_journal(
                true,
                Some("host-local".into()),
                vec![entry_with_tasks(
                    "sess-idle",
                    RestartSessionStatus::Idle,
                    vec![task_record("proc_b", "npm run dev")],
                )],
            )
            .unwrap();
        let state = run_restart_resume_with_context(&ctx).await.unwrap().unwrap();
        assert_eq!(state.sessions[0].skip_reason.as_deref(), Some(SKIP_TURN_STARTED));
        assert!(!calls.lock().unwrap().iter().any(|(m, _)| m == "prompt.submit"));
    }

    #[test]
    fn journal_with_stopped_tasks_round_trips_and_older_journals_still_load() {
        let dir = tempdir().expect("tempdir");
        let mgr = RestartResumeManager::beside_config(&dir.path().join("config.json"));
        let mut withheld = task_record("proc_x", "deploy --token ***");
        withheld.command_withheld = true;
        withheld.persist_on_release = None;
        let mut entry = entry_with_tasks("sess-idle", RestartSessionStatus::Idle, vec![withheld]);
        entry.background_tasks_omitted = 3;
        mgr.write_captured_journal_at(true, Some("host-local".into()), vec![entry.clone()], 5000)
            .unwrap();
        let loaded = mgr.load_live_journal_at(5001).unwrap();
        assert_eq!(loaded.sessions, vec![entry]);
        let raw = std::fs::read_to_string(mgr.path()).unwrap();
        assert!(raw.contains("\"status\": \"idle\""));
        assert!(raw.contains("\"commandWithheld\": true"));
        assert!(raw.contains("\"backgroundTasksOmitted\": 3"));
        assert!(!raw.contains("persistOnRelease"), "an unknown flag is left out");

        // A journal written before this field existed reads as having no stopped tasks.
        let old = json!({
            "restartId": "r-old", "capturedAtSecs": 5000, "gatewayRestarted": true,
            "sessions": [{ "agentId": "agent-alpha", "hostId": "host-local", "sessionId": "s1",
                           "status": "running", "state": "pending" }]
        });
        std::fs::write(mgr.path(), old.to_string()).unwrap();
        let loaded = mgr.load_live_journal_at(5001).unwrap();
        assert!(loaded.sessions[0].background_tasks.is_empty());
        assert_eq!(loaded.sessions[0].background_tasks_omitted, 0);
    }

    #[test]
    fn failed_gateway_restart_drops_task_only_sessions_from_a_merged_journal() {
        let dir = tempdir().expect("tempdir");
        let mgr = RestartResumeManager::beside_config(&dir.path().join("config.json"));
        let gw = mgr
            .write_captured_journal_with_arm_at(
                true,
                Some("host-local".into()),
                vec![
                    entry_with_tasks("sess-busy", RestartSessionStatus::Running, vec![task_record("p1", "a")]),
                    entry_with_tasks("sess-idle", RestartSessionStatus::Idle, vec![task_record("p2", "b")]),
                ],
                true,
                6000,
            )
            .unwrap();
        mgr.write_captured_journal_at(false, None, vec![sample_entry("sess-other", RestartSessionStatus::Running)], 6001)
            .unwrap();
        assert!(mgr.cancel_unarmed_journal_at(Some(&gw.restart_id), 6002));
        let left = mgr.load_live_journal_at(6003).unwrap();
        assert!(!left.gateway_restarted);
        let ids: Vec<&str> = left.sessions.iter().map(|s| s.session_id.as_str()).collect();
        assert_eq!(ids, vec!["sess-busy", "sess-other"]);
        assert!(left.sessions.iter().all(|s| s.background_tasks.is_empty()), "the tasks still run");
    }

    #[test]
    fn continuation_prompt_is_unchanged_without_stopped_tasks() {
        let entry = sample_entry("s", RestartSessionStatus::Running);
        assert_eq!(continuation_prompt(&entry, 0, false).as_deref(), Some(RESTART_CONTINUATION_PROMPT));
        assert_eq!(continuation_prompt(&entry, 0, true), None);
    }
}
