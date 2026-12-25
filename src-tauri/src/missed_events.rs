//! What a browser asks for after it missed events of `/api/events`.
//!
//! Every client reads one bounded channel, so one that is too slow loses the oldest events.
//! `web_server` then sends it [`EVENTS_MISSED_EVENT`] in their place, and the page reads again
//! what it shows. Lists are read with their ordinary commands; this module answers the rest:
//! the events of a run after the last one the page has, and the turns announced meanwhile.
//! The answer goes to the page that asked. Sending old events through the channel once more
//! would put every slow client further behind.

use std::time::Duration;

use serde::Serialize;

use crate::gateway::SseFrame;
use crate::session_link::{self, SessionTurn};
use crate::{AppState, IrisState as State};

/// Takes the place of the events a client was too slow for; the frontend's
/// `EVENTS_MISSED_EVENT`.
pub const EVENTS_MISSED_EVENT: &str = "iris://events-missed";

/// Longest wait for a gateway to send the events of a run again.
const REPLAY_DEADLINE: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MissedRunEvents {
    /// The events after the one the page has, oldest first.
    pub frames: Vec<SseFrame>,
    /// False when the gateway no longer has all of them; `frames` is then empty.
    pub complete: bool,
    /// False when Iris does not follow the run now, so the page has to subscribe again.
    pub followed: bool,
}

pub async fn missed_run_events(
    state: State<'_, AppState>,
    agent_id: String,
    run_id: String,
    last_event_id: Option<String>,
) -> Result<MissedRunEvents, String> {
    let cfg = state.snapshot_config()?;
    let after = last_event_id.as_deref().and_then(|id| id.trim().parse::<i64>().ok());
    if session_link::session_uses_link(&cfg, &agent_id) {
        let link = state.links.link(&cfg, &agent_id).ok_or_else(|| {
            session_link::format_native_unavailable_error("host transport unavailable")
        })?;
        return link.missed_run_events(&run_id, after.unwrap_or(0)).await.map_err(|e| e.to_string());
    }
    // Read before the gateway is asked: what comes after this one reaches the page by itself.
    let Some(sent) = state.gateway.run_position(&agent_id, &run_id) else {
        return Ok(MissedRunEvents { complete: true, ..Default::default() });
    };
    let mut missed = MissedRunEvents { complete: true, followed: true, ..Default::default() };
    if after.unwrap_or(-1) >= sent {
        return Ok(missed);
    }
    let mut reached = false;
    let replay = state.gateway.stream_run_events(&cfg, &agent_id, &run_id, last_event_id.as_deref(), |frame| {
        // Named in the data, or else by the stream itself, as the frontend reads it.
        let name = frame.json.as_ref().and_then(|data| data.get("event")?.as_str());
        if name.or(frame.event.as_deref()) == Some("replay.truncated") {
            return false;
        }
        reached = frame.seq().is_some_and(|seq| seq >= sent);
        missed.frames.push(frame);
        !reached
    });
    tokio::time::timeout(REPLAY_DEADLINE, replay)
        .await
        .map_err(|_| "The gateway did not send the missed events in time.".to_string())?
        .map_err(|e| e.to_string())?;
    if !reached {
        missed.frames.clear();
        missed.complete = false;
    }
    Ok(missed)
}

/// The unfinished turns that were announced with `iris://session-turn`.
pub fn list_announced_turns(state: State<'_, AppState>) -> Vec<SessionTurn> {
    state.links.announced_turns()
}
