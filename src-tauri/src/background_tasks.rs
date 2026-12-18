//! Background tasks: the long-running commands an agent started with a background terminal call.
//!
//! The data comes from the optional `iris-gateway-bridge` plugin
//! (`plugin.iris-gateway-bridge.background_processes_list` / `background_process_log` /
//! `background_process_control`) over a host's session connection. Every entry point answers
//! with a structured value, also when the tasks cannot be read: a host on the HTTP API, a
//! gateway without the plugin, a Hermes version without a process registry and a gateway that
//! does not answer are each reported as `supported: false` with a `reason`, never as an error.
//! A view can therefore poll these commands without producing an error per tick. Only a
//! malformed request (an unknown agent, an empty task id, an unknown action) is an `Err`.

use crate::config::{AgentConfig, HostConfig, IrisConfig};
use crate::native_gateway::{bridge_method, is_method_not_found, map_native_err};
use crate::session_link::SessionLinks;
use crate::AppState;
use futures_util::future::join_all;
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::collections::HashSet;
use std::time::Duration;

/// Lists are polled, so a gateway that is slow to answer is given up on early.
const LIST_TIMEOUT: Duration = Duration::from_secs(6);
const OUTPUT_TIMEOUT: Duration = Duration::from_secs(10);
/// Stopping waits for the process tree to exit, through the gateway's own grace periods.
const CONTROL_TIMEOUT: Duration = Duration::from_secs(45);

pub const REASON_LEGACY_HTTP_API: &str = "legacy_http_api";
pub const REASON_BRIDGE_MISSING: &str = "bridge_missing";
pub const REASON_CONNECTING: &str = "connecting";
pub const REASON_GATEWAY_UNAVAILABLE: &str = "gateway_unavailable";
pub const REASON_REGISTRY_UNAVAILABLE: &str = "process_registry_unavailable";

const MSG_LEGACY_HTTP_API: &str =
    "Background tasks need the session connection. This host is set to the HTTP API.";
const MSG_BRIDGE_MISSING: &str =
    "Background tasks need the Iris bridge plugin on this gateway. Sync the plugin and restart the gateway.";
const MSG_CONNECTING: &str = "Iris is still connecting to this gateway.";

const STATUSES: [&str; 4] = ["running", "paused", "exited", "killed"];

// ---------------------------------------------------------------------------------------
// Wire shapes
// ---------------------------------------------------------------------------------------

fn text<'a>(raw: &'a Value, key: &str) -> Option<&'a str> {
    raw.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn flag(raw: &Value, key: &str) -> bool {
    raw.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn opt<T: Into<Value>>(value: Option<T>) -> Value {
    value.map(Into::into).unwrap_or(Value::Null)
}

/// Why a host cannot serve background tasks, when its configuration alone says so.
fn configured_limit(host: &HostConfig) -> Option<(&'static str, &'static str)> {
    host.uses_legacy_http_api()
        .then_some((REASON_LEGACY_HTTP_API, MSG_LEGACY_HTTP_API))
}

/// What one agent's gateway answered: who was asked and whether it can list tasks at all.
fn source(
    agent: &AgentConfig,
    host: &HostConfig,
    supported: bool,
    reason: Option<&str>,
    message: Option<&str>,
    capabilities: (bool, bool, bool),
) -> Value {
    let (stop, pause, log) = capabilities;
    json!({
        "agentId": agent.id,
        "agentName": agent.name,
        "agentColor": agent.color,
        "hostId": host.id,
        "hostName": host.name,
        "profile": agent.profile,
        "supported": supported,
        "reason": reason,
        "message": message,
        "capabilities": { "stop": stop, "pause": pause, "log": log },
        "truncated": false,
    })
}

fn unsupported_source(agent: &AgentConfig, host: &HostConfig, reason: &str, message: &str) -> Value {
    source(agent, host, false, Some(reason), Some(message), (false, false, false))
}

/// One process of the bridge's list as a task of `agent`. A row without an id is dropped.
fn normalize_task(raw: &Value, agent: &AgentConfig, host: &HostConfig) -> Option<Value> {
    let id = text(raw, "id")?;
    let can_stop = flag(raw, "can_stop");
    let status = match text(raw, "status") {
        Some(s) if STATUSES.contains(&s) => s,
        // A status this build does not know: something that can be stopped is still running.
        _ if can_stop => "running",
        _ => "exited",
    };
    let command = text(raw, "command").unwrap_or("");
    let label = text(raw, "label").unwrap_or(command);
    Some(json!({
        "id": id,
        "agentId": agent.id,
        "agentName": agent.name,
        "agentColor": agent.color,
        "hostId": host.id,
        "hostName": host.name,
        "profile": agent.profile,
        "sessionId": text(raw, "session_id"),
        "sessionKey": text(raw, "session_key"),
        "command": command,
        "label": label,
        "cwd": text(raw, "cwd"),
        "status": status,
        "startedAt": raw.get("started_at").and_then(Value::as_f64),
        "exitedAt": raw.get("exited_at").and_then(Value::as_f64),
        "elapsedSecs": raw.get("elapsed_secs").and_then(Value::as_u64),
        "pid": raw.get("pid").and_then(Value::as_i64),
        "exitCode": raw.get("exit_code").and_then(Value::as_i64),
        "completionReason": text(raw, "completion_reason"),
        "detached": flag(raw, "detached"),
        "commandRedacted": flag(raw, "command_redacted"),
        // Null when the bridge plugin predates the field.
        "persistOnRelease": raw.get("persist_on_release").and_then(Value::as_bool),
        "lastOutputLine": text(raw, "last_output_line").unwrap_or(""),
        "canStop": can_stop,
        "canPause": flag(raw, "can_pause"),
        "canResume": flag(raw, "can_resume"),
    }))
}

/// The bridge's `supported: false` answer, as a reason and a message.
fn bridge_limit(raw: &Value) -> Option<(String, String)> {
    if raw.get("supported").and_then(Value::as_bool) != Some(false) {
        return None;
    }
    let reason = text(raw, "reason").unwrap_or(REASON_REGISTRY_UNAVAILABLE);
    let message = text(raw, "message")
        .unwrap_or("This Hermes version does not expose its background processes.");
    Some((reason.to_string(), message.to_string()))
}

/// The bridge's list answer as this agent's source record and its tasks.
fn parse_list(raw: &Value, agent: &AgentConfig, host: &HostConfig) -> (Value, Vec<Value>) {
    if let Some((reason, message)) = bridge_limit(raw) {
        return (unsupported_source(agent, host, &reason, &message), Vec::new());
    }
    let caps = raw.get("capabilities").cloned().unwrap_or(Value::Null);
    let mut src = source(
        agent,
        host,
        true,
        None,
        None,
        (
            caps.get("stop").and_then(Value::as_bool).unwrap_or(true),
            flag(&caps, "pause"),
            caps.get("log").and_then(Value::as_bool).unwrap_or(true),
        ),
    );
    src["truncated"] = json!(flag(raw, "truncated"));
    let tasks = raw
        .get("processes")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| normalize_task(row, agent, host))
                .collect()
        })
        .unwrap_or_default();
    (src, tasks)
}

fn is_finished(task: &Value) -> bool {
    matches!(text(task, "status"), Some("exited") | Some("killed"))
}

/// Running and paused tasks first, newest first; then finished ones, most recently ended first.
fn sort_tasks(tasks: &mut [Value]) {
    let moment = |task: &Value| {
        let key = if is_finished(task) { "exitedAt" } else { "startedAt" };
        task.get(key).and_then(Value::as_f64).unwrap_or(0.0)
    };
    tasks.sort_by(|a, b| {
        is_finished(a)
            .cmp(&is_finished(b))
            .then(moment(b).partial_cmp(&moment(a)).unwrap_or(Ordering::Equal))
            .then_with(|| text(a, "id").cmp(&text(b, "id")))
    });
}

/// One list from the per-agent answers. A gateway that serves several profiles from one
/// process can report the same process to more than one of them; the first agent keeps it.
fn merge_lists(per_agent: Vec<(Value, Vec<Value>)>) -> Value {
    let mut sources = Vec::with_capacity(per_agent.len());
    let mut tasks = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    for (src, rows) in per_agent {
        sources.push(src);
        for task in rows {
            let key = (
                text(&task, "hostId").unwrap_or("").to_string(),
                text(&task, "id").unwrap_or("").to_string(),
            );
            if seen.insert(key) {
                tasks.push(task);
            }
        }
    }
    sort_tasks(&mut tasks);
    let supported = sources.iter().any(|s| flag(s, "supported"));
    let truncated = sources.iter().any(|s| flag(s, "truncated"));
    json!({
        "supported": supported,
        "tasks": tasks,
        "truncated": truncated,
        "sources": sources,
    })
}

/// `stop`, `pause` or `resume` for what the caller asked, or `None` for anything else.
pub fn normalize_action(action: &str) -> Option<&'static str> {
    match action.trim().to_ascii_lowercase().as_str() {
        "stop" | "terminate" | "kill" => Some("stop"),
        "pause" | "suspend" => Some("pause"),
        "resume" | "continue" => Some("resume"),
        _ => None,
    }
}

fn output_unavailable(task_id: &str, reason: &str, message: &str) -> Value {
    json!({
        "supported": false,
        "reason": reason,
        "message": message,
        "found": false,
        "id": task_id,
        "status": null,
        "exitCode": null,
        "output": "",
        "cursor": 0,
        "reset": false,
        "truncated": false,
        "task": null,
    })
}

fn parse_output(raw: &Value, task_id: &str, agent: &AgentConfig, host: &HostConfig) -> Value {
    if let Some((reason, message)) = bridge_limit(raw) {
        return output_unavailable(task_id, &reason, &message);
    }
    let found = flag(raw, "found");
    json!({
        "supported": true,
        "reason": null,
        "message": if found { None } else { text(raw, "message") },
        "found": found,
        "id": text(raw, "id").unwrap_or(task_id),
        "status": text(raw, "status").unwrap_or("not_found"),
        "exitCode": raw.get("exit_code").and_then(Value::as_i64),
        "output": text(raw, "output").unwrap_or(""),
        "cursor": raw.get("cursor").and_then(Value::as_u64).unwrap_or(0),
        "reset": flag(raw, "reset"),
        "truncated": flag(raw, "truncated"),
        "task": opt(raw.get("process").and_then(|p| normalize_task(p, agent, host))),
    })
}

fn control_unavailable(task_id: &str, action: &str, reason: &str, message: &str) -> Value {
    json!({
        "supported": false,
        "reason": reason,
        "found": false,
        "ok": false,
        "id": task_id,
        "action": action,
        "status": null,
        "code": reason,
        "message": message,
        "task": null,
    })
}

fn parse_control(
    raw: &Value,
    task_id: &str,
    action: &str,
    agent: &AgentConfig,
    host: &HostConfig,
) -> Value {
    if let Some((reason, message)) = bridge_limit(raw) {
        return control_unavailable(task_id, action, &reason, &message);
    }
    let ok = flag(raw, "ok");
    json!({
        "supported": true,
        "reason": null,
        "found": flag(raw, "found"),
        "ok": ok,
        "id": text(raw, "id").unwrap_or(task_id),
        "action": action,
        "status": text(raw, "status").unwrap_or("not_found"),
        "code": text(raw, "code").unwrap_or(if ok { "ok" } else { "failed" }),
        "message": text(raw, "message").unwrap_or(""),
        "task": opt(raw.get("process").and_then(|p| normalize_task(p, agent, host))),
    })
}

fn list_params(session_id: Option<&str>, include_exited: Option<bool>) -> Value {
    let mut params = Map::new();
    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        params.insert("session_id".into(), json!(sid));
    }
    if let Some(include) = include_exited {
        params.insert("include_exited".into(), json!(include));
    }
    Value::Object(params)
}

fn output_params(
    task_id: &str,
    tail_lines: Option<u32>,
    max_bytes: Option<u32>,
    since: Option<u64>,
) -> Value {
    let mut params = Map::new();
    params.insert("id".into(), json!(task_id));
    if let Some(n) = tail_lines {
        params.insert("tail_lines".into(), json!(n));
    }
    if let Some(n) = max_bytes {
        params.insert("max_bytes".into(), json!(n));
    }
    if let Some(n) = since {
        params.insert("since".into(), json!(n));
    }
    Value::Object(params)
}

// ---------------------------------------------------------------------------------------
// Gateway calls
// ---------------------------------------------------------------------------------------

fn agent_and_host<'a>(
    cfg: &'a IrisConfig,
    agent_id: &str,
) -> Result<(&'a AgentConfig, &'a HostConfig), String> {
    cfg.host_for_agent(agent_id)
        .ok_or_else(|| format!("Unknown agent '{agent_id}'."))
}

fn required_task_id(task_id: &str) -> Result<&str, String> {
    let trimmed = task_id.trim();
    if trimmed.is_empty() {
        return Err("A background task id is required.".to_string());
    }
    Ok(trimmed)
}

/// One bridge call for `agent`, or the reason it cannot be made or did not answer.
async fn bridge_call(
    links: &SessionLinks,
    cfg: &IrisConfig,
    agent: &AgentConfig,
    host: &HostConfig,
    rpc_name: &str,
    params: Value,
    timeout: Duration,
    wait_for_connection: bool,
) -> Result<Value, (String, String)> {
    if let Some((reason, message)) = configured_limit(host) {
        return Err((reason.to_string(), message.to_string()));
    }
    let Some((host_link, profile)) = links.host_link_for_agent(cfg, &agent.id) else {
        return Err((
            REASON_GATEWAY_UNAVAILABLE.to_string(),
            "No session connection is available for this agent.".to_string(),
        ));
    };
    if !wait_for_connection && !host_link.is_connected() {
        let (link_state, _, _, _) = host_link.host_status();
        if matches!(link_state.as_str(), "idle" | "connecting") {
            // A list that covers every agent must not hold the whole answer back for one
            // gateway that is still starting; the next poll picks it up.
            if link_state == "idle" {
                // Nothing is dialling this host (a gateway that was down at startup, after
                // its retry delay). Dial in the background so the next poll finds it
                // connected, or finds the reason it cannot be reached, instead of reporting
                // "connecting" for as long as nothing else needs the host.
                let link = std::sync::Arc::clone(&host_link);
                tokio::spawn(async move {
                    let _ = link.ensure_connected().await;
                });
            }
            return Err((REASON_CONNECTING.to_string(), MSG_CONNECTING.to_string()));
        }
    }
    match host_link
        .rpc_call(profile.as_deref(), &bridge_method(rpc_name), params, timeout)
        .await
    {
        Ok(raw) => Ok(raw),
        Err(err) if is_method_not_found(&err) => Err((
            REASON_BRIDGE_MISSING.to_string(),
            MSG_BRIDGE_MISSING.to_string(),
        )),
        Err(err) => Err((REASON_GATEWAY_UNAVAILABLE.to_string(), map_native_err(err))),
    }
}

async fn list_for_agent(
    links: &SessionLinks,
    cfg: &IrisConfig,
    agent: &AgentConfig,
    host: &HostConfig,
    session_id: Option<&str>,
    include_exited: Option<bool>,
    wait_for_connection: bool,
) -> (Value, Vec<Value>) {
    match bridge_call(
        links,
        cfg,
        agent,
        host,
        "background_processes_list",
        list_params(session_id, include_exited),
        LIST_TIMEOUT,
        wait_for_connection,
    )
    .await
    {
        Ok(raw) => parse_list(&raw, agent, host),
        Err((reason, message)) => (unsupported_source(agent, host, &reason, &message), Vec::new()),
    }
}

/// The background tasks of one agent, optionally only those of one of its sessions.
pub async fn list_for_one(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: Option<&str>,
    include_exited: Option<bool>,
) -> Result<Value, String> {
    let (agent, host) = agent_and_host(cfg, agent_id)?;
    let answer = list_for_agent(&state.links, cfg, agent, host, session_id, include_exited, true).await;
    Ok(merge_lists(vec![answer]))
}

/// The background tasks of every configured agent, asked in parallel.
pub async fn list_for_all(state: &AppState, cfg: &IrisConfig, include_exited: Option<bool>) -> Value {
    let calls = cfg.agents.iter().filter_map(|agent| {
        let host = cfg.hosts.iter().find(|h| h.id == agent.host_id)?;
        Some(list_for_agent(&state.links, cfg, agent, host, None, include_exited, false))
    });
    merge_lists(join_all(calls).await)
}

/// The running and paused tasks of one agent, for the snapshot taken before Iris restarts its
/// gateway. `None` when they cannot be read (a host on the HTTP API, a gateway without the bridge
/// plugin or its process registry, a gateway that does not answer): the restart then goes ahead
/// with nothing recorded, never with an error.
pub async fn list_running_for_restart(
    links: &SessionLinks,
    cfg: &IrisConfig,
    agent: &AgentConfig,
    host: &HostConfig,
) -> Option<Vec<Value>> {
    let raw = bridge_call(
        links,
        cfg,
        agent,
        host,
        "background_processes_list",
        list_params(None, Some(false)),
        LIST_TIMEOUT,
        true,
    )
    .await
    .ok()?;
    if bridge_limit(&raw).is_some() {
        return None;
    }
    let (_, tasks) = parse_list(&raw, agent, host);
    Some(tasks.into_iter().filter(|t| !is_finished(t)).collect())
}

/// A bounded piece of a task's combined stdout/stderr: its tail, or what followed `since`.
pub async fn read_output(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    task_id: &str,
    tail_lines: Option<u32>,
    max_bytes: Option<u32>,
    since: Option<u64>,
) -> Result<Value, String> {
    let (agent, host) = agent_and_host(cfg, agent_id)?;
    let task_id = required_task_id(task_id)?;
    Ok(
        match bridge_call(
            &state.links,
            cfg,
            agent,
            host,
            "background_process_log",
            output_params(task_id, tail_lines, max_bytes, since),
            OUTPUT_TIMEOUT,
            true,
        )
        .await
        {
            Ok(raw) => parse_output(&raw, task_id, agent, host),
            Err((reason, message)) => output_unavailable(task_id, &reason, &message),
        },
    )
}

/// Stop, pause or resume a task. The answer carries the task's state afterwards.
pub async fn control(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    task_id: &str,
    action: &str,
) -> Result<Value, String> {
    let (agent, host) = agent_and_host(cfg, agent_id)?;
    let task_id = required_task_id(task_id)?;
    let action = normalize_action(action)
        .ok_or_else(|| "A background task can be stopped, paused or resumed.".to_string())?;
    Ok(
        match bridge_call(
            &state.links,
            cfg,
            agent,
            host,
            "background_process_control",
            json!({ "id": task_id, "action": action }),
            CONTROL_TIMEOUT,
            true,
        )
        .await
        {
            Ok(raw) => parse_control(&raw, task_id, action, agent, host),
            Err((reason, message)) => control_unavailable(task_id, action, &reason, &message),
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(id: &str, host_id: &str, profile: Option<&str>) -> AgentConfig {
        serde_json::from_value(json!({
            "id": id,
            "hostId": host_id,
            "profile": profile,
            "name": format!("Name of {id}"),
            "color": "#7c8cff",
        }))
        .expect("agent")
    }

    fn host(id: &str, base_url: &str) -> HostConfig {
        serde_json::from_value(json!({
            "id": id,
            "name": format!("Name of {id}"),
            "baseUrl": base_url,
            "secretRef": format!("iris:host:{id}"),
        }))
        .expect("host")
    }

    fn local_host() -> HostConfig {
        host("host-local", "http://127.0.0.1:8642")
    }

    fn process(id: &str, status: &str) -> Value {
        json!({
            "id": id,
            "command": "pnpm run dev --port 5173",
            "label": "pnpm run dev --port 5173",
            "session_id": "session-a",
            "session_key": "session-a",
            "cwd": "/workspace/demo-app",
            "status": status,
            "started_at": 1000.5,
            "exited_at": null,
            "elapsed_secs": 90,
            "pid": 4100,
            "exit_code": null,
            "completion_reason": null,
            "detached": false,
            "command_redacted": false,
            "persist_on_release": true,
            "last_output_line": "listening on 5173",
            "can_stop": true,
            "can_pause": true,
            "can_resume": false,
        })
    }

    #[test]
    fn bridge_method_names_match_the_plugin() {
        let plugin = include_str!("../../plugins/iris-gateway-bridge/plugin_rpc.py");
        for name in [
            "background_processes_list",
            "background_process_log",
            "background_process_control",
        ] {
            assert!(plugin.contains(&format!("(\"{name}\", ")), "{name} is not registered");
        }
    }

    #[test]
    fn task_carries_the_agent_and_every_bridge_field() {
        let agent = agent("agent-alpha", "host-local", Some("research"));
        let task = normalize_task(&process("proc_aaaaaaaaaaaa", "running"), &agent, &local_host())
            .expect("task");
        assert_eq!(
            task,
            json!({
                "id": "proc_aaaaaaaaaaaa",
                "agentId": "agent-alpha",
                "agentName": "Name of agent-alpha",
                "agentColor": "#7c8cff",
                "hostId": "host-local",
                "hostName": "Name of host-local",
                "profile": "research",
                "sessionId": "session-a",
                "sessionKey": "session-a",
                "command": "pnpm run dev --port 5173",
                "label": "pnpm run dev --port 5173",
                "cwd": "/workspace/demo-app",
                "status": "running",
                "startedAt": 1000.5,
                "exitedAt": null,
                "elapsedSecs": 90,
                "pid": 4100,
                "exitCode": null,
                "completionReason": null,
                "detached": false,
                "commandRedacted": false,
                "persistOnRelease": true,
                "lastOutputLine": "listening on 5173",
                "canStop": true,
                "canPause": true,
                "canResume": false,
            })
        );
    }

    #[test]
    fn task_tolerates_missing_and_unknown_values() {
        let agent = agent("agent-alpha", "host-local", None);
        let host = local_host();
        assert!(normalize_task(&json!({ "command": "sleep 5" }), &agent, &host).is_none());
        assert!(normalize_task(&json!({ "id": "" }), &agent, &host).is_none());
        assert!(normalize_task(&json!("proc"), &agent, &host).is_none());

        let bare = normalize_task(&json!({ "id": "proc_b", "command": "sleep 5" }), &agent, &host)
            .expect("task");
        assert_eq!(bare["label"], "sleep 5");
        assert_eq!(bare["status"], "exited");
        assert_eq!(bare["profile"], Value::Null);
        assert_eq!(bare["sessionId"], Value::Null);
        assert_eq!(bare["elapsedSecs"], Value::Null);
        assert_eq!(bare["canStop"], false);

        let odd = normalize_task(
            &json!({ "id": "proc_c", "status": "hibernating", "can_stop": true }),
            &agent,
            &host,
        )
        .expect("task");
        assert_eq!(odd["status"], "running");

        let killed = normalize_task(
            &json!({ "id": "proc_d", "status": "killed", "exit_code": -15, "exited_at": 12.0 }),
            &agent,
            &host,
        )
        .expect("task");
        assert_eq!(killed["status"], "killed");
        assert_eq!(killed["exitCode"], -15);
    }

    #[test]
    fn list_answer_becomes_a_supported_source_with_tasks() {
        let agent = agent("agent-alpha", "host-local", None);
        let raw = json!({
            "supported": true,
            "capabilities": { "stop": true, "pause": false, "log": true },
            "processes": [process("proc_a", "running"), { "no": "id" }, process("proc_b", "paused")],
            "truncated": true,
        });
        let (src, tasks) = parse_list(&raw, &agent, &local_host());
        assert_eq!(src["supported"], true);
        assert_eq!(src["reason"], Value::Null);
        assert_eq!(src["agentId"], "agent-alpha");
        assert_eq!(src["capabilities"], json!({ "stop": true, "pause": false, "log": true }));
        assert_eq!(src["truncated"], true);
        assert_eq!(tasks.len(), 2);

        // An answer without capabilities is from a bridge that can stop and read, not pause.
        let (src, tasks) = parse_list(&json!({ "processes": [] }), &agent, &local_host());
        assert_eq!(src["supported"], true);
        assert_eq!(src["capabilities"], json!({ "stop": true, "pause": false, "log": true }));
        assert!(tasks.is_empty());
    }

    #[test]
    fn bridge_without_a_registry_is_an_unsupported_source() {
        let agent = agent("agent-alpha", "host-local", None);
        let raw = json!({
            "supported": false,
            "reason": "process_registry_unavailable",
            "message": "This Hermes version does not expose its background process registry.",
            "processes": [],
        });
        let (src, tasks) = parse_list(&raw, &agent, &local_host());
        assert!(tasks.is_empty());
        assert_eq!(src["supported"], false);
        assert_eq!(src["reason"], REASON_REGISTRY_UNAVAILABLE);
        assert_eq!(
            src["message"],
            "This Hermes version does not expose its background process registry."
        );
        assert_eq!(src["capabilities"], json!({ "stop": false, "pause": false, "log": false }));

        let (src, _) = parse_list(&json!({ "supported": false }), &agent, &local_host());
        assert_eq!(src["reason"], REASON_REGISTRY_UNAVAILABLE);
    }

    #[test]
    fn hosts_on_the_http_api_are_reported_without_a_call() {
        assert_eq!(configured_limit(&local_host()), None);
        let remote = host("host-studio", "https://studio.example.test:8642");
        assert_eq!(
            configured_limit(&remote),
            Some((REASON_LEGACY_HTTP_API, MSG_LEGACY_HTTP_API))
        );
        let switched: HostConfig = serde_json::from_value(json!({
            "id": "host-local",
            "name": "Local Gateway",
            "baseUrl": "http://127.0.0.1:8642",
            "secretRef": "iris:host:host-local",
            "sessionConnection": "api",
        }))
        .expect("host");
        assert_eq!(configured_limit(&switched).map(|l| l.0), Some(REASON_LEGACY_HTTP_API));
    }

    #[test]
    fn merged_list_orders_dedupes_and_keeps_every_source() {
        let host = local_host();
        let alpha = agent("agent-alpha", "host-local", None);
        let beta = agent("agent-beta", "host-local", Some("research"));
        let gamma = agent("agent-gamma", "host-studio", None);
        let studio = super::tests::host("host-studio", "https://studio.example.test:8642");

        let task = |agent: &AgentConfig, host: &HostConfig, id: &str, status: &str, started: f64, exited: Option<f64>| {
            let mut raw = process(id, status);
            raw["started_at"] = json!(started);
            raw["exited_at"] = json!(exited);
            normalize_task(&raw, agent, host).expect("task")
        };
        let merged = merge_lists(vec![
            (
                source(&alpha, &host, true, None, None, (true, true, true)),
                vec![
                    task(&alpha, &host, "proc_old", "running", 100.0, None),
                    task(&alpha, &host, "proc_done", "exited", 50.0, Some(300.0)),
                    task(&alpha, &host, "proc_shared", "running", 200.0, None),
                ],
            ),
            (
                source(&beta, &host, true, None, None, (true, false, true)),
                vec![
                    // The same process of the same gateway, reported to a second profile.
                    task(&beta, &host, "proc_shared", "running", 200.0, None),
                    task(&beta, &host, "proc_killed", "killed", 10.0, Some(400.0)),
                    task(&beta, &host, "proc_paused", "paused", 150.0, None),
                ],
            ),
            (
                unsupported_source(&gamma, &studio, REASON_LEGACY_HTTP_API, MSG_LEGACY_HTTP_API),
                Vec::new(),
            ),
        ]);

        let ids: Vec<&str> = merged["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["proc_shared", "proc_paused", "proc_old", "proc_killed", "proc_done"]);
        assert_eq!(merged["tasks"][0]["agentId"], "agent-alpha");
        assert_eq!(merged["supported"], true);
        assert_eq!(merged["truncated"], false);
        let sources = merged["sources"].as_array().unwrap();
        assert_eq!(sources.len(), 3);
        assert_eq!(sources[2]["supported"], false);
        assert_eq!(sources[2]["reason"], REASON_LEGACY_HTTP_API);
    }

    #[test]
    fn same_task_id_on_two_hosts_is_two_tasks() {
        let local = local_host();
        let other = host("host-second", "http://127.0.0.1:9642");
        let alpha = agent("agent-alpha", "host-local", None);
        let delta = agent("agent-delta", "host-second", None);
        let merged = merge_lists(vec![
            (
                source(&alpha, &local, true, None, None, (true, true, true)),
                vec![normalize_task(&process("proc_same", "running"), &alpha, &local).unwrap()],
            ),
            (
                source(&delta, &other, true, None, None, (true, true, true)),
                vec![normalize_task(&process("proc_same", "running"), &delta, &other).unwrap()],
            ),
        ]);
        assert_eq!(merged["tasks"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn list_with_no_working_source_is_unsupported_and_empty() {
        let gamma = agent("agent-gamma", "host-studio", None);
        let studio = host("host-studio", "https://studio.example.test:8642");
        let merged = merge_lists(vec![(
            unsupported_source(&gamma, &studio, REASON_BRIDGE_MISSING, MSG_BRIDGE_MISSING),
            Vec::new(),
        )]);
        assert_eq!(merged["supported"], false);
        assert_eq!(merged["tasks"], json!([]));
        assert_eq!(merged["sources"][0]["message"], MSG_BRIDGE_MISSING);

        let none = merge_lists(Vec::new());
        assert_eq!(none["supported"], false);
        assert_eq!(none["sources"], json!([]));
    }

    #[test]
    fn actions_accept_their_synonyms_only() {
        for (given, expected) in [
            ("stop", "stop"),
            ("Terminate", "stop"),
            (" kill ", "stop"),
            ("pause", "pause"),
            ("suspend", "pause"),
            ("resume", "resume"),
            ("continue", "resume"),
        ] {
            assert_eq!(normalize_action(given), Some(expected), "{given}");
        }
        assert_eq!(normalize_action("restart"), None);
        assert_eq!(normalize_action(""), None);
    }

    #[test]
    fn request_params_carry_only_what_was_asked() {
        assert_eq!(list_params(None, None), json!({}));
        assert_eq!(list_params(Some("  "), Some(false)), json!({ "include_exited": false }));
        assert_eq!(
            list_params(Some(" session-a "), Some(true)),
            json!({ "session_id": "session-a", "include_exited": true })
        );
        assert_eq!(output_params("proc_a", None, None, None), json!({ "id": "proc_a" }));
        assert_eq!(
            output_params("proc_a", Some(50), Some(4096), Some(0)),
            json!({ "id": "proc_a", "tail_lines": 50, "max_bytes": 4096, "since": 0 })
        );
        assert!(required_task_id("   ").is_err());
        assert_eq!(required_task_id(" proc_a "), Ok("proc_a"));
    }

    #[test]
    fn output_answer_is_mirrored_for_found_missing_and_unsupported() {
        let agent = agent("agent-alpha", "host-local", None);
        let host = local_host();
        let found = parse_output(
            &json!({
                "supported": true,
                "found": true,
                "id": "proc_a",
                "status": "running",
                "exit_code": null,
                "output": "tick 1\ntick 2\n",
                "cursor": 14,
                "reset": false,
                "truncated": true,
                "process": process("proc_a", "running"),
            }),
            "proc_a",
            &agent,
            &host,
        );
        assert_eq!(found["supported"], true);
        assert_eq!(found["found"], true);
        assert_eq!(found["output"], "tick 1\ntick 2\n");
        assert_eq!(found["cursor"], 14);
        assert_eq!(found["truncated"], true);
        assert_eq!(found["message"], Value::Null);
        assert_eq!(found["task"]["agentId"], "agent-alpha");

        let missing = parse_output(
            &json!({
                "supported": true,
                "found": false,
                "id": "proc_gone",
                "status": "not_found",
                "message": "No such background process.",
                "output": "",
                "process": null,
            }),
            "proc_gone",
            &agent,
            &host,
        );
        assert_eq!(missing["supported"], true);
        assert_eq!(missing["found"], false);
        assert_eq!(missing["status"], "not_found");
        assert_eq!(missing["message"], "No such background process.");
        assert_eq!(missing["task"], Value::Null);
        assert_eq!(missing["cursor"], 0);

        let unsupported = parse_output(&json!({ "supported": false }), "proc_a", &agent, &host);
        assert_eq!(unsupported["supported"], false);
        assert_eq!(unsupported["reason"], REASON_REGISTRY_UNAVAILABLE);
        assert_eq!(unsupported["id"], "proc_a");
        assert_eq!(unsupported["output"], "");
    }

    #[test]
    fn control_answer_is_mirrored_for_done_refused_and_unavailable() {
        let agent = agent("agent-alpha", "host-local", None);
        let host = local_host();
        let mut stopped_process = process("proc_a", "killed");
        stopped_process["can_stop"] = json!(false);
        let stopped = parse_control(
            &json!({
                "supported": true,
                "found": true,
                "ok": true,
                "id": "proc_a",
                "action": "stop",
                "status": "killed",
                "code": "stopped",
                "message": "",
                "process": stopped_process,
            }),
            "proc_a",
            "stop",
            &agent,
            &host,
        );
        assert_eq!(stopped["ok"], true);
        assert_eq!(stopped["code"], "stopped");
        assert_eq!(stopped["status"], "killed");
        assert_eq!(stopped["task"]["canStop"], false);

        let refused = parse_control(
            &json!({
                "supported": true,
                "found": true,
                "ok": false,
                "id": "proc_a",
                "status": "running",
                "code": "unsupported",
                "message": "Pausing is not available on this gateway.",
                "process": process("proc_a", "running"),
            }),
            "proc_a",
            "pause",
            &agent,
            &host,
        );
        assert_eq!(refused["ok"], false);
        assert_eq!(refused["supported"], true);
        assert_eq!(refused["code"], "unsupported");
        assert_eq!(refused["action"], "pause");
        assert_eq!(refused["message"], "Pausing is not available on this gateway.");

        let bare = parse_control(&json!({ "ok": false }), "proc_a", "stop", &agent, &host);
        assert_eq!(bare["code"], "failed");
        assert_eq!(bare["status"], "not_found");

        let unavailable =
            control_unavailable("proc_a", "stop", REASON_BRIDGE_MISSING, MSG_BRIDGE_MISSING);
        assert_eq!(unavailable["supported"], false);
        assert_eq!(unavailable["ok"], false);
        assert_eq!(unavailable["code"], REASON_BRIDGE_MISSING);
        assert_eq!(unavailable["message"], MSG_BRIDGE_MISSING);
        assert_eq!(unavailable["task"], Value::Null);
    }
}
