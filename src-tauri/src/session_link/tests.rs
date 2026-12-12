//! Tests of the session connection against a scripted gateway on a loopback port.

use super::*;
use crate::config::{AgentConfig, HostConfig};
use crate::WebEvent;
use std::sync::atomic::AtomicUsize;
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::Message;

const SID: &str = "local-session-1";

/// What the scripted gateway does with one request.
enum Reply {
    Ok(Value),
    Refuse(Value),
    /// Send these frames first, then the answer.
    After(Vec<Value>, Value),
}

type Script = Arc<dyn Fn(&str, &Value) -> Reply + Send + Sync>;

enum Push {
    Frame(Value),
    Hangup,
}

struct Fake {
    url: String,
    requests: Arc<Mutex<Vec<(String, Value)>>>,
    push: mpsc::UnboundedSender<Push>,
    dials: Arc<AtomicUsize>,
}

impl Fake {
    async fn start(script: Script) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = format!("ws://{}/api/ws", listener.local_addr().expect("addr"));
        let requests: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let (push, pushed) = mpsc::unbounded_channel::<Push>();
        let pushed = Arc::new(tokio::sync::Mutex::new(pushed));
        let seen = Arc::clone(&requests);
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else { return };
                let script = Arc::clone(&script);
                let seen = Arc::clone(&seen);
                let pushed = Arc::clone(&pushed);
                tokio::spawn(async move {
                    let accept = tokio_tungstenite::accept_hdr_async(stream, |_req: &Request, mut resp: Response| {
                        resp.headers_mut()
                            .insert("Sec-WebSocket-Protocol", PROTOCOL.parse().expect("header"));
                        Ok(resp)
                    });
                    let Ok(mut socket) = accept.await else { return };
                    let mut pushed = pushed.lock().await;
                    loop {
                        tokio::select! {
                            incoming = socket.next() => {
                                let Some(Ok(Message::Text(text))) = incoming else { return };
                                let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else { continue };
                                let Some(method) = frame.get("method").and_then(Value::as_str) else {
                                    // An answer of the client to a question of the gateway.
                                    seen.lock().unwrap().push(("<answer>".to_string(), frame.clone()));
                                    continue;
                                };
                                let params = frame.get("params").cloned().unwrap_or(Value::Null);
                                seen.lock().unwrap().push((method.to_string(), params.clone()));
                                let id = frame.get("id").cloned().unwrap_or(Value::Null);
                                let (before, answer) = match script(method, &params) {
                                    Reply::Ok(result) => (Vec::new(), json!({ "jsonrpc": "2.0", "id": id, "result": result })),
                                    Reply::Refuse(data) => (Vec::new(), json!({ "jsonrpc": "2.0", "id": id, "error": { "code": 4001, "message": data["reason"], "data": data } })),
                                    Reply::After(frames, result) => (frames, json!({ "jsonrpc": "2.0", "id": id, "result": result })),
                                };
                                for frame in before {
                                    let _ = socket.send(Message::text(frame.to_string())).await;
                                }
                                let _ = socket.send(Message::text(answer.to_string())).await;
                            }
                            order = pushed.recv() => {
                                match order {
                                    Some(Push::Frame(frame)) => { let _ = socket.send(Message::text(frame.to_string())).await; }
                                    Some(Push::Hangup) | None => return,
                                }
                            }
                        }
                    }
                });
            }
        });
        Self { url, requests, push, dials: Arc::new(AtomicUsize::new(0)) }
    }

    fn attach(&self) -> AttachFn {
        let url = self.url.clone();
        let dials = Arc::clone(&self.dials);
        Arc::new(move |_target: AttachTarget| {
            let url = url.clone();
            dials.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move { Ok(AttachGrant { url, protocols: vec![PROTOCOL.to_string(), "ticket.test".to_string()] }) })
        })
    }

    fn event(&self, kind: &str, seq: i64, admission: Option<&str>, payload: Value) {
        let _ = self.push.send(Push::Frame(event(kind, seq, admission, payload)));
    }

    fn calls(&self, method: &str) -> Vec<Value> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|(m, _)| m == method)
            .map(|(_, p)| p.clone())
            .collect()
    }
}

fn event(kind: &str, seq: i64, admission: Option<&str>, payload: Value) -> Value {
    let mut params = json!({ "type": kind, "session_id": SID, "seq": seq, "execution_generation": 1, "payload": payload });
    if let Some(admission) = admission {
        params["admission_id"] = json!(admission);
    }
    json!({ "jsonrpc": "2.0", "method": "event", "params": params })
}

fn snapshot(extra: Value) -> Value {
    let mut base = json!({
        "session_id": SID, "stored_session_id": SID, "running": false, "last_sequence": 0,
        "replay_epoch": "epoch-1", "revision": 2, "execution_generation": 1,
        "subscription_id": "sub-1", "pending": [], "prompts": [],
        "info": { "model": "model-a", "provider": "provider-a", "reasoning_effort": "medium" },
    });
    if let (Some(base), Some(extra)) = (base.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            base.insert(key.clone(), value.clone());
        }
    }
    base
}

/// A gateway that describes itself, creates and resumes `SID`, and accepts every message as
/// admission `a1`. `more` answers the remaining methods.
fn basic(more: impl Fn(&str, &Value) -> Option<Reply> + Send + Sync + 'static) -> Script {
    Arc::new(move |method, params| {
        if let Some(reply) = more(method, params) {
            return reply;
        }
        match method {
            "runtime.describe" => Reply::Ok(json!({
                "capabilities": ["durable-admission-v1", "event-replay-v1", "client-identity-v1"],
                "session_create": { "sources": ["cli", "tui"], "parameters": ["cwd", "title", "client", "model", "provider", "reasoning"] },
            })),
            "session.create" | "session.resume" => Reply::Ok(snapshot(json!({}))),
            "prompt.submit" => Reply::Ok(json!({ "admission_id": "a1", "status": "queued" })),
            "session.stats" => Reply::Ok(json!({ "prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110 })),
            _ => Reply::Ok(json!({})),
        }
    })
}

struct Bench {
    link: Arc<AgentLink>,
    events: broadcast::Receiver<WebEvent>,
}

fn bench(fake: &Fake) -> Bench {
    let (tx, events) = broadcast::channel(256);
    let link = Arc::new(AgentLink::new(
        "agent-alpha",
        AttachTarget { profile: None, hermes_home: None },
        EventEmitter::for_channel(tx),
        fake.attach(),
    ));
    Bench { link, events }
}

impl Bench {
    /// The next emitted event, with its name.
    async fn next(&mut self) -> (String, Value) {
        let got = tokio::time::timeout(Duration::from_secs(5), self.events.recv())
            .await
            .expect("an event in time")
            .expect("event channel open");
        (got.event, got.payload)
    }

    /// The data of the next run frame.
    async fn next_frame(&mut self) -> Value {
        let (name, payload) = self.next().await;
        assert_eq!(name, "iris://run-event");
        payload["frame"]["json"].clone()
    }

    async fn quiet(&mut self) {
        let got = tokio::time::timeout(Duration::from_millis(150), self.events.recv()).await;
        assert!(got.is_err(), "nothing should have been emitted, got {:?}", got.map(|e| e.map(|e| e.event)));
    }
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(120)).await;
}

// --- pure ------------------------------------------------------------------------------

#[test]
fn an_attach_answer_is_taken_only_from_a_ready_gateway_on_this_computer() {
    let ok = r#"noise before {"state":"ready","url":"ws://127.0.0.1:55001/api/ws","protocols":["hermes-gateway-v1","ticket.abc"]}"#;
    let grant = parse_attach(ok).expect("ready loopback answer");
    assert_eq!(grant.url, "ws://127.0.0.1:55001/api/ws");
    assert_eq!(grant.protocols.len(), 2);

    let not_ready = r#"{"state":"absent","reason_code":"gateway_not_running","url":null,"protocols":[]}"#;
    assert!(parse_attach(not_ready).unwrap_err().contains("gateway_not_running"));

    let elsewhere = r#"{"state":"ready","url":"ws://10.0.0.5:55001/api/ws","protocols":["hermes-gateway-v1","ticket.abc"]}"#;
    assert!(parse_attach(elsewhere).unwrap_err().contains("not on this computer"));

    let other_protocol = r#"{"state":"ready","url":"ws://127.0.0.1:1/api/ws","protocols":["something-else","ticket.abc"]}"#;
    assert!(parse_attach(other_protocol).is_err());
    assert!(parse_attach("Error: no gateway").is_err());
}

#[test]
fn an_attach_error_never_repeats_the_ticket() {
    let answer = r#"{"state":"starting","url":"ws://127.0.0.1:1/api/ws","protocols":["hermes-gateway-v1","ticket.SECRET"],"ticket":"SECRET"}"#;
    assert!(!parse_attach(answer).unwrap_err().contains("SECRET"));
}

#[test]
fn only_loopback_ws_addresses_are_dialed() {
    assert_eq!(loopback_ws_address("ws://127.0.0.1:8080/api/ws").as_deref(), Some("127.0.0.1:8080"));
    assert_eq!(loopback_ws_address("ws://localhost:9/x").as_deref(), Some("localhost:9"));
    assert_eq!(loopback_ws_address("ws://[::1]:7000/api/ws").as_deref(), Some("[::1]:7000"));
    assert_eq!(loopback_ws_address("wss://127.0.0.1:8080/api/ws"), None);
    assert_eq!(loopback_ws_address("ws://192.168.1.4:8080/api/ws"), None);
    assert_eq!(loopback_ws_address("ws://127.0.0.1/api/ws"), None);
    assert_eq!(loopback_ws_address("http://127.0.0.1:1"), None);
}

#[test]
fn events_are_translated_into_the_frames_the_interface_reads() {
    let frame = |kind: &str, payload: Value| translate_event(kind, &payload);
    assert_eq!(frame("message.start", json!({})).unwrap()["event"], "run.started");
    assert_eq!(frame("message.delta", json!({ "text": "Hi" })).unwrap(), json!({ "event": "message.delta", "delta": "Hi" }));
    assert!(frame("message.delta", json!({ "text": null })).is_none());
    assert_eq!(frame("reasoning.delta", json!({ "text": "hm" })).unwrap()["event"], "reasoning.delta");
    assert!(frame("thinking.delta", json!({ "text": "(o_o) musing..." })).is_none());

    let started = frame("tool.start", json!({ "tool_id": "t1", "name": "terminal", "context": "echo hi", "args": { "command": "echo hi" } })).unwrap();
    assert_eq!(started, json!({ "event": "tool.started", "tool": "terminal", "tool_call_id": "t1", "preview": "echo hi" }));
    let done = frame("tool.complete", json!({ "tool_id": "t1", "name": "terminal", "is_error": false, "result": "{\"output\":\"hi\"}", "duration_s": 0.5 })).unwrap();
    assert_eq!(done["event"], "tool.completed");
    assert_eq!(done["preview"], "{\"output\":\"hi\"}");
    assert_eq!(done["duration"], 0.5);
    assert_eq!(frame("tool.complete", json!({ "tool_id": "t1", "name": "terminal", "is_error": true })).unwrap()["event"], "tool.failed");

    let sub = frame("subagent.complete", json!({ "subagent_id": "sa-1", "text": "done", "status": "completed" })).unwrap();
    assert_eq!(sub["summary"], "done");

    let approval = frame("approval.request", json!({ "prompt_id": "p1", "execution_generation": 4, "command": "rm x", "choices": ["once", "deny"] })).unwrap();
    assert_eq!(approval["request_id"], "p1");
    assert_eq!(approval["execution_generation"], 4);
    let question = frame("clarify.request", json!({ "prompt_id": "q1", "execution_generation": 4, "question": "Tea?", "choices": ["Tea", "Coffee"], "timeout_s": 90 })).unwrap();
    assert_eq!(question["event"], "clarify.request");
    assert_eq!(question["question"], "Tea?");
    assert_eq!(frame("approval.settled", json!({ "prompt_id": "p1" })).unwrap()["event"], "approval.responded");
    assert!(frame("sessions.changed", json!({})).is_none());
}

#[test]
fn the_end_of_a_turn_becomes_the_matching_run_frame() {
    let completed = terminal_frame(&json!({ "text": "All done", "status": "complete" }), Some(json!({ "output_tokens": 5 })), Some("model-a"), Some("provider-a"));
    assert_eq!(completed["event"], "run.completed");
    assert_eq!(completed["output"], "All done");
    assert_eq!(completed["usage"]["output_tokens"], 5);
    assert_eq!(completed["runtime"]["model"], "model-a");

    assert_eq!(terminal_frame(&json!({ "text": "", "status": "interrupted", "outcome": "cancelled" }), None, None, None)["event"], "run.cancelled");
    let failed = terminal_frame(&json!({ "status": "error", "error": "no credit" }), None, None, None);
    assert_eq!(failed, json!({ "event": "run.failed", "error": "no credit" }));
}

#[test]
fn usage_of_a_turn_is_the_difference_of_session_counters() {
    let before = Counters::from_payload(&json!({ "prompt_tokens": 1000, "completion_tokens": 50, "total_tokens": 1050, "cache_read_tokens": 900 })).unwrap();
    let after = Counters::from_payload(&json!({ "prompt_tokens": 2500, "completion_tokens": 80, "total_tokens": 2580, "cache_read_tokens": 2300 })).unwrap();
    assert_eq!(
        after.since(&before),
        json!({ "input_tokens": 1500, "output_tokens": 30, "total_tokens": 1530, "cache_read_tokens": 1400, "cache_write_tokens": 0 })
    );
    assert!(Counters::from_payload(&json!({ "usage": {} })).is_none());
}

#[test]
fn run_ids_carry_the_admission() {
    assert_eq!(run_id_of("abc"), "adm_abc");
    assert_eq!(admission_of("adm_abc"), Some("abc"));
    assert_eq!(admission_of("run_abc"), None);
    assert_eq!(admission_of("adm_"), None);
}

#[test]
fn a_model_choice_is_read_from_the_request_the_interface_sends() {
    let pick = pick_from_body(&json!({ "provider": "provider-a", "model": " model-a ", "model_options": { "reasoning_effort": "high" } })).unwrap();
    assert_eq!(pick, ModelPick { model: "model-a".into(), provider: Some("provider-a".into()), effort: Some("high".into()) });
    assert!(pick_from_body(&json!({ "model": "  " })).is_none());
    assert!(pick_from_body(&json!({ "provider": "provider-a" })).is_none());
}

fn config(base_url: &str, connection: SessionConnection, profile: Option<&str>) -> IrisConfig {
    let mut cfg = IrisConfig::default();
    cfg.hosts = vec![HostConfig {
        id: "host-local".into(),
        name: "Local".into(),
        base_url: base_url.into(),
        secret_ref: "iris:host:local".into(),
        hermes_home: None,
        gateway_restart_command: None,
        gateway_restart_timeout_secs: None,
        session_connection: connection,
    }];
    cfg.agents = vec![AgentConfig {
        id: "agent-alpha".into(),
        host_id: "host-local".into(),
        profile: profile.map(str::to_string),
        name: "Alpha".into(),
        color: "#000000".into(),
        default_project: None,
    }];
    cfg
}

#[test]
fn only_a_gateway_on_this_computer_gets_a_session_connection() {
    let local = config("http://127.0.0.1:8642", SessionConnection::Auto, Some("work"));
    assert_eq!(
        SessionLinks::target(&local, "agent-alpha"),
        Some(AttachTarget { profile: Some("work".into()), hermes_home: None })
    );
    let root = config("http://localhost:8642", SessionConnection::Auto, Some(" default "));
    assert_eq!(SessionLinks::target(&root, "agent-alpha").unwrap().profile, None);
    assert!(SessionLinks::target(&config("http://127.0.0.1:8642", SessionConnection::Api, None), "agent-alpha").is_none());
    assert!(SessionLinks::target(&config("https://gateway.example:8642", SessionConnection::Auto, None), "agent-alpha").is_none());
    assert!(SessionLinks::target(&local, "agent-missing").is_none());
}

#[test]
fn settings_are_told_how_each_agent_is_connected() {
    let (tx, _rx) = broadcast::channel(8);
    let links = SessionLinks::with_attach(EventEmitter::for_channel(tx), Arc::new(|_| Box::pin(async { Err("unused".to_string()) })));
    let local = links.statuses(&config("http://127.0.0.1:8642", SessionConnection::Auto, None));
    assert_eq!((local[0].mode.as_str(), local[0].state.as_str()), ("session", "idle"));
    let off = links.statuses(&config("http://127.0.0.1:8642", SessionConnection::Api, None));
    assert_eq!((off[0].mode.as_str(), off[0].state.as_str(), off[0].detail.clone()), ("api", "off", None));
    let remote = links.statuses(&config("https://gateway.example", SessionConnection::Auto, None));
    assert_eq!(remote[0].mode, "api");
    assert!(remote[0].detail.as_deref().unwrap().contains("another computer"));
}

#[test]
fn a_session_is_routed_by_the_source_the_gateway_reports() {
    let (tx, _rx) = broadcast::channel(8);
    let links = SessionLinks::with_attach(EventEmitter::for_channel(tx), Arc::new(|_| Box::pin(async { Err("unused".to_string()) })));
    assert_eq!(links.route("agent-alpha", "s1"), None);
    links.note_source("agent-alpha", "s1", Some("local"));
    links.note_source("agent-alpha", "s2", Some("api_server"));
    links.note_source("agent-alpha", "s3", None);
    // A session this connection created reports its creation policy until its first turn.
    links.note_source("agent-alpha", "s4", Some("tui"));
    assert_eq!(links.route("agent-alpha", "s1"), Some(true));
    assert_eq!(links.route("agent-alpha", "s2"), Some(false));
    assert_eq!(links.route("agent-alpha", "s3"), Some(false));
    assert_eq!(links.route("agent-alpha", "s4"), Some(true));
    assert!(is_link_source(Some(" GUI ")));
    for other in ["api_server", "bot_room", "telegram", "cron", "oneshot", "subagent", "desktop", "cli", ""] {
        assert!(!is_link_source(Some(other)), "{other}");
    }
    links.forget_session("agent-alpha", "s1");
    assert_eq!(links.route("agent-alpha", "s1"), None);
}

// --- against the scripted gateway ---------------------------------------------------------

#[tokio::test]
async fn a_turn_streams_once_the_interface_follows_it() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let mut bench = bench(&fake);
    let session = bench.link.create_session(Some("/workspace/demo-app"), Some("Demo"), None).await.expect("create");
    assert_eq!(session, SID);
    let created = &fake.calls("session.create")[0];
    assert_eq!(created["source"], "tui");
    assert_eq!(created["cwd"], "/workspace/demo-app");
    assert_eq!(created["client"]["name"], "iris");

    let (run_id, status) = bench.link.send_turn(SID, "Hello", Vec::new(), None, "sub-1").await.expect("send");
    assert_eq!((run_id.as_str(), status.as_str()), ("adm_a1", "queued"));
    let submitted = &fake.calls("prompt.submit")[0];
    assert_eq!(submitted["text"], "Hello");
    assert_eq!(submitted["submission_id"], "sub-1");
    assert!(submitted.get("attachments").is_none() && submitted.get("model_override").is_none());

    fake.event("session.usage", 1, Some("a1"), json!({ "prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110 }));
    fake.event("message.start", 2, Some("a1"), json!({ "turn_id": "t" }));
    fake.event("message.delta", 3, Some("a1"), json!({ "text": "Hel" }));
    fake.event("thinking.delta", 4, Some("a1"), json!({ "text": "(o_o)" }));
    fake.event("tool.start", 5, Some("a1"), json!({ "tool_id": "t1", "name": "terminal", "context": "echo hi" }));
    settle().await;
    // Nobody follows the run yet: its frames are held, not lost and not shown.
    bench.quiet().await;

    bench.link.subscribe(&run_id, false).await.expect("subscribe");
    assert_eq!(bench.next_frame().await["event"], "run.started");
    assert_eq!(bench.next_frame().await["delta"], "Hel");
    assert_eq!(bench.next_frame().await["event"], "tool.started");

    fake.event("tool.complete", 6, Some("a1"), json!({ "tool_id": "t1", "name": "terminal", "result": "hi" }));
    fake.event("session.usage", 7, Some("a1"), json!({ "prompt_tokens": 350, "completion_tokens": 30, "total_tokens": 380, "provider": "provider-a" }));
    fake.event("message.complete", 8, Some("a1"), json!({ "text": "Hello!", "status": "complete", "usage": { "model": "model-a" } }));
    assert_eq!(bench.next_frame().await["event"], "tool.completed");
    let (_, last) = bench.next().await;
    assert_eq!(last["runId"], "adm_a1");
    assert_eq!(last["frame"]["id"], "8");
    let done = &last["frame"]["json"];
    assert_eq!(done["event"], "run.completed");
    assert_eq!(done["output"], "Hello!");
    assert_eq!(done["usage"]["input_tokens"], 250);
    assert_eq!(done["usage"]["output_tokens"], 20);
    assert_eq!(done["runtime"], json!({ "model": "model-a", "provider": "provider-a" }));

    let polled = bench.link.get_run(&run_id).await.expect("get_run");
    assert_eq!(polled["status"], "completed");
    assert_eq!(polled["output"], "Hello!");
}

#[tokio::test]
async fn the_first_event_of_a_sent_message_can_overtake_its_receipt() {
    let fake = Fake::start(basic(|method, _| {
        (method == "prompt.submit").then(|| {
            Reply::After(
                vec![event("message.start", 1, Some("a1"), json!({})), event("message.delta", 2, Some("a1"), json!({ "text": "Early" }))],
                json!({ "admission_id": "a1", "status": "started" }),
            )
        })
    }))
    .await;
    let mut bench = bench(&fake);
    let (run_id, status) = bench.link.send_turn(SID, "Hello", Vec::new(), None, "sub-1").await.expect("send");
    assert_eq!(status, "started");
    settle().await;
    // It is the turn of the message just sent, so it is not announced as someone else's.
    bench.quiet().await;
    bench.link.subscribe(&run_id, false).await.expect("subscribe");
    assert_eq!(bench.next_frame().await["event"], "run.started");
    assert_eq!(bench.next_frame().await["delta"], "Early");
}

#[tokio::test]
async fn a_turn_the_gateway_starts_by_itself_is_announced_and_streams() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let mut bench = bench(&fake);
    bench.link.watch(Some(SID)).await.expect("watch");
    assert_eq!(fake.calls("session.resume")[0], json!({ "session_id": SID, "omit_messages": true }));

    fake.event(
        "message.start",
        5,
        Some("wake-1"),
        json!({ "display_kind": "async_delegation_complete", "display_text": "Subagent Task Completed: audit", "text": "[RESULT] ..." }),
    );
    let (name, turn) = bench.next().await;
    assert_eq!(name, "iris://session-turn");
    assert_eq!(turn["runId"], "adm_wake-1");
    assert_eq!(turn["sessionId"], SID);
    assert_eq!(turn["origin"], "automation");
    assert_eq!(turn["displayKind"], "async_delegation_complete");
    assert_eq!(turn["displayText"], "Subagent Task Completed: audit");
    assert_eq!(turn["inProgress"], false);

    fake.event("message.delta", 6, Some("wake-1"), json!({ "text": "Carrying on" }));
    settle().await;
    bench.quiet().await;
    bench.link.subscribe("adm_wake-1", false).await.expect("subscribe");
    assert_eq!(bench.next_frame().await["event"], "run.started");
    assert_eq!(bench.next_frame().await["delta"], "Carrying on");

    // A repeated event is not applied twice.
    fake.event("message.delta", 6, Some("wake-1"), json!({ "text": "Carrying on" }));
    fake.event("message.complete", 7, Some("wake-1"), json!({ "text": "Carrying on", "status": "complete" }));
    assert_eq!(bench.next_frame().await["event"], "run.completed");
}

#[tokio::test]
async fn opening_a_session_joins_the_turn_already_running_and_its_open_question() {
    let running = snapshot(json!({
        "running": true,
        "last_sequence": 40,
        "pending": [{ "admission_id": "busy-1", "status": "started", "execution_generation": 7 }],
        "prompts": [{ "kind": "approval", "prompt_id": "p9", "execution_generation": 7, "command": "rm -r build", "description": "delete", "choices": ["once", "deny"] }],
    }));
    let fake = Fake::start(basic(move |method, _| (method == "session.resume").then(|| Reply::Ok(running.clone())))).await;
    let mut bench = bench(&fake);
    bench.link.watch(Some(SID)).await.expect("watch");
    let (name, turn) = bench.next().await;
    assert_eq!(name, "iris://session-turn");
    assert_eq!((turn["runId"].as_str(), turn["origin"].as_str(), turn["inProgress"].as_bool()), (Some("adm_busy-1"), Some("external"), Some(true)));

    bench.link.subscribe("adm_busy-1", false).await.expect("subscribe");
    let approval = bench.next_frame().await;
    assert_eq!(approval["event"], "approval.request");
    assert_eq!(approval["request_id"], "p9");
    assert_eq!(bench.link.get_run("adm_busy-1").await.unwrap()["status"], "waiting_for_approval");

    bench.link.respond("adm_busy-1", "approval", "p9", None, "once").await.expect("approve");
    assert_eq!(
        fake.calls("approval.respond")[0],
        json!({ "session_id": SID, "execution_generation": 7, "prompt_id": "p9", "choice": "once" })
    );

    // Opening it again does not subscribe twice.
    bench.link.watch(Some(SID)).await.expect("watch again");
    assert_eq!(fake.calls("session.resume").len(), 1);
}

#[tokio::test]
async fn a_question_of_the_agent_is_answered_over_the_connection() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let mut bench = bench(&fake);
    let (run_id, _) = bench.link.send_turn(SID, "Hello", Vec::new(), None, "sub-1").await.expect("send");
    bench.link.subscribe(&run_id, false).await.expect("subscribe");
    fake.event("message.start", 1, Some("a1"), json!({}));
    fake.event("clarify.request", 2, Some("a1"), json!({ "kind": "clarify", "prompt_id": "q1", "execution_generation": 3, "question": "Tea or coffee?", "choices": ["Tea", "Coffee"], "timeout_s": 90 }));
    assert_eq!(bench.next_frame().await["event"], "run.started");
    let question = bench.next_frame().await;
    assert_eq!((question["event"].as_str(), question["question"].as_str()), (Some("clarify.request"), Some("Tea or coffee?")));
    bench.link.respond(&run_id, "clarify", "q1", None, "Coffee").await.expect("answer");
    assert_eq!(
        fake.calls("clarify.respond")[0],
        json!({ "session_id": SID, "execution_generation": 3, "prompt_id": "q1", "answer": "Coffee" })
    );
}

#[tokio::test]
async fn the_session_takes_the_model_chosen_in_iris() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&attempts);
    let fake = Fake::start(basic(move |method, _| {
        if method != "session.mutate" {
            return None;
        }
        Some(if counter.fetch_add(1, Ordering::SeqCst) == 0 {
            Reply::Refuse(json!({ "reason": "revision_conflict", "revision": 5, "execution_generation": 9 }))
        } else {
            Reply::Ok(json!({ "operation": "model", "revision": 6, "execution_generation": 9 }))
        })
    }))
    .await;
    let bench = bench(&fake);
    let pick = ModelPick { model: "model-b".into(), provider: Some("provider-b".into()), effort: Some("high".into()) };
    bench.link.send_turn(SID, "Hello", Vec::new(), Some(&pick), "sub-1").await.expect("send");

    let mutations = fake.calls("session.mutate");
    assert_eq!(mutations.len(), 2);
    assert_eq!((mutations[0]["expected_revision"].as_i64(), mutations[0]["expected_generation"].as_i64()), (Some(2), Some(1)));
    assert_eq!((mutations[1]["expected_revision"].as_i64(), mutations[1]["expected_generation"].as_i64()), (Some(5), Some(9)));
    assert_eq!(mutations[1]["payload"], json!({ "model": "model-b", "provider": "provider-b", "reasoning": "high" }));
    assert_ne!(mutations[0]["request_id"], mutations[1]["request_id"]);
    assert!(fake.calls("prompt.submit")[0].get("model_override").is_none());

    // The same choice again changes nothing.
    bench.link.send_turn(SID, "Again", Vec::new(), Some(&pick), "sub-2").await.expect("send");
    assert_eq!(fake.calls("session.mutate").len(), 2);
}

#[tokio::test]
async fn a_message_still_runs_on_the_chosen_model_when_the_session_cannot_be_changed() {
    let fake = Fake::start(basic(|method, _| {
        (method == "session.mutate").then(|| Reply::Refuse(json!({ "reason": "unsupported_control" })))
    }))
    .await;
    let bench = bench(&fake);
    let pick = ModelPick { model: "model-b".into(), provider: None, effort: None };
    bench.link.send_turn(SID, "Hello", Vec::new(), Some(&pick), "sub-1").await.expect("send");
    assert_eq!(fake.calls("prompt.submit")[0]["model_override"], json!({ "model": "model-b" }));
}

#[tokio::test]
async fn pictures_are_handed_to_the_gateway_before_the_message() {
    let fake = Fake::start(basic(|method, _| {
        (method == "image.attach_bytes").then(|| Reply::Ok(json!({ "attached": true, "path": "/cache/images/upload_1.png", "mime": "image/png" })))
    }))
    .await;
    let bench = bench(&fake);
    let image = OutgoingImage { name: "shot.png".into(), mime: "image/png".into(), bytes: vec![1, 2, 3] };
    bench.link.send_turn(SID, "Look", vec![image], None, "sub-1").await.expect("send");
    let staged = &fake.calls("image.attach_bytes")[0];
    assert_eq!((staged["session_id"].as_str(), staged["filename"].as_str(), staged["content_base64"].as_str()), (Some(SID), Some("shot.png"), Some("AQID")));
    assert_eq!(fake.calls("prompt.submit")[0]["attachments"], json!([{ "path": "/cache/images/upload_1.png", "mime": "image/png" }]));
}

#[tokio::test]
async fn stopping_withdraws_a_queued_message_and_interrupts_a_running_turn() {
    let fake = Fake::start(basic(|method, _| (method == "prompt.cancel").then(|| Reply::Ok(json!({ "status": "terminal", "outcome": "cancelled" }))))).await;
    let mut bench = bench(&fake);
    let (run_id, _) = bench.link.send_turn(SID, "Hello", Vec::new(), None, "sub-1").await.expect("send");
    bench.link.subscribe(&run_id, false).await.expect("subscribe");
    bench.link.stop(&run_id).await.expect("stop queued");
    assert_eq!(fake.calls("prompt.cancel")[0], json!({ "session_id": SID, "admission_id": "a1" }));
    assert_eq!(bench.next_frame().await["event"], "run.cancelled");

    let fake = Fake::start(basic(|_, _| None)).await;
    let mut bench = self::bench(&fake);
    let (run_id, _) = bench.link.send_turn(SID, "Hello", Vec::new(), None, "sub-1").await.expect("send");
    bench.link.subscribe(&run_id, false).await.expect("subscribe");
    fake.event("message.start", 1, Some("a1"), json!({}));
    let mut started = event("tool.start", 2, Some("a1"), json!({ "tool_id": "t", "name": "terminal" }));
    started["params"]["execution_generation"] = json!(12);
    let _ = fake.push.send(Push::Frame(started));
    bench.next_frame().await;
    bench.next_frame().await;
    bench.link.stop(&run_id).await.expect("stop running");
    assert_eq!(fake.calls("session.interrupt")[0], json!({ "session_id": SID, "execution_generation": 12 }));
    bench.link.steer(&run_id, "Use the other file").await.expect("steer");
    assert_eq!(fake.calls("session.steer")[0], json!({ "session_id": SID, "execution_generation": 12, "text": "Use the other file" }));
}

#[tokio::test]
async fn a_turn_lost_to_a_gateway_restart_ends_and_frees_the_session() {
    let resumes = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&resumes);
    let fake = Fake::start(basic(move |method, _| {
        if method != "session.resume" {
            return None;
        }
        Some(Reply::Ok(if counter.fetch_add(1, Ordering::SeqCst) == 0 {
            snapshot(json!({}))
        } else {
            snapshot(json!({ "execution_generation": 2, "pending": [{ "admission_id": "a1", "status": "unknown", "execution_generation": 2 }] }))
        }))
    }))
    .await;
    let mut bench = bench(&fake);
    let (run_id, _) = bench.link.send_turn(SID, "Hello", Vec::new(), None, "sub-1").await.expect("send");
    bench.link.subscribe(&run_id, false).await.expect("subscribe");
    fake.event("message.start", 1, Some("a1"), json!({}));
    assert_eq!(bench.next_frame().await["event"], "run.started");

    // The gateway goes away and comes back with the turn lost.
    let _ = fake.push.send(Push::Hangup);
    let interrupted = bench.next_frame().await;
    assert_eq!(interrupted["event"], "run.interrupted");
    assert!(interrupted["error"].as_str().unwrap().contains("restarted"));
    settle().await;
    assert_eq!(
        fake.calls("prompt.resolve_unknown")[0],
        json!({ "session_id": SID, "admission_id": "a1", "execution_generation": 2 })
    );
    assert_eq!(fake.dials.load(Ordering::SeqCst), 2);
    assert_eq!(bench.link.get_run(&run_id).await.unwrap()["status"], "interrupted");
}

#[tokio::test]
async fn after_a_lost_connection_a_run_is_brought_up_to_date() {
    let fake = Fake::start(basic(|method, params| match method {
        "session.events.since" => {
            assert_eq!(params["last_sequence"], 2);
            Some(Reply::Ok(json!({ "events": [
                { "type": "message.delta", "session_id": SID, "seq": 2, "admission_id": "a1", "payload": { "text": "dup" } },
                { "type": "message.delta", "session_id": SID, "seq": 3, "admission_id": "a1", "payload": { "text": " world" } },
            ] })))
        }
        "prompt.receipt" => Some(Reply::Ok(json!({ "admission_id": "a1", "status": "terminal", "outcome": "completed", "result": { "final_response": "Hello world" } }))),
        _ => None,
    }))
    .await;
    let mut bench = bench(&fake);
    let (run_id, _) = bench.link.send_turn(SID, "Hello", Vec::new(), None, "sub-1").await.expect("send");
    bench.link.subscribe(&run_id, false).await.expect("subscribe");
    fake.event("message.start", 1, Some("a1"), json!({}));
    fake.event("message.delta", 2, Some("a1"), json!({ "text": "Hello" }));
    bench.next_frame().await;
    bench.next_frame().await;

    // The interface asks for what it missed (its stream came back after a gap).
    bench.link.subscribe(&run_id, true).await.expect("catch up");
    assert_eq!(bench.next_frame().await["delta"], " world");
    let done = bench.next_frame().await;
    assert_eq!((done["event"].as_str(), done["output"].as_str()), (Some("run.completed"), Some("Hello world")));
    assert_eq!(fake.calls("prompt.receipt").len(), 2);
}

#[tokio::test]
async fn a_gateway_without_the_connection_is_not_asked_again_at_once() {
    let dials = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&dials);
    let attach: AttachFn = Arc::new(move |_| {
        counter.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Err("the gateway is not ready for a session connection (gateway_not_running)".to_string()) })
    });
    let (tx, _rx) = broadcast::channel(8);
    let link = Arc::new(AgentLink::new("agent-alpha", AttachTarget { profile: None, hermes_home: None }, EventEmitter::for_channel(tx), attach));
    let first = link.create_session(None, None, None).await.unwrap_err();
    assert!(matches!(&first, LinkError::Unavailable(reason) if reason.contains("gateway_not_running")));
    assert!(matches!(link.send_turn(SID, "Hello", Vec::new(), None, "s").await, Err(LinkError::Unavailable(_))));
    assert_eq!(dials.load(Ordering::SeqCst), 1);
    assert_eq!(link.status().0, "unavailable");

    // Once the pause is over the agent counts as not yet connected, and the next use asks again.
    link.lock().unavailable = Some((Instant::now() - Duration::from_secs(1), "earlier".to_string()));
    assert_eq!(link.status(), ("idle".to_string(), None));
    assert!(matches!(link.watch(None).await, Err(LinkError::Unavailable(_))));
    assert_eq!(dials.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_gateway_that_offers_no_client_sessions_is_left_to_the_api() {
    let fake = Fake::start(Arc::new(|method, _| match method {
        "runtime.describe" => Reply::Ok(json!({ "capabilities": [], "session_create": { "sources": ["acp"], "parameters": [] } })),
        _ => Reply::Ok(json!({})),
    }))
    .await;
    let bench = bench(&fake);
    assert!(matches!(bench.link.watch(None).await, Err(LinkError::Unavailable(_))));
}

#[tokio::test]
async fn a_question_iris_did_not_offer_to_answer_is_declined() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let bench = bench(&fake);
    bench.link.watch(None).await.expect("connect");
    let _ = fake.push.send(Push::Frame(json!({ "jsonrpc": "2.0", "id": "srq-1", "method": "sudo", "params": { "session_id": SID } })));
    settle().await;
    let answers = fake.calls("<answer>");
    assert_eq!(answers.len(), 1);
    assert_eq!(answers[0]["id"], "srq-1");
    assert_eq!(answers[0]["error"]["code"], -32601);
}

#[tokio::test]
async fn running_sessions_are_read_from_an_open_connection_only() {
    let fake = Fake::start(basic(|method, _| {
        (method == "session.list").then(|| Reply::Ok(json!({ "sessions": [
            { "session_id": "local-a", "running": true }, { "session_id": "local-b", "running": false }, { "session_id": "", "running": true },
        ] })))
    }))
    .await;
    let bench = bench(&fake);
    assert!(bench.link.running_sessions().await.is_empty());
    assert_eq!(fake.dials.load(Ordering::SeqCst), 0);
    bench.link.watch(None).await.expect("connect");
    assert_eq!(bench.link.running_sessions().await, vec!["local-a".to_string()]);
    assert_eq!(fake.calls("session.list")[0], json!({ "scope": "live", "limit": 200 }));
}
