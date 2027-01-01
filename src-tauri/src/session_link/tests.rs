//! Tests of the session connection against a scripted gateway on a loopback port.

use super::*;
use crate::config::{AgentConfig, HostConfig, SessionConnection};
use crate::session_link::ticket_client::{DialGrant, DialWsFuture, MintHttpFuture};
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
    /// The next emitted event, with its name (skips `iris://host-link-ready` lifecycle pings).
    async fn next(&mut self) -> (String, Value) {
        loop {
            let got = tokio::time::timeout(Duration::from_secs(5), self.events.recv())
                .await
                .expect("an event in time")
                .expect("event channel open");
            if got.event == "iris://host-link-ready" {
                continue;
            }
            return (got.event, got.payload);
        }
    }

    /// The data of the next run frame.
    async fn next_frame(&mut self) -> Value {
        let (name, payload) = self.next().await;
        assert_eq!(name, "iris://run-event");
        payload["frame"]["json"].clone()
    }

    async fn quiet(&mut self) {
        let deadline = Instant::now() + Duration::from_millis(150);
        while let Some(rem) = deadline.checked_duration_since(Instant::now()) {
            match tokio::time::timeout(rem, self.events.recv()).await {
                Err(_) => return,
                Ok(Ok(ev)) if ev.event == "iris://host-link-ready" => continue,
                Ok(other) => panic!("nothing should have been emitted, got {:?}", other.map(|e| e.event)),
            }
        }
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
    assert_eq!(frame("message.start", json!({})).unwrap()["event"], "message.start");
    assert_eq!(frame("message.delta", json!({ "text": "Hi" })).unwrap(), json!({ "event": "message.delta", "delta": "Hi" }));
    assert!(frame("message.delta", json!({ "text": null })).is_none());
    assert_eq!(frame("reasoning.delta", json!({ "text": "hm" })).unwrap()["event"], "reasoning.delta");
    assert!(frame("thinking.delta", json!({ "text": "(o_o) musing..." })).is_none());

    let started = frame("tool.start", json!({ "tool_id": "t1", "name": "terminal", "context": "echo hi", "args": { "command": "echo hi" } })).unwrap();
    assert_eq!(started, json!({ "event": "tool.start", "tool": "terminal", "tool_call_id": "t1", "preview": "echo hi" }));
    let done = frame("tool.complete", json!({ "tool_id": "t1", "name": "terminal", "is_error": false, "result": "{\"output\":\"hi\"}", "duration_s": 0.5 })).unwrap();
    assert_eq!(done["event"], "tool.complete");
    assert_eq!(done["is_error"], false);
    assert_eq!(done["preview"], "{\"output\":\"hi\"}");
    assert_eq!(done["duration"], 0.5);
    let failed = frame("tool.complete", json!({ "tool_id": "t1", "name": "terminal", "is_error": true })).unwrap();
    assert_eq!(failed["event"], "tool.complete");
    assert_eq!(failed["is_error"], true);

    let sub = frame("subagent.complete", json!({ "subagent_id": "sa-1", "text": "done", "status": "completed" })).unwrap();
    assert_eq!(sub["summary"], "done");

    let approval = frame("approval.request", json!({ "prompt_id": "p1", "execution_generation": 4, "command": "rm x", "why": "A saved rule nearly covers this.", "choices": ["once", "deny"], "timeout_s": 300 })).unwrap();
    assert_eq!(approval["request_id"], "p1");
    assert_eq!(approval["execution_generation"], 4);
    assert_eq!(approval["timeout_s"], 300.0);
    assert_eq!(approval["why"], "A saved rule nearly covers this.");
    let untimed = frame("approval.request", json!({ "prompt_id": "p2", "command": "rm y" })).unwrap();
    assert!(untimed["timeout_s"].is_null());
    assert!(untimed["why"].is_null());
    let question = frame("clarify.request", json!({ "prompt_id": "q1", "execution_generation": 4, "question": "Tea?", "choices": ["Tea", "Coffee"], "timeout_s": 90 })).unwrap();
    assert_eq!(question["event"], "clarify.request");
    assert_eq!(question["question"], "Tea?");
    assert_eq!(frame("approval.settled", json!({ "prompt_id": "p1" })).unwrap()["event"], "approval.settled");
    assert!(frame("sessions.changed", json!({})).is_none());
}

#[test]
fn the_end_of_a_turn_becomes_the_matching_run_frame() {
    let completed = terminal_frame(&json!({ "text": "All done", "status": "complete" }), Some(json!({ "output_tokens": 5 })), Some("model-a"), Some("provider-a"));
    assert_eq!(completed["event"], "message.complete");
    assert_eq!(completed["status"], "completed");
    assert_eq!(completed["output"], "All done");
    assert_eq!(completed["usage"]["output_tokens"], 5);
    assert_eq!(completed["runtime"]["model"], "model-a");

    let cancelled = terminal_frame(&json!({ "text": "", "status": "interrupted", "outcome": "cancelled" }), None, None, None);
    assert_eq!(cancelled["event"], "message.complete");
    assert_eq!(cancelled["status"], "cancelled");
    let failed = terminal_frame(&json!({ "status": "error", "error": "no credit" }), None, None, None);
    assert_eq!(failed, json!({ "event": "message.complete", "status": "failed", "error": "no credit" }));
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
    assert_eq!(pick, ModelPick { model: "model-a".into(), provider: Some("provider-a".into()), effort: Some("high".into()), fast: None });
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
    // An id no gateway makes is not kept.
    let endless = "s".repeat(100_000);
    links.note_source("agent-alpha", &endless, Some("tui"));
    assert_eq!(links.route("agent-alpha", &endless), None);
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
async fn a_voice_hand_off_is_submitted_as_a_spoken_turn_with_its_exchange() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let bench = bench(&fake);
    bench
        .link
        .send_voice_turn(
            SID,
            "Check the date",
            None,
            "sub-voice",
            VoiceTurn { context: "User: Check the date", correction: false },
        )
        .await
        .expect("send");
    bench.link.send_turn(SID, "Typed", Vec::new(), None, "sub-typed").await.expect("send");

    let submitted = fake.calls("prompt.submit");
    assert_eq!(submitted[0]["text"], "Check the date");
    assert_eq!(submitted[0]["surface"], "voice-live");
    assert_eq!(submitted[0]["voice_context"], "User: Check the date");
    // A typed message carries neither.
    assert!(submitted[1].get("surface").is_none() && submitted[1].get("voice_context").is_none());
}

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
    assert_eq!(bench.next_frame().await["event"], "message.start");
    assert_eq!(bench.next_frame().await["delta"], "Hel");
    assert_eq!(bench.next_frame().await["event"], "tool.start");

    fake.event("tool.complete", 6, Some("a1"), json!({ "tool_id": "t1", "name": "terminal", "result": "hi" }));
    fake.event("session.usage", 7, Some("a1"), json!({ "prompt_tokens": 350, "completion_tokens": 30, "total_tokens": 380, "provider": "provider-a" }));
    fake.event("message.complete", 8, Some("a1"), json!({ "text": "Hello!", "status": "complete", "usage": { "model": "model-a" } }));
    assert_eq!(bench.next_frame().await["event"], "tool.complete");
    let (_, last) = bench.next().await;
    assert_eq!(last["runId"], "adm_a1");
    assert_eq!(last["frame"]["id"], "8");
    let done = &last["frame"]["json"];
    assert_eq!(done["event"], "message.complete");
    assert_eq!(done["status"], "completed");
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
    assert_eq!(bench.next_frame().await["event"], "message.start");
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
    assert_eq!(bench.next_frame().await["event"], "message.start");
    assert_eq!(bench.next_frame().await["delta"], "Carrying on");

    // A repeated event is not applied twice.
    fake.event("message.delta", 6, Some("wake-1"), json!({ "text": "Carrying on" }));
    fake.event("message.complete", 7, Some("wake-1"), json!({ "text": "Carrying on", "status": "complete" }));
    let done = bench.next_frame().await;
    assert_eq!(done["event"], "message.complete");
    assert_eq!(done["status"], "completed");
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
    assert_eq!(bench.next_frame().await["event"], "message.start");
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
    let pick = ModelPick { model: "model-b".into(), provider: Some("provider-b".into()), effort: Some("high".into()), fast: None };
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
async fn speed_changes_are_session_scoped_and_do_not_reselect_the_model() {
    let fake = Fake::start(basic(|method, p| {
        (method == "config.set").then(|| Reply::Ok(json!({
            "key": "service_tier", "scope": "session", "value": p["value"]
        })))
    })).await;
    let bench = bench(&fake);
    for fast in [true, false] {
        let pick = pick_from_body(&json!({"model":"model-a", "provider":"provider-a", "model_options":{"fast":fast}})).unwrap();
        bench.link.set_model(SID, &pick).await.unwrap();
    }
    assert_eq!(fake.calls("config.set"), vec![
        json!({"session_id":SID,"key":"service_tier","value":"priority"}),
        json!({"session_id":SID,"key":"service_tier","value":"normal"}),
    ]);
    assert!(fake.calls("session.mutate").is_empty());
}

#[tokio::test]
async fn unconfirmed_speed_never_sends_a_turn() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let bench = bench(&fake);
    let pick = pick_from_body(&json!({"model":"model-a", "provider":"provider-a", "model_options":{"fast":true}})).unwrap();
    assert!(bench.link.send_turn(SID, "Hello", Vec::new(), Some(&pick), "sub-1").await.is_err());
    assert!(fake.calls("prompt.submit").is_empty());
}

#[tokio::test]
async fn a_message_still_runs_on_the_chosen_model_when_the_session_cannot_be_changed() {
    let fake = Fake::start(basic(|method, _| {
        (method == "session.mutate").then(|| Reply::Refuse(json!({ "reason": "unsupported_control" })))
    }))
    .await;
    let bench = bench(&fake);
    let pick = ModelPick { model: "model-b".into(), provider: None, effort: None, fast: None };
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
    let stopped = bench.next_frame().await;
    assert_eq!(stopped["event"], "message.complete");
    assert_eq!(stopped["status"], "cancelled");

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
    bench.link.steer(&run_id, "Use the other file", false).await.expect("steer");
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
    assert_eq!(bench.next_frame().await["event"], "message.start");

    // The gateway goes away and comes back with the turn lost.
    let _ = fake.push.send(Push::Hangup);
    let interrupted = bench.next_frame().await;
    assert_eq!(interrupted["event"], "message.complete");
    assert_eq!(interrupted["status"], "interrupted");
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
    assert_eq!(
        (done["event"].as_str(), done["status"].as_str(), done["output"].as_str()),
        (Some("message.complete"), Some("completed"), Some("Hello world"))
    );
    assert_eq!(fake.calls("prompt.receipt").len(), 2);
}

#[tokio::test]
async fn a_page_reads_the_events_of_a_run_it_missed_without_disturbing_the_others() {
    let fake = Fake::start(basic(|method, params| {
        (method == "session.events.since").then(|| {
            assert_eq!(params["replay_epoch"], "epoch-1");
            Reply::Ok(if params["last_sequence"] == 1 {
                json!({ "truncated": false, "events": [
                    { "type": "message.delta", "session_id": SID, "seq": 2, "admission_id": "a1", "payload": { "text": "one " } },
                    { "type": "message.delta", "session_id": SID, "seq": 3, "admission_id": "other", "payload": { "text": "not ours" } },
                    { "type": "session.usage", "session_id": SID, "seq": 4, "admission_id": "a1", "payload": {} },
                    { "type": "approval.request", "session_id": SID, "seq": 5, "admission_id": "a1", "payload": { "prompt_id": "p1", "command": "ls build" } },
                ] })
            } else {
                json!({ "truncated": true, "snapshot_required": true, "events": [] })
            })
        })
    }))
    .await;
    let mut bench = bench(&fake);
    let (run_id, _) = bench.link.send_turn(SID, "Hello", Vec::new(), None, "sub-1").await.expect("send");
    bench.link.subscribe(&run_id, false).await.expect("subscribe");
    fake.event("message.start", 1, Some("a1"), json!({}));
    fake.event("message.delta", 2, Some("a1"), json!({ "text": "one " }));
    bench.next_frame().await;
    bench.next_frame().await;

    let missed = bench.link.missed_run_events(&run_id, 1).await.expect("missed events");
    assert!(missed.complete && missed.followed);
    let seen: Vec<_> = missed.frames.iter().map(|f| (f.seq().unwrap(), f.event.as_deref().unwrap())).collect();
    assert_eq!(seen, [(2, "message.delta"), (5, "approval.request")]);

    let gone = bench.link.missed_run_events(&run_id, 0).await.expect("an answer");
    assert!(!gone.complete && gone.frames.is_empty());
    assert!(bench.link.missed_run_events("adm_unknown", 0).await.is_err());

    // Nothing went to the other clients, and the live events go on where they were.
    bench.quiet().await;
    fake.event("message.delta", 6, Some("a1"), json!({ "text": "two" }));
    assert_eq!(bench.next_frame().await["delta"], "two");
}

#[tokio::test]
async fn an_unfinished_turn_that_was_announced_can_be_asked_for_again() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let mut bench = bench(&fake);
    bench.link.watch(Some(SID)).await.expect("watch");
    fake.event("message.start", 1, Some("auto"), json!({ "display_kind": "process_complete", "display_text": "Done" }));
    assert_eq!(bench.next().await.0, "iris://session-turn");
    let turns = bench.link.host.announced_turns();
    assert_eq!(turns.len(), 1);
    assert_eq!((turns[0].run_id.as_str(), turns[0].in_progress), ("adm_auto", true));
    assert_eq!(turns[0].display_text.as_deref(), Some("Done"));

    bench.link.subscribe("adm_auto", false).await.expect("subscribe");
    fake.event("message.complete", 2, Some("auto"), json!({ "text": "ok" }));
    bench.next_frame().await;
    bench.next_frame().await;
    assert!(bench.link.host.announced_turns().is_empty());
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

// --- Phase 1: host-level multiplexing, six client rules, liveness & contract check -----

fn two_agent_local_config() -> IrisConfig {
    IrisConfig {
        hosts: vec![HostConfig {
            id: "host-local".to_string(),
            name: "Local Gateway".to_string(),
            base_url: "http://127.0.0.1:8642".to_string(),
            secret_ref: "iris:host:host-local".to_string(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Auto,
        }],
        agents: vec![
            AgentConfig {
                id: "agent-alpha".to_string(),
                host_id: "host-local".to_string(),
                profile: None,
                name: "Alpha".to_string(),
                color: "#6366f1".to_string(),
                default_project: None,
            },
            AgentConfig {
                id: "agent-beta".to_string(),
                host_id: "host-local".to_string(),
                profile: Some("beta".to_string()),
                name: "Beta".to_string(),
                color: "#10b981".to_string(),
                default_project: None,
            },
        ],
        ..IrisConfig::default()
    }
}

#[tokio::test]
async fn one_host_socket_serves_two_agents_with_profile_routing() {
    let fake = Fake::start(Arc::new(|method, params| {
        let profile = params.get("profile").and_then(Value::as_str);
        match method {
            "runtime.describe" => {
                // Gateway-wide call must never carry `profile`.
                assert!(profile.is_none(), "runtime.describe must not send profile");
                Reply::Ok(json!({
                    "capabilities": ["durable-admission-v1", "event-replay-v1", "local-cli-create-v1", "client-identity-v1"],
                    "session_create": { "sources": ["cli", "tui"], "parameters": ["cwd", "title", "client", "model", "provider", "reasoning", "request_id", "source"] },
                }))
            }
            "session.create" => {
                let sid = if profile == Some("beta") { "sid-beta" } else { "sid-alpha" };
                Reply::Ok(snapshot(json!({ "session_id": sid, "stored_session_id": sid })))
            }
            "prompt.submit" => {
                let adm = if profile == Some("beta") { "adm-beta" } else { "adm-alpha" };
                Reply::Ok(json!({ "admission_id": adm, "status": "started" }))
            }
            "session.list" => {
                let sid = if profile == Some("beta") { "sid-beta" } else { "sid-alpha" };
                Reply::Ok(json!({ "sessions": [{ "session_id": sid, "running": true }] }))
            }
            _ => Reply::Ok(json!({})),
        }
    }))
    .await;

    let (tx, mut events) = broadcast::channel(256);
    let links = SessionLinks::with_attach(EventEmitter::for_channel(tx), fake.attach());
    let cfg = two_agent_local_config();

    let alpha = links.link(&cfg, "agent-alpha").expect("alpha link");
    let beta = links.link(&cfg, "agent-beta").expect("beta link");

    let sid_a = alpha.create_session(None, Some("Alpha chat"), None).await.expect("alpha create");
    let sid_b = beta.create_session(None, Some("Beta chat"), None).await.expect("beta create");
    assert_eq!(sid_a, "sid-alpha");
    assert_eq!(sid_b, "sid-beta");

    // Only ONE WebSocket connection was dialed for both agents on the same host.
    assert_eq!(fake.dials.load(Ordering::SeqCst), 1);

    // `client.capabilities({ server_requests: true })` was advertised on dial.
    assert!(fake.calls("client.capabilities").iter().any(|p| p.get("server_requests") == Some(&json!(true))));

    // `session.create` omitted `profile` for root agent and sent `"beta"` for named profile.
    let creates = fake.calls("session.create");
    assert_eq!(creates[0].get("profile"), None);
    assert_eq!(creates[1].get("profile").and_then(Value::as_str), Some("beta"));

    // Send a turn on each agent over the single socket and route profile-less outbound events.
    let (run_a, _) = alpha.send_turn(&sid_a, "Hi alpha", Vec::new(), None, "sub-a").await.expect("send alpha");
    let (run_b, _) = beta.send_turn(&sid_b, "Hi beta", Vec::new(), None, "sub-b").await.expect("send beta");
    alpha.subscribe(&run_a, false).await.expect("sub alpha");
    beta.subscribe(&run_b, false).await.expect("sub beta");

    // Outbound events carry `session_id` with NO `profile` field (as observed in Phase 0 Proof A).
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0", "method": "event",
        "params": { "type": "message.delta", "session_id": "sid-alpha", "seq": 1, "admission_id": "adm-alpha", "payload": { "text": "from-alpha" } }
    })));
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0", "method": "event",
        "params": { "type": "message.delta", "session_id": "sid-beta", "seq": 1, "admission_id": "adm-beta", "payload": { "text": "from-beta" } }
    })));

    async fn next_run_ev(rx: &mut broadcast::Receiver<WebEvent>) -> WebEvent {
        loop {
            let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            if ev.event == "iris://run-event" {
                return ev;
            }
        }
    }
    let ev1 = next_run_ev(&mut events).await;
    let ev2 = next_run_ev(&mut events).await;
    assert_eq!(ev1.payload["agentId"], "agent-alpha");
    assert_eq!(ev1.payload["frame"]["json"]["delta"], "from-alpha");
    assert_eq!(ev2.payload["agentId"], "agent-beta");
    assert_eq!(ev2.payload["frame"]["json"]["delta"], "from-beta");

    // Running sessions are collected per profile over the single shared socket.
    let mut running = links.running_session_keys().await;
    running.sort();
    assert_eq!(running, vec!["agent-alpha:sid-alpha".to_string(), "agent-beta:sid-beta".to_string()]);
    assert_eq!(fake.dials.load(Ordering::SeqCst), 1);

    // Status reports both agents on the host as connected.
    let statuses = links.statuses(&cfg);
    assert_eq!(statuses.len(), 2);
    assert!(statuses.iter().all(|s| s.host_id == "host-local" && s.state == "connected" && s.mode == "session" && !s.refused));
}

struct MockTicketDialer {
    url: String,
    probe_ok: bool,
    refuse_with: Option<String>,
    attach_runs: Arc<AtomicUsize>,
    ticket_mints: Arc<AtomicUsize>,
}

impl ticket_client::HostDialer for MockTicketDialer {
    fn dial_ws(&self) -> ticket_client::DialWsFuture {
        let url = self.url.clone();
        let probe_ok = self.probe_ok;
        let refuse_with = self.refuse_with.clone();
        let attach_runs = Arc::clone(&self.attach_runs);
        let ticket_mints = Arc::clone(&self.ticket_mints);
        Box::pin(async move {
            if let Some(reason) = refuse_with {
                return Err(ticket_client::DialError::Refused(reason));
            }
            // Only the first dial runs `attach`; reconnects mint from the open channel.
            if attach_runs.load(Ordering::SeqCst) == 0 {
                attach_runs.fetch_add(1, Ordering::SeqCst);
            }
            let n = ticket_mints.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(ticket_client::DialGrant {
                url,
                protocols: vec![PROTOCOL.to_string(), format!("hermes-gateway-ticket.t-{n}")],
                transport: ticket_client::NativeTransportKind::LocalLoopback,
                api_origin: Some("http://127.0.0.1:54405".to_string()),
                instance_id: Some("inst-1".to_string()),
                code_sha: None,
                probe_succeeded: probe_ok,
                multiplexed: true,
            })
        })
    }

    fn mint_http(&self, _profile: Option<String>) -> ticket_client::MintHttpFuture {
        let ticket_mints = Arc::clone(&self.ticket_mints);
        Box::pin(async move {
            let n = ticket_mints.fetch_add(1, Ordering::SeqCst) + 1;
            Ok(ticket_client::HttpTicketGrant::gateway_ticket(
                "http://127.0.0.1:54405".to_string(),
                format!("http-{n}"),
                30,
            ))
        })
    }

    fn probe_succeeded(&self) -> bool {
        self.probe_ok
    }

    fn invalidate_channel(&self) {}
}

#[tokio::test]
async fn reconnect_mints_fresh_ticket_from_open_channel_without_reattaching() {
    let fake = Fake::start(basic(|method, _| {
        (method == "prompt.receipt").then(|| {
            Reply::Ok(json!({
                "admission_id": "a1", "status": "terminal", "outcome": "completed",
                "result": { "final_response": "Recovered reply" }
            }))
        })
    }))
    .await;

    let attach_runs = Arc::new(AtomicUsize::new(0));
    let ticket_mints = Arc::new(AtomicUsize::new(0));
    let dialer = Arc::new(MockTicketDialer {
        url: fake.url.clone(),
        probe_ok: true,
        refuse_with: None,
        attach_runs: Arc::clone(&attach_runs),
        ticket_mints: Arc::clone(&ticket_mints),
    });

    let (tx, mut events) = broadcast::channel(64);
    let host = Arc::new(HostLink::new("host-local", None, EventEmitter::for_channel(tx), dialer));
    host.set_contract_override(None);
    let link = Arc::new(AgentLink::over_host("agent-alpha", None, Arc::clone(&host)));

    let (run_id, _) = link.send_turn(SID, "Hello", Vec::new(), None, "sub-1").await.expect("send");
    link.subscribe(&run_id, false).await.expect("subscribe");
    fake.event("message.start", 1, Some("a1"), json!({}));
    let started = loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), events.recv()).await.unwrap().unwrap();
        if ev.event == "iris://run-event" {
            break ev;
        }
    };
    assert_eq!(started.payload["frame"]["json"]["event"], "message.start");
    assert_eq!(attach_runs.load(Ordering::SeqCst), 1);
    assert_eq!(ticket_mints.load(Ordering::SeqCst), 1);

    // Drop the socket mid-turn: reconnect mints a second ticket without running `attach` again.
    let _ = fake.push.send(Push::Hangup);
    let done = loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), events.recv()).await.unwrap().unwrap();
        if ev.event == "iris://run-event" {
            break ev;
        }
    };
    assert_eq!(done.payload["frame"]["json"]["event"], "message.complete");
    assert_eq!(done.payload["frame"]["json"]["status"], "completed");
    assert_eq!(done.payload["frame"]["json"]["output"], "Recovered reply");
    assert_eq!(attach_runs.load(Ordering::SeqCst), 1);
    assert_eq!(ticket_mints.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn once_probe_succeeds_refusal_never_falls_back_to_api() {
    let dialer = Arc::new(MockTicketDialer {
        url: "ws://127.0.0.1:1/api/ws".to_string(),
        probe_ok: true,
        refuse_with: Some("Gateway draining (update_paused)".to_string()),
        attach_runs: Arc::new(AtomicUsize::new(0)),
        ticket_mints: Arc::new(AtomicUsize::new(0)),
    });
    let (tx, _rx) = broadcast::channel(8);
    let factory: HostDialerFactory = Arc::new(move |_, _| Arc::clone(&dialer) as Arc<dyn HostDialer>);
    let links = SessionLinks::with_dialer_factory(EventEmitter::for_channel(tx), factory);
    let cfg = two_agent_local_config();

    let alpha = links.link(&cfg, "agent-alpha").expect("alpha");
    let err = alpha.create_session(None, None, None).await.unwrap_err();
    assert!(matches!(err, LinkError::Refused { ref reason, .. } if reason.contains("update_paused")));

    let statuses = links.statuses(&cfg);
    assert_eq!(statuses[0].mode, "session");
    assert_eq!(statuses[0].state, "refused");
    assert!(statuses[0].refused);
    assert_eq!(statuses[0].detail.as_deref(), Some("Gateway draining (update_paused)"));
}

#[test]
fn ticket_client_parsers_enforce_six_rules_and_ticket_secrecy() {
    use ticket_client::*;

    // Probe parsing
    let ok_probe = r#"{"protocol":1,"purposes":["native-http","interactive"],"windows_service_session":true}"#;
    assert_eq!(
        parse_probe(ok_probe, Some(0)),
        ProbeOutcome::Supported(TicketsProbe {
            protocol: 1,
            purposes: vec!["native-http".into(), "interactive".into()],
            windows_service_session: true,
        })
    );
    assert!(matches!(parse_probe("", Some(2)), ProbeOutcome::Unsupported(_)));
    assert!(matches!(parse_probe("", None), ProbeOutcome::Indeterminate(_)));
    assert!(matches!(parse_probe("", Some(137)), ProbeOutcome::Indeterminate(_)));
    assert!(matches!(
        parse_probe(r#"{"protocol":1,"purposes":["native-http"]}"#, Some(0)),
        ProbeOutcome::Unsupported(_)
    ));

    // Loopback API origin validation
    assert_eq!(validate_loopback_api_origin("http://127.0.0.1:54405"), Some("http://127.0.0.1:54405".into()));
    assert_eq!(validate_loopback_api_origin("http://[::1]:54405/"), Some("http://[::1]:54405".into()));
    assert_eq!(ws_url_from_api_origin("http://127.0.0.1:54405"), Some("ws://127.0.0.1:54405/api/ws".into()));
    assert_eq!(validate_loopback_api_origin("http://10.0.0.4:54405"), None);
    assert_eq!(validate_loopback_api_origin("http://127.0.0.1:54405/extra"), None);
    assert_eq!(validate_loopback_api_origin("http://user:pass@127.0.0.1:54405"), None);

    // Attach verdict: ready & restart_wait accepted, secret never repeated
    let ready = r#"{"state":"ready","endpoint":{"api_origin":"http://127.0.0.1:54405","profile_id":"/h","instance_id":"i1","runtime_protocol":1,"capabilities":["session-authority-v1"],"code_sha":"abc"}}"#;
    assert!(matches!(parse_attach_verdict(ready), Ok(AttachVerdict::Ready { restart_wait: false, .. })));

    let drain_wait = r#"{"state":"draining","reason_code":"restart_wait","endpoint":{"api_origin":"http://127.0.0.1:54405","profile_id":"/h","instance_id":"i1","runtime_protocol":1,"capabilities":["session-authority-v1"]}}"#;
    assert!(matches!(parse_attach_verdict(drain_wait), Ok(AttachVerdict::Ready { restart_wait: true, .. })));

    let refused = r#"{"state":"inaccessible","reason_code":"gateway_other_session","ticket":"SUPER_SECRET_TICKET"}"#;
    let verdict = parse_attach_verdict(refused).expect("verdict");
    match verdict {
        AttachVerdict::Refused { message, .. } => {
            assert!(message.contains("gateway_other_session"));
            assert!(!message.contains("SUPER_SECRET_TICKET"));
        }
        other => panic!("expected Refused, got {other:?}"),
    }

    // Serve hello & ticket reply
    let hello = r#"{"type":"hello","protocol":1,"endpoint":{"api_origin":"http://127.0.0.1:54405","profile_id":"/h","instance_id":"i1","runtime_protocol":1,"capabilities":["session-authority-v1"]}}"#;
    assert!(matches!(parse_serve_hello(hello), Ok(HelloVerdict::Ready(_))));
    let err_hello = r#"{"type":"error","error":{"code":"absent","reason_code":null,"message":"gateway absent"}}"#;
    assert!(matches!(parse_serve_hello(err_hello), Ok(HelloVerdict::Error { code, .. }) if code == "absent"));

    let ok_ticket = r#"{"id":7,"ok":true,"ticket":"t-secret","expires_in":30}"#;
    assert!(matches!(parse_ticket_reply(ok_ticket, 7), Ok(TicketReply::Ok { expires_in: 30, .. })));
    assert!(parse_ticket_reply(ok_ticket, 8).is_err());

    let err_ticket = r#"{"id":7,"ok":false,"error":{"code":"profile_not_served","message":"not served"}}"#;
    assert!(matches!(parse_ticket_reply(err_ticket, 7), Ok(TicketReply::Error { code, .. }) if code == "profile_not_served"));

    // Owner recovery budget: max 3 per 60s
    let mut budget = OwnerRecoveryBudget::default();
    let t0 = Instant::now();
    assert!(budget.claim(t0));
    assert!(budget.claim(t0 + Duration::from_secs(5)));
    assert!(budget.claim(t0 + Duration::from_secs(10)));
    assert!(!budget.claim(t0 + Duration::from_secs(20)));
    assert!(budget.claim(t0 + Duration::from_secs(61)));
}

#[test]
fn liveness_and_backoff_policies_match_hermes_rules() {
    // Idle socket closes immediately on 1st probe failure; busy socket defers 1st and closes on 2nd.
    assert!(decide_liveness_force_close(0, 1));
    assert!(!decide_liveness_force_close(1, 1));
    assert!(decide_liveness_force_close(1, 2));

    // Exponential backoff with full jitter respects ceiling and cap.
    assert_eq!(reconnect_backoff_ms(0, 300, 15_000, 0.5), 150);
    assert_eq!(reconnect_backoff_ms(1, 300, 15_000, 0.5), 300);
    assert_eq!(reconnect_backoff_ms(10, 300, 15_000, 0.999_999), 15_000);
    assert_eq!(reconnect_backoff_ms(0, 300, 15_000, 0.0), 0);
}

#[tokio::test]
async fn contract_drift_check_surfaces_named_warning_in_settings() {
    let describe = json!({
        "capabilities": ["durable-admission-v1", "event-replay-v1", "local-cli-create-v1", "client-identity-v1"],
        "session_create": { "sources": ["cli", "tui"], "parameters": ["cwd", "model", "provider", "request_id", "source", "title", "client", "reasoning"] },
    });

    // Missing capability in runtime.describe produces a named warning.
    let old_describe = json!({
        "capabilities": ["durable-admission-v1"],
        "session_create": { "sources": ["tui"], "parameters": ["cwd", "model", "provider", "request_id", "source"] },
    });
    let report = gateway_contract::check_contract(&old_describe, None);
    assert!(!report.ok);
    assert!(report.summary.as_deref().unwrap().contains("event-replay-v1"));

    // Deliberately wrong contract version surfaces a named warning through HostLink -> Settings.
    let bad_openrpc = json!({
        "openrpc": "1.3.2",
        "info": { "title": "Hermes", "version": "99" },
        "methods": [],
        "x-canonical-methods": [],
        "components": { "schemas": {} }
    })
    .to_string();
    let drift = gateway_contract::check_contract(&describe, Some(&bad_openrpc));
    assert!(!drift.ok);
    assert_eq!(drift.installed_version.as_deref(), Some("99"));
    assert!(drift.summary.as_deref().unwrap().contains("v1"));
    assert!(drift.summary.as_deref().unwrap().contains("v99"));
    assert!(drift.summary.as_deref().unwrap().contains("session.mutate"));

    // End-to-end through a connected HostLink -> SessionLinks::statuses.
    let fake = Fake::start(basic(|_, _| None)).await;
    let (tx, _rx) = broadcast::channel(16);
    let links = SessionLinks::with_attach(EventEmitter::for_channel(tx), fake.attach());
    let cfg = two_agent_local_config();
    let host = links.host_link(&cfg, "host-local").expect("host link");
    host.set_contract_override(Some(bad_openrpc));
    host.ensure_connected().await.expect("connect");

    let statuses = links.statuses(&cfg);
    assert_eq!(statuses.len(), 2);
    for st in &statuses {
        assert_eq!(st.state, "connected");
        let warn = st.contract_warning.as_deref().expect("named contract warning");
        assert!(warn.contains("v99"));
    }
}

// --- Phase 2: mid-flight turn rebuild, global push events, native-http + ETag 304 -----

#[tokio::test]
async fn opening_a_session_mid_flight_rebuilds_streamed_text_and_falls_back_to_inflight() {
    // Case A: event ring holds earlier deltas + tool activity -> replayed on attach.
    let running_with_ring = snapshot(json!({
        "running": true,
        "last_sequence": 12,
        "pending": [{ "admission_id": "busy-ring", "status": "started", "execution_generation": 3 }],
        "inflight": { "user": "Run checks", "assistant": "Part 1 Part 2" },
    }));
    let fake_a = Fake::start(basic(move |method, params| match method {
        "session.resume" => Some(Reply::Ok(running_with_ring.clone())),
        "session.events.since" => {
            assert_eq!(params["last_sequence"], 0);
            Some(Reply::Ok(json!({
                "events": [
                    { "type": "message.start", "session_id": SID, "seq": 10, "admission_id": "busy-ring", "payload": {} },
                    { "type": "message.delta", "session_id": SID, "seq": 11, "admission_id": "busy-ring", "payload": { "text": "Part 1 " } },
                    { "type": "tool.start", "session_id": SID, "seq": 12, "admission_id": "busy-ring", "payload": { "tool_id": "t9", "name": "terminal", "context": "cargo test" } },
                ]
            })))
        }
        _ => None,
    }))
    .await;
    let mut bench_a = bench(&fake_a);
    bench_a.link.watch(Some(SID)).await.expect("watch mid-flight");
    let (name, turn) = bench_a.next().await;
    assert_eq!(name, "iris://session-turn");
    assert_eq!(turn["runId"], "adm_busy-ring");
    assert_eq!(turn["inProgress"], true);
    assert_eq!(turn["text"], "Run checks");

    bench_a.link.subscribe("adm_busy-ring", false).await.expect("subscribe");
    assert_eq!(bench_a.next_frame().await["event"], "message.start");
    assert_eq!(bench_a.next_frame().await["delta"], "Part 1 ");
    let tool = bench_a.next_frame().await;
    assert_eq!(tool["event"], "tool.start");
    assert_eq!(tool["tool"], "terminal");

    // Case B: ring truncated (no message.delta returned) -> falls back to snapshot.inflight.assistant.
    let running_truncated = snapshot(json!({
        "running": true,
        "last_sequence": 500,
        "pending": [{ "admission_id": "busy-trunc", "status": "started", "execution_generation": 4 }],
        "inflight": { "user": "Long job", "assistant": "Accumulated partial answer" },
    }));
    let fake_b = Fake::start(basic(move |method, _| match method {
        "session.resume" => Some(Reply::Ok(running_truncated.clone())),
        "session.events.since" => Some(Reply::Ok(json!({ "events": [] }))),
        _ => None,
    }))
    .await;
    let mut bench_b = bench(&fake_b);
    bench_b.link.watch(Some(SID)).await.expect("watch truncated");
    let (name_b, turn_b) = bench_b.next().await;
    assert_eq!(name_b, "iris://session-turn");
    assert_eq!(turn_b["runId"], "adm_busy-trunc");

    bench_b.link.subscribe("adm_busy-trunc", false).await.expect("subscribe");
    let hydrated = bench_b.next_frame().await;
    assert_eq!(hydrated["event"], "message.delta");
    assert_eq!(hydrated["delta"], "Accumulated partial answer");
}

#[tokio::test]
async fn global_gateway_push_events_emit_iris_events_for_sessions_and_crons() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let (tx, mut events) = broadcast::channel(64);
    let links = SessionLinks::with_attach(EventEmitter::for_channel(tx), fake.attach());
    let cfg = two_agent_local_config();
    let host = links.host_link(&cfg, "host-local").expect("host link");
    host.ensure_connected().await.expect("connect");

    let ready = tokio::time::timeout(Duration::from_secs(5), events.recv())
        .await
        .expect("ready event")
        .expect("channel open");
    assert_eq!(ready.event, "iris://host-link-ready");
    assert_eq!(ready.payload["hostId"], "host-local");

    // Gateway pushes session list mutation and cron mutation notifications.
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0",
        "method": "event",
        "params": { "type": "sessions.changed", "payload": { "session_id": "s-42", "reason": "title" } }
    })));
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0",
        "method": "event",
        "params": { "type": "cron.changed", "payload": { "job_id": "j-1" } }
    })));

    let ev_sessions = tokio::time::timeout(Duration::from_secs(5), events.recv())
        .await
        .expect("sessions-changed")
        .expect("channel open");
    assert_eq!(ev_sessions.event, "iris://sessions-changed");
    assert_eq!(ev_sessions.payload["hostId"], "host-local");
    assert_eq!(ev_sessions.payload["sessionId"], "s-42");

    let ev_cron = tokio::time::timeout(Duration::from_secs(5), events.recv())
        .await
        .expect("cron-changed")
        .expect("channel open");
    assert_eq!(ev_cron.event, "iris://cron-changed");
    assert_eq!(ev_cron.payload["hostId"], "host-local");
}

#[tokio::test]
async fn native_http_uses_single_use_ticket_omits_origin_caches_etag_304_and_retries_401() {
    use axum::extract::State as AxumState;
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::get;
    use axum::Router;

    #[derive(Clone)]
    struct StubState {
        hits: Arc<AtomicUsize>,
        fail_next_401: Arc<AtomicBool>,
    }

    async fn sessions_handler(
        AxumState(st): AxumState<StubState>,
        headers: HeaderMap,
    ) -> impl IntoResponse {
        // Must send single-use gateway ticket and MUST NOT send an Origin header.
        let ticket = headers
            .get("x-hermes-gateway-ticket")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(!ticket.is_empty(), "expected X-Hermes-Gateway-Ticket header");
        assert!(
            headers.get("origin").is_none(),
            "native-http must never send an Origin header"
        );
        st.hits.fetch_add(1, Ordering::SeqCst);
        if st.fail_next_401.swap(false, Ordering::SeqCst) {
            return (StatusCode::UNAUTHORIZED, HeaderMap::new(), r#"{"detail":"expired"}"#.to_string());
        }
        if headers.get("if-none-match").and_then(|v| v.to_str().ok()) == Some("\"rev-1\"") {
            let mut out_headers = HeaderMap::new();
            out_headers.insert("etag", "\"rev-1\"".parse().unwrap());
            return (StatusCode::NOT_MODIFIED, out_headers, String::new());
        }
        let mut out_headers = HeaderMap::new();
        out_headers.insert("etag", "\"rev-1\"".parse().unwrap());
        (
            StatusCode::OK,
            out_headers,
            r#"{"sessions":[{"id":"local-1","title":"Cached chat"}],"total":1}"#.to_string(),
        )
    }

    let hits = Arc::new(AtomicUsize::new(0));
    let fail_next_401 = Arc::new(AtomicBool::new(false));
    let app = Router::new()
        .route("/api/sessions", get(sessions_handler))
        .with_state(StubState {
            hits: Arc::clone(&hits),
            fail_next_401: Arc::clone(&fail_next_401),
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let origin = format!("http://{}", listener.local_addr().expect("addr"));
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    struct HttpStubDialer {
        origin: String,
        mints: Arc<AtomicUsize>,
        invalidations: Arc<AtomicUsize>,
    }

    impl ticket_client::HostDialer for HttpStubDialer {
        fn dial_ws(&self) -> ticket_client::DialWsFuture {
            Box::pin(async { Err(ticket_client::DialError::Unsupported("unused".into())) })
        }
        fn mint_http(&self, _profile: Option<String>) -> ticket_client::MintHttpFuture {
            let origin = self.origin.clone();
            let mints = Arc::clone(&self.mints);
            Box::pin(async move {
                let n = mints.fetch_add(1, Ordering::SeqCst) + 1;
                Ok(ticket_client::HttpTicketGrant::gateway_ticket(
                    origin,
                    format!("t-{n}"),
                    30,
                ))
            })
        }
        fn probe_succeeded(&self) -> bool {
            true
        }
        fn invalidate_channel(&self) {
            self.invalidations.fetch_add(1, Ordering::SeqCst);
        }
    }

    let mints = Arc::new(AtomicUsize::new(0));
    let invalidations = Arc::new(AtomicUsize::new(0));
    let dialer = Arc::new(HttpStubDialer {
        origin,
        mints: Arc::clone(&mints),
        invalidations: Arc::clone(&invalidations),
    });
    let (tx, _rx) = broadcast::channel(8);
    let host = Arc::new(HostLink::new("host-local", None, EventEmitter::for_channel(tx), dialer));

    let http = reqwest::Client::new();
    let timeout = Duration::from_secs(5);

    // Call 1: 200 OK with ETag stored in cache.
    let r1 = host
        .native_http_get_cached(&http, "/api/sessions?archived=include", None, timeout)
        .await
        .expect("first GET");
    assert_eq!(r1["sessions"][0]["title"], "Cached chat");
    assert_eq!(mints.load(Ordering::SeqCst), 1);

    // Call 2: sends If-None-Match -> server returns 304 -> cached JSON returned transparently.
    let r2 = host
        .native_http_get_cached(&http, "/api/sessions?archived=include", None, timeout)
        .await
        .expect("second GET 304");
    assert_eq!(r2["sessions"][0]["title"], "Cached chat");
    assert_eq!(mints.load(Ordering::SeqCst), 2);

    // Call 3: invalidate ETag, inject a single 401 -> invalidates channel, re-mints, succeeds.
    host.invalidate_etag_prefix("/api/sessions");
    fail_next_401.store(true, Ordering::SeqCst);
    let r3 = host
        .native_http_get_cached(&http, "/api/sessions?archived=include", None, timeout)
        .await
        .expect("retry after 401");
    assert_eq!(r3["sessions"][0]["title"], "Cached chat");
    assert_eq!(invalidations.load(Ordering::SeqCst), 1);
    assert_eq!(mints.load(Ordering::SeqCst), 4);
}

#[tokio::test]
async fn unavailable_native_host_never_flips_mode_to_api() {
    use crate::config::{IrisConfig, SessionConnection};

    let mut cfg = IrisConfig::default();
    cfg.hosts = vec![
        HostConfig {
            id: "host-native".to_string(),
            name: "Local Native".to_string(),
            base_url: "http://127.0.0.1:8642".to_string(),
            secret_ref: "iris-host:host-native".to_string(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Auto,
        },
        HostConfig {
            id: "host-legacy".to_string(),
            name: "Local Legacy".to_string(),
            base_url: "http://127.0.0.1:8642".to_string(),
            secret_ref: "iris-host:host-legacy".to_string(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Api,
        },
    ];
    cfg.agents = vec![
        AgentConfig {
            id: "agent-native".to_string(),
            host_id: "host-native".to_string(),
            profile: None,
            name: "Native".to_string(),
            color: "#6366f1".to_string(),
            default_project: None,
        },
        AgentConfig {
            id: "agent-legacy".to_string(),
            host_id: "host-legacy".to_string(),
            profile: None,
            name: "Legacy".to_string(),
            color: "#10b981".to_string(),
            default_project: None,
        },
    ];

    let (tx, _rx) = broadcast::channel(16);
    let links = SessionLinks::with_attach(
        EventEmitter::for_channel(tx),
        Arc::new(|_| Box::pin(async { Err("tickets missing".to_string()) })),
    );

    // Native host fails to open its connection and enters `unavailable` — mode MUST remain `session`.
    let link = links.link(&cfg, "agent-native").expect("native host has a link");
    let err = link
        .send_turn("s-1", "hello", Vec::new(), None, "sub-1")
        .await
        .expect_err("unavailable native host must error, not silently succeed");
    assert!(matches!(err, LinkError::Unavailable(_)));

    assert!(session_uses_link(&cfg, "agent-native"));
    assert!(!session_uses_link(&cfg, "agent-legacy"));
    assert!(links.link(&cfg, "agent-legacy").is_none());

    let statuses = links.statuses(&cfg);
    let native_status = statuses
        .iter()
        .find(|s| s.agent_id == "agent-native")
        .expect("native status");
    assert_eq!(native_status.mode, "session");
    assert_eq!(native_status.state, "unavailable");

    let legacy_status = statuses
        .iter()
        .find(|s| s.agent_id == "agent-legacy")
        .expect("legacy status");
    assert_eq!(legacy_status.mode, "api");
    assert_eq!(legacy_status.state, "off");

    let msg = format_native_unavailable_error("tickets missing");
    assert!(msg.contains("HTTP API (older mode)"));
    assert!(msg.contains("Settings"));
}

#[test]
fn detect_tick_or_wall_wake_catches_both_modern_standby_and_s3_hibernate() {
    let threshold = LATE_TICK_THRESHOLD;
    // Normal 15 s heartbeat tick: neither clock jumped.
    assert!(!detect_tick_or_wall_wake(
        Duration::from_secs(15),
        Duration::from_secs(15),
        threshold,
    ));
    // Modern Standby (S0): monotonic Instant jumped forward across sleep.
    assert!(detect_tick_or_wall_wake(
        Duration::from_secs(600),
        Duration::from_secs(600),
        threshold,
    ));
    // S3 / Hibernate: monotonic Instant paused (15 s) while SystemTime wall clock jumped.
    assert!(detect_tick_or_wall_wake(
        Duration::from_secs(15),
        Duration::from_secs(3600),
        threshold,
    ));
}

#[tokio::test]
async fn sustained_multi_subagent_staggered_completions_stay_bounded_and_clean() {
    let fake = Fake::start(basic(|method, _| {
        if method == "session.resume" {
            return Some(Reply::Ok(snapshot(json!({ "last_sequence": 0 }))));
        }
        None
    }))
    .await;
    let mut b = bench(&fake);
    b.link.watch(Some(SID)).await.expect("watch");

    // Simulate 12 staggered background sub-agent turns finishing over a sustained session.
    let mut seq = 1i64;
    for idx in 1..=12 {
        let adm = format!("subagent-{idx}");
        fake.event(
            "message.start",
            seq,
            Some(&adm),
            json!({
                "display_kind": "automation",
                "display_text": format!("Subagent Task Completed: Worker #{idx}"),
            }),
        );
        seq += 1;
        fake.event(
            "message.delta",
            seq,
            Some(&adm),
            json!({ "delta": format!("Result from worker #{idx}") }),
        );
        seq += 1;
        fake.event(
            "message.complete",
            seq,
            Some(&adm),
            json!({ "outcome": "completed", "final_text": format!("Result from worker #{idx}") }),
        );
        seq += 1;

        let (ev_name, turn) = b.next().await;
        assert_eq!(ev_name, "iris://session-turn");
        assert_eq!(turn["origin"], "automation");
        assert_eq!(
            turn["displayText"],
            format!("Subagent Task Completed: Worker #{idx}")
        );

        let run_id = turn["runId"].as_str().expect("runId").to_string();
        b.link.subscribe(&run_id, false).await.expect("subscribe");

        // Drain start, delta, and terminal message.complete frames.
        let mut saw_complete = false;
        for _ in 0..5 {
            let f = b.next_frame().await;
            if f["event"] == "message.complete" {
                assert_eq!(f["status"], "completed");
                saw_complete = true;
                break;
            }
        }
        assert!(saw_complete, "subagent turn #{idx} must reach message.complete");
    }

    // After all 12 background completions finish (even without a trailing `session.info`),
    // `working_session_count()` must return to 0 and `runs` stays bounded.
    assert_eq!(b.link.host.lock().working_session_count(), 0);
    assert!(b.link.host.lock().runs.len() <= MAX_RUNS);
}

#[tokio::test]
async fn gateway_restart_on_new_port_invalidates_stale_ticket_channel_and_recovers() {
    use std::sync::atomic::AtomicBool;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // Gateway #1 accepts one turn and then hangs up mid-turn; its listener is dropped when replaced.
    let fake1 = Fake::start(basic(|method, _| {
        if method == "prompt.submit" {
            return Some(Reply::Ok(json!({ "admission_id": "lost-mid-turn", "status": "queued" })));
        }
        None
    }))
    .await;

    // Gateway #2 listens on a brand-new loopback port (simulating restart onto a new port/instance)
    // and reports the mid-turn admission as `unknown` on `session.resume` so Iris reconciles and
    // frees the session cleanly.
    let fake2 = Fake::start(basic(|method, _params| match method {
        "session.resume" => Some(Reply::Ok(snapshot(json!({
            "execution_generation": 2,
            "pending": [{ "admission_id": "lost-mid-turn", "status": "unknown", "execution_generation": 2 }]
        })))),
        "prompt.submit" => {
            Some(Reply::Ok(json!({ "admission_id": "after-restart", "status": "queued" })))
        }
        _ => None,
    }))
    .await;

    // Also spin up a fresh HTTP server for Gateway #2 so we can test `native_http` port migration.
    let http_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind http2");
    let http2_addr = http_listener.local_addr().expect("http2 addr");
    let http2_origin = format!("http://{http2_addr}");
    tokio::spawn(async move {
        while let Ok((mut sock, _)) = http_listener.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"ok":true,"status":"healthy"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    // Reserve a guaranteed-closed port for Gateway #1's dead HTTP origin once restarted.
    let closed_sock = TcpListener::bind("127.0.0.1:0").await.expect("ephemeral");
    let closed_port = closed_sock.local_addr().expect("addr").port();
    drop(closed_sock);
    let dead_http_origin = format!("http://127.0.0.1:{closed_port}");
    let dead_ws_url = format!("ws://127.0.0.1:{closed_port}/api/ws");

    let restarted = Arc::new(AtomicBool::new(false));
    let invalidated = Arc::new(AtomicUsize::new(0));

    struct RestartDialer {
        url1: String,
        dead_ws_url: String,
        url2: String,
        dead_http_origin: String,
        http2_origin: String,
        restarted: Arc<AtomicBool>,
        invalidated: Arc<AtomicUsize>,
    }

    impl HostDialer for RestartDialer {
        fn dial_ws(&self) -> DialWsFuture {
            // Before `invalidate_channel()` is called after restart, simulate stale `tickets --serve`
            // still handing out the old dead port; after invalidation, hand out Gateway #2's port!
            let url = if !self.restarted.load(Ordering::SeqCst) {
                self.url1.clone()
            } else if self.invalidated.load(Ordering::SeqCst) == 0 {
                self.dead_ws_url.clone()
            } else {
                self.url2.clone()
            };
            Box::pin(async move {
                Ok(DialGrant {
                    url,
                    protocols: vec![PROTOCOL.to_string(), "hermes-ticket.fresh".to_string()],
                    transport: ticket_client::NativeTransportKind::LocalLoopback,
                    api_origin: None,
                    instance_id: None,
                    code_sha: None,
                    probe_succeeded: true,
                    multiplexed: true,
                })
            })
        }

        fn mint_http(&self, _profile: Option<String>) -> MintHttpFuture {
            let origin = if self.invalidated.load(Ordering::SeqCst) < 2 {
                self.dead_http_origin.clone()
            } else {
                self.http2_origin.clone()
            };
            Box::pin(async move {
                Ok(HttpTicketGrant::gateway_ticket(
                    origin,
                    "http-ticket-restart".to_string(),
                    60,
                ))
            })
        }

        fn probe_succeeded(&self) -> bool {
            true
        }

        fn invalidate_channel(&self) {
            self.invalidated.fetch_add(1, Ordering::SeqCst);
        }
    }

    let (tx, mut rx) = broadcast::channel(256);
    let host = Arc::new(HostLink::new(
        "host-restart",
        None,
        EventEmitter::for_channel(tx),
        Arc::new(RestartDialer {
            url1: fake1.url.clone(),
            dead_ws_url,
            url2: fake2.url.clone(),
            dead_http_origin,
            http2_origin,
            restarted: Arc::clone(&restarted),
            invalidated: Arc::clone(&invalidated),
        }),
    ));
    let link = Arc::new(AgentLink::over_host("agent-alpha", None, Arc::clone(&host)));

    // 1. Send a turn on Gateway #1 and stream a partial delta.
    let (run_id, _) = link
        .send_turn(SID, "Start work", Vec::new(), None, "sub-before")
        .await
        .expect("send before restart");
    link.subscribe(&run_id, false).await.expect("subscribe");
    fake1.event("message.start", 1, Some("lost-mid-turn"), json!({}));
    fake1.event(
        "message.delta",
        2,
        Some("lost-mid-turn"),
        json!({ "delta": "Partial before crash..." }),
    );
    settle().await;

    // 2. Crash Gateway #1 mid-turn and flip `restarted` (first reconnect attempt hits dead port ->
    //    `HostLink::dial` MUST invalidate the stale ticket channel -> next attempt hits Gateway #2!).
    restarted.store(true, Ordering::SeqCst);
    let _ = fake1.push.send(Push::Hangup);

    // Wait until Gateway #2 receives `runtime.describe` and reconciles the lost turn.
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if !fake2.calls("runtime.describe").is_empty() && invalidated.load(Ordering::SeqCst) >= 1 {
            if let Ok(run) = link.get_run(&run_id).await {
                if run["status"] == "interrupted" {
                    break;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    assert!(
        invalidated.load(Ordering::SeqCst) >= 1,
        "stale ticket channel must be invalidated when old port refuses connection"
    );
    assert!(
        !fake2.calls("runtime.describe").is_empty(),
        "HostLink must reconnect to Gateway #2 on the new port"
    );
    let lost_state = link.get_run(&run_id).await.expect("get lost run");
    assert_eq!(lost_state["status"], "interrupted");

    // Verify `host.reconnected` sessions-changed event is emitted once `recover()` finishes.
    let mut saw_reconnected = false;
    let ev_deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < ev_deadline {
        let rem = ev_deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(rem, rx.recv()).await {
            Ok(Ok(ev))
                if ev.event == "iris://sessions-changed"
                    && ev.payload["type"] == "host.reconnected" =>
            {
                saw_reconnected = true;
                break;
            }
            Ok(Ok(_)) => continue,
            _ => break,
        }
    }
    assert!(saw_reconnected, "recover must emit host.reconnected sessions-changed event");

    // 3. Verify `native_http` ALSO invalidates stale channel on connection refused and retries onto Gateway #2.
    let http = reqwest::Client::new();
    let resp = host
        .native_http(
            &http,
            reqwest::Method::GET,
            "/api/status",
            None,
            None,
            None,
            Duration::from_secs(4),
        )
        .await
        .expect("native_http retries on new port after transport error");
    assert_eq!(resp.status, 200);
    assert!(invalidated.load(Ordering::SeqCst) >= 2);

    // 4. Verify a new turn succeeds cleanly on Gateway #2 on the SAME session without restarting Iris.
    let (run2, _) = link
        .send_turn(SID, "After restart", Vec::new(), None, "sub-after")
        .await
        .expect("send after restart");
    assert_eq!(run2, "adm_after-restart");
}

#[tokio::test]
async fn gateway_update_draining_refusal_and_contract_drift_recover_cleanly() {
    let fake_after = Fake::start(basic(|_, _| None)).await;
    let attempts = Arc::new(AtomicUsize::new(0));

    struct UpdatingDialer {
        url: String,
        attempts: Arc<AtomicUsize>,
    }

    impl HostDialer for UpdatingDialer {
        fn dial_ws(&self) -> DialWsFuture {
            let n = self.attempts.fetch_add(1, Ordering::SeqCst);
            let url = self.url.clone();
            Box::pin(async move {
                if n < 2 {
                    return Err(DialError::Refused(
                        "Gateway draining (update_paused)".to_string(),
                    ));
                }
                Ok(DialGrant {
                    url,
                    protocols: vec![PROTOCOL.to_string(), "hermes-ticket.updated".to_string()],
                    transport: ticket_client::NativeTransportKind::LocalLoopback,
                    api_origin: None,
                    instance_id: None,
                    code_sha: None,
                    probe_succeeded: true,
                    multiplexed: true,
                })
            })
        }

        fn mint_http(&self, _profile: Option<String>) -> MintHttpFuture {
            Box::pin(async { Err(DialError::Refused("draining".into())) })
        }

        fn probe_succeeded(&self) -> bool {
            true
        }

        fn invalidate_channel(&self) {}
    }

    let (tx, _rx) = broadcast::channel(64);
    let host = Arc::new(HostLink::new(
        "host-updating",
        None,
        EventEmitter::for_channel(tx),
        Arc::new(UpdatingDialer {
            url: fake_after.url.clone(),
            attempts: Arc::clone(&attempts),
        }),
    ));
    // Simulate a deliberately wrong / newer contract version installed by a Hermes update.
    host.set_contract_override(Some(
        r#"{"info":{"version":"99"},"methods":[]}"#.to_string(),
    ));

    // Attempts 1 & 2: gateway is draining for an update -> explicit refusal (never silent fallback).
    let err1 = host.ensure_connected().await.expect_err("draining refusal");
    assert!(matches!(err1, LinkError::Refused { .. }));
    let (st1, detail1, refused1, _) = host.host_status();
    assert_eq!(st1, "refused");
    assert!(refused1);
    assert!(detail1.unwrap_or_default().contains("update_paused"));

    // Wait past the short refusal coalesce window and retry (attempt 2 still draining).
    tokio::time::sleep(Duration::from_millis(25)).await;
    let _ = host.ensure_connected().await;
    // Wait past the short refusal coalesce window again: attempt 3 succeeds after update completes!
    tokio::time::sleep(Duration::from_millis(25)).await;
    host.ensure_connected()
        .await
        .expect("recovers after update completes");
    let (st2, _, refused2, warning) = host.host_status();
    assert_eq!(st2, "connected");
    assert!(!refused2);
    assert!(
        warning.as_deref().unwrap_or("").contains("v99"),
        "expected contract drift warning mentioning v99, got: {warning:?}"
    );
}

#[test]
fn translate_subagent_event_preserves_all_six_kinds_and_rich_fields() {
    let start = translate_subagent_event(
        "subagent.start",
        &json!({
            "subagent_id": "sub-1",
            "parent_id": "parent-0",
            "child_session_id": "sess-child-1",
            "delegation_id": "del-1",
            "depth": 1,
            "task_count": 2,
            "task_index": 0,
            "goal": "Inspect transport layer",
            "model": "model-alpha",
            "provider": "prov-a",
        }),
    )
    .expect("subagent.start translated");
    assert_eq!(start["event"], "subagent.start");
    assert_eq!(start["subagent_id"], "sub-1");
    assert_eq!(start["model"], "model-alpha");
    assert_eq!(start["provider"], "prov-a");
    assert_eq!(start["child_session_id"], "sess-child-1");
    assert_eq!(start["task_count"], 2);

    let tool = translate_subagent_event(
        "subagent.tool",
        &json!({
            "subagent_id": "sub-1",
            "tool_name": "read_file",
            "tool_preview": "src/lib/runs.ts",
            "tool_count": 4,
            "files_read": ["src/lib/runs.ts"],
        }),
    )
    .expect("subagent.tool translated");
    assert_eq!(tool["event"], "subagent.tool");
    assert_eq!(tool["tool_name"], "read_file");
    assert_eq!(tool["tool_preview"], "src/lib/runs.ts");
    assert_eq!(tool["tool_count"], 4);
    assert_eq!(tool["files_read"][0], "src/lib/runs.ts");

    for kind in [
        "subagent.spawn_requested",
        "subagent.thinking",
        "subagent.progress",
        "subagent.complete",
    ] {
        let ev = translate_subagent_event(
            kind,
            &json!({
                "subagent_id": "sub-1",
                "status": "completed",
                "summary": "All checks passed",
                "input_tokens": 1200,
                "output_tokens": 340,
                "duration_seconds": 4.2,
            }),
        )
        .expect("translated");
        assert_eq!(ev["event"], kind);
        assert_eq!(ev["input_tokens"], 1200);
        assert_eq!(ev["duration_seconds"], 4.2);
    }

    assert!(translate_subagent_event("tool.start", &json!({})).is_none());
}

#[tokio::test]
async fn post_turn_background_subagent_events_emit_without_admission_id() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let mut bench = bench(&fake);
    bench.link.watch(Some(SID)).await.expect("watch");

    // Simulate a background child emitting subagent.tool and subagent.complete AFTER the
    // spawning parent turn finished (execution={}, admission_id absent).
    fake.event(
        "subagent.tool",
        7,
        None,
        json!({
            "subagent_id": "sub-bg-1",
            "model": "model-fast",
            "tool_name": "search_files",
            "tool_preview": "pattern=foo",
            "tool_count": 2
        }),
    );
    fake.event(
        "subagent.complete",
        8,
        None,
        json!({
            "subagent_id": "sub-bg-1",
            "model": "model-fast",
            "status": "completed",
            "summary": "Found 3 matches",
            "duration_seconds": 3.5
        }),
    );

    let (name1, ev1) = bench.next().await;
    assert_eq!(name1, "iris://subagent-event");
    assert_eq!(ev1["sessionId"], SID);
    assert_eq!(ev1["event"]["event"], "subagent.tool");
    assert_eq!(ev1["event"]["subagent_id"], "sub-bg-1");
    assert_eq!(ev1["event"]["model"], "model-fast");
    assert_eq!(ev1["event"]["tool_name"], "search_files");

    let (name2, ev2) = bench.next().await;
    assert_eq!(name2, "iris://subagent-event");
    assert_eq!(ev2["event"]["event"], "subagent.complete");
    assert_eq!(ev2["event"]["summary"], "Found 3 matches");
    assert_eq!(ev2["event"]["duration_seconds"], 3.5);
}

#[tokio::test]
async fn a_context_compaction_is_announced_from_its_start_to_its_end() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let mut bench = bench(&fake);
    bench.link.watch(Some(SID)).await.expect("watch");
    let status = |seq, kind: &str| fake.event("status.update", seq, None, json!({ "kind": kind, "text": "…" }));

    // Succeeds. The start is repeated while it runs, with the time since the first one.
    status(1, "compacting");
    let (name, started) = bench.next().await;
    assert_eq!(name, "iris://session-compaction");
    assert_eq!(started["sessionId"], SID);
    assert_eq!(started["state"], "running");
    // The time runs from the start, which has been handled by now.
    tokio::time::sleep(Duration::from_millis(30)).await;
    status(2, "compacting");
    let repeated = bench.next().await.1;
    assert_eq!(repeated["state"], "running");
    assert!(repeated["elapsedMs"].as_u64().unwrap() >= 30);
    status(3, "compacted");
    assert_eq!(bench.next().await.1["state"], "completed");

    // Nothing runs now, so neither a stray end nor new text announces anything; the next
    // compaction is given up without a report, and the turn simply goes on.
    status(4, "compacted");
    fake.event("message.delta", 5, None, json!({ "text": "Hi" }));
    status(6, "compacting");
    fake.event("message.delta", 7, None, json!({ "text": "Going on" }));
    assert_eq!(bench.next().await.1["state"], "running");
    assert_eq!(bench.next().await.1["state"], "ended");
}

// --- Steering with attachments -----------------------------------------------------------

/// A contract whose `session.steer` parameters hold the given extra properties.
fn steer_contract(extra: Value) -> String {
    let mut properties = json!({
        "session_id": { "type": "string" },
        "execution_generation": { "type": "integer" },
        "text": { "type": "string" },
    });
    if let (Some(into), Some(from)) = (properties.as_object_mut(), extra.as_object()) {
        into.extend(from.clone());
    }
    json!({
        "openrpc": "1.3.2",
        "info": { "title": "Hermes TUI/Desktop gateway", "version": "1" },
        "methods": [{
            "name": "session.steer",
            "params": [{ "name": "params", "schema": { "$ref": "#/components/schemas/SessionCorrectionParams" } }],
        }],
        "components": { "schemas": {
            "SessionCorrectionParams": { "type": "object", "additionalProperties": false, "properties": properties },
        } },
    })
    .to_string()
}

/// A contract whose `session.steer` and `prompt.submit` both declare `voice_aside`, or neither.
fn voice_contract(declared: bool) -> String {
    let properties = if declared { json!({ "voice_aside": { "type": "object" } }) } else { json!({}) };
    json!({
        "openrpc": "1.3.2",
        "info": { "title": "Hermes TUI/Desktop gateway", "version": "1" },
        "methods": [
            { "name": "session.steer", "params": [{ "name": "params", "schema": { "type": "object", "properties": properties } }] },
            { "name": "prompt.submit", "params": [{ "name": "params", "schema": { "$ref": "#/components/schemas/SubmitParams" } }] },
        ],
        "components": { "schemas": { "SubmitParams": { "type": "object", "properties": properties } } },
    })
    .to_string()
}

#[test]
fn the_voice_aside_mark_needs_a_contract_that_declares_it_for_both_methods() {
    assert!(schema_takes_voice_aside(&voice_contract(true)));
    assert!(!schema_takes_voice_aside(&voice_contract(false)));
    // Declared for a steer alone is not enough: a correction can also become a turn.
    assert!(!schema_takes_voice_aside(&steer_contract(json!({ "voice_aside": { "type": "object" } }))));
    assert!(!schema_takes_voice_aside("not json"));
}

#[tokio::test]
async fn a_spoken_correction_is_marked_when_the_gateway_contract_takes_the_mark() {
    for declared in [true, false] {
        let fake = Fake::start(basic(|_, _| None)).await;
        let bench = self::bench(&fake);
        bench.link.host.set_contract_override(Some(voice_contract(declared)));
        let request = VoiceTurn { context: "User: Compare the forecasts", correction: false };
        let (run_id, _) =
            bench.link.send_voice_turn(SID, "Compare the forecasts", None, "sub-1", request).await.expect("send");
        bench.link.steer(&run_id, "Use the other city", true).await.expect("spoken steer");
        bench.link.steer(&run_id, "A typed note", false).await.expect("typed steer");
        let correction = VoiceTurn { context: "User: Use the other city", correction: true };
        bench.link.send_voice_turn(SID, "Use the other city", None, "sub-2", correction).await.expect("send");

        let mark = json!({ "spoken": true, "mode": "live" });
        let expected = declared.then_some(&mark);
        let steers = fake.calls("session.steer");
        assert_eq!(steers[0].get("voice_aside"), expected, "declared: {declared}");
        assert!(steers[1].get("voice_aside").is_none());
        let turns = fake.calls("prompt.submit");
        // An ordinary hand-off is a request the agent answers: it is never marked.
        assert!(turns[0].get("voice_aside").is_none());
        assert_eq!(turns[1].get("voice_aside"), expected, "declared: {declared}");
    }
}

#[test]
fn a_steer_without_chips_is_its_trimmed_text() {
    assert_eq!(steer_text_of(&json!({ "input": "  Use the other file  " })).as_deref(), Ok("Use the other file"));
    assert_eq!(steer_text_of(&json!({ "input": "Look", "items": [] })).as_deref(), Ok("Look"));
    assert_eq!(steer_text_of(&json!({ "input": "   " })), Err("There is nothing to send.".to_string()));
}

#[tokio::test]
async fn a_steers_pictures_are_put_on_the_host_in_the_running_turns_session() {
    let fake = Fake::start(basic(|method, _| {
        (method == "image.attach_bytes")
            .then(|| Reply::Ok(json!({ "attached": true, "path": "/cache/images/upload_7.png", "mime": "image/png" })))
    }))
    .await;
    let bench = self::bench(&fake);
    let (run_id, _) = bench.link.send_turn(SID, "Build the page", Vec::new(), None, "sub-1").await.expect("send");
    bench.link.subscribe(&run_id, false).await.expect("subscribe");
    let picture = OutgoingImage { name: "shot.png".into(), mime: "image/png".into(), bytes: vec![1, 2, 3] };
    let staged = bench.link.stage_steer_images(&run_id, &[picture]).await.expect("staged");
    assert_eq!(staged, vec![("/cache/images/upload_7.png".to_string(), "image/png".to_string())]);
    let sent = &fake.calls("image.attach_bytes")[0];
    assert_eq!(sent["session_id"], SID);
    assert_eq!(sent["filename"], "shot.png");
    assert_eq!(sent["content_base64"], "AQID");
    // Nothing was steered yet: the text naming the picture goes next.
    assert!(fake.calls("session.steer").is_empty());
    // A run the link does not know is refused before anything is sent.
    let unknown = bench.link.stage_steer_images("run-unknown", &[]).await;
    assert!(unknown.is_err());
}

#[tokio::test]
async fn a_steer_sends_text_only_and_a_refused_one_is_reported() {
    let fake = Fake::start(basic(|method, _| match method {
        "session.steer" => Some(Reply::Ok(json!({ "status": "rejected", "text": "Look" }))),
        _ => None,
    }))
    .await;
    let bench = self::bench(&fake);
    let (run_id, _) = bench.link.send_turn(SID, "Hello", Vec::new(), None, "sub-1").await.expect("send");
    bench.link.subscribe(&run_id, false).await.expect("subscribe");
    let refused = bench.link.steer(&run_id, "Look", false).await.expect_err("rejected steer");
    assert_eq!(refused.to_string(), "The turn is not taking a correction right now.");
    // The payload is the contract's: the session, its generation and the text, nothing else.
    let sent = &fake.calls("session.steer")[0];
    let mut fields: Vec<&str> = sent.as_object().expect("params").keys().map(String::as_str).collect();
    fields.sort_unstable();
    assert_eq!(fields, ["execution_generation", "session_id", "text"]);
    assert_eq!(sent["text"], "Look");
}

#[tokio::test]
async fn model_route_status_records_routed_events_and_streams_temporary_model_without_mutating_primary() {
    let fake = Fake::start(basic(|method, _| {
        if method == "session.resume" {
            return Some(Reply::Ok(snapshot(json!({
                "last_sequence": 0,
                "info": {
                    "model": "alpha-large",
                    "provider": "provider-alpha",
                    "reasoning_effort": "high",
                },
            }))));
        }
        None
    }))
    .await;
    let mut b = bench(&fake);
    let (run_id, _) = b
        .link
        .send_turn(SID, "Click through the workflow", Vec::new(), None, "sub-route-1")
        .await
        .expect("send");
    b.link.subscribe(&run_id, false).await.expect("subscribe");

    let adm = "a1";
    fake.event("message.start", 1, Some(adm), json!({}));
    assert_eq!(b.next_frame().await["event"], "message.start");

    // 1. Activate temporary computer_use route (emitted with admission_id).
    fake.event(
        "status.update",
        2,
        Some(adm),
        json!({
            "kind": "model_route",
            "text": "Switched to beta-gui (medium) for computer_use",
            "payload": {
                "kind": "tool_route",
                "route": "computer_use",
                "action": "activated",
                "from": {
                    "provider": "provider-alpha",
                    "model": "alpha-large",
                    "reasoning_effort": "high"
                },
                "to": {
                    "provider": "provider-beta",
                    "model": "beta-gui",
                    "reasoning_effort": "medium"
                },
                "reason": "computer_use"
            }
        }),
    );

    let activated_frame = b.next_frame().await;
    assert_eq!(activated_frame["event"], "model.route");
    assert_eq!(activated_frame["route"], "computer_use");
    assert_eq!(activated_frame["action"], "activated");
    assert_eq!(activated_frame["active_model"], "beta-gui");
    assert_eq!(activated_frame["active_provider"], "provider-beta");
    assert_eq!(activated_frame["active_effort"], "medium");
    assert_eq!(activated_frame["temporary"], true);

    // 2. Restore primary model (emitted without admission_id — still delivered to active run).
    fake.event(
        "status.update",
        3,
        None,
        json!({
            "kind": "model_route",
            "text": "Restored alpha-large (high) after computer_use",
            "payload": {
                "kind": "tool_route",
                "route": "computer_use",
                "action": "restored",
                "from": {
                    "provider": "provider-beta",
                    "model": "beta-gui",
                    "reasoning_effort": "medium"
                },
                "to": {
                    "provider": "provider-alpha",
                    "model": "alpha-large",
                    "reasoning_effort": "high"
                },
                "reason": "turn_end"
            }
        }),
    );

    let restored_frame = b.next_frame().await;
    assert_eq!(restored_frame["event"], "model.route");
    assert_eq!(restored_frame["action"], "restored");
    assert_eq!(restored_frame["active_model"], "alpha-large");
    assert_eq!(restored_frame["temporary"], false);

    // 3. A fallback switch afterward still sees the untouched primary model as `from`.
    fake.event(
        "status.update",
        4,
        Some(adm),
        json!({
            "kind": "fallback",
            "model": "gamma-backup",
            "provider": "provider-gamma",
            "message": "Model fallback: alpha-large could not respond (rate limited); using gamma-backup"
        }),
    );
    // Sync with a delta so we know event 4 has been processed by HostLink.
    fake.event("message.delta", 5, Some(adm), json!({ "text": "Done." }));
    assert_eq!(b.next_frame().await["event"], "message.delta");

    // Verify captured model_events keep `routed` and `fallback` cleanly separated.
    let raw_events = b.link.host.model_events_for(SID);
    assert_eq!(raw_events.len(), 3);
    assert_eq!(raw_events[0]["kind"], "routed");
    assert_eq!(raw_events[0]["route"], "computer_use");
    assert_eq!(raw_events[0]["action"], "activated");
    assert_eq!(raw_events[0]["from"]["model"], "alpha-large");
    assert_eq!(raw_events[0]["to"]["model"], "beta-gui");
    assert_eq!(raw_events[0]["effort"], "medium");
    assert_eq!(raw_events[0]["reason"], "computer_use");

    assert_eq!(raw_events[1]["kind"], "routed");
    assert_eq!(raw_events[1]["action"], "restored");
    assert_eq!(raw_events[1]["to"]["model"], "alpha-large");
    assert_eq!(raw_events[1]["reason"], "turn_end");

    assert_eq!(raw_events[2]["kind"], "fallback");
    assert_eq!(raw_events[2]["from"]["model"], "alpha-large");
    assert_eq!(raw_events[2]["to"]["model"], "gamma-backup");

    // Verify track.model was NOT mutated by the temporary route.
    let parsed = crate::agent_models::parse_model_events(&json!({
        "bridge": { "version": 1 },
        "now": 1_700_000_000.0,
        "events": raw_events,
    }));
    assert_eq!(parsed.events.len(), 3);
    assert_eq!(parsed.events[0].kind, "routed");
    assert_eq!(parsed.events[0].route.as_deref(), Some("computer_use"));
    assert_eq!(parsed.events[0].effort.as_deref(), Some("medium"));
    assert_eq!(parsed.events[2].kind, "fallback");
}

#[tokio::test]
async fn a_fallback_notice_without_model_fields_records_the_fallback_it_names() {
    // The session's model failed; Hermes's notice carries no model fields, only its text.
    let fake = Fake::start(basic(|method, _| {
        if method == "session.resume" {
            return Some(Reply::Ok(snapshot(json!({
                "last_sequence": 0,
                "info": { "model": "local-27b", "provider": "custom" },
            }))));
        }
        None
    }))
    .await;
    let mut b = bench(&fake);
    let (run_id, _) = b
        .link
        .send_turn(SID, "Hello", Vec::new(), None, "sub-fallback-1")
        .await
        .expect("send");
    b.link.subscribe(&run_id, false).await.expect("subscribe");
    let adm = "a1";
    fake.event("message.start", 1, Some(adm), json!({}));
    assert_eq!(b.next_frame().await["event"], "message.start");
    fake.event(
        "status.update",
        2,
        Some(adm),
        json!({
            "kind": "fallback",
            "text": "⚠️ Model fallback: local-27b via custom could not respond (request timeout: Connection error.); using omega-large-5.5 via provider-omega."
        }),
    );
    fake.event("message.delta", 3, Some(adm), json!({ "text": "Hi." }));
    assert_eq!(b.next_frame().await["event"], "message.delta");

    let events = b.link.host.model_events_for(SID);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["kind"], "fallback");
    assert_eq!(events[0]["from"], json!({ "model": "local-27b", "provider": "custom" }));
    assert_eq!(events[0]["to"], json!({ "model": "omega-large-5.5", "provider": "provider-omega" }));
    assert_eq!(events[0]["reason"], "request timeout: Connection error.");
}

#[test]
fn fallback_notice_text_names_both_models_and_the_reason() {
    let parsed = parse_fallback_notice(
        "⚠️ Model fallback: local-27b via custom could not respond (request timeout: Connection error.); using omega-large-5.5 via provider-omega. Primary retry eligible in ~30 s; recovery is not guaranteed.",
    )
    .expect("parsed");
    assert_eq!(parsed.from_model.as_deref(), Some("local-27b"));
    assert_eq!(parsed.from_provider.as_deref(), Some("custom"));
    assert_eq!(parsed.to_model.as_deref(), Some("omega-large-5.5"));
    assert_eq!(parsed.to_provider.as_deref(), Some("provider-omega"));
    assert_eq!(parsed.reason.as_deref(), Some("request timeout: Connection error."));

    // Brackets inside the provider's own words stay in the reason.
    let nested = parse_fallback_notice(
        "Model fallback: alpha-large via provider-alpha could not respond (provider server error: upstream (502) failed); using beta-one via provider-beta.",
    )
    .expect("nested");
    assert_eq!(nested.reason.as_deref(), Some("provider server error: upstream (502) failed"));
    assert_eq!(nested.to_model.as_deref(), Some("beta-one"));

    // Without providers.
    let bare = parse_fallback_notice("Model fallback: alpha-large could not respond (rate limited); using gamma-backup")
        .expect("bare");
    assert_eq!(bare.from_model.as_deref(), Some("alpha-large"));
    assert_eq!(bare.from_provider, None);
    assert_eq!(bare.to_model.as_deref(), Some("gamma-backup"));
    assert_eq!(bare.to_provider, None);

    assert_eq!(parse_fallback_notice("Primary model restored: alpha-large via provider-alpha"), None);
}

#[tokio::test]
async fn immediate_gateway_command_replies_deliver_output_without_deltas_or_stuck_state() {
    let save_usage = concat!(
        "Usage: /save <format> [path]\n",
        "\n",
        "Export the current conversation to a file.\n",
        "Formats:\n",
        "  markdown, md   Save as Markdown\n",
        "  json           Save as raw JSON transcript\n",
        "  html           Save as standalone HTML\n",
    );
    let status_reply = "Session: s-1\nModel: alpha-large\nMessages: 2\nStatus: idle";

    let call_num = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&call_num);
    let fake = Fake::start(basic(move |method, _| match method {
        "prompt.submit" => {
            let n = counter.fetch_add(1, Ordering::SeqCst) + 1;
            Some(Reply::Ok(json!({ "admission_id": format!("cmd-{n}"), "status": "started" })))
        }
        _ => None,
    }))
    .await;
    let mut b = bench(&fake);

    // 1. Bare /save command: message.start + message.complete with text and zero deltas, no persisted_turn.
    let (run1, _) = b.link.send_turn(SID, "/save", Vec::new(), None, "sub-save").await.expect("send /save");
    b.link.subscribe(&run1, false).await.expect("subscribe /save");
    fake.event("message.start", 1, Some("cmd-1"), json!({}));
    fake.event("message.complete", 2, Some("cmd-1"), json!({
        "text": save_usage,
        "content": save_usage,
        "status": "complete",
        "outcome": "completed"
    }));
    assert_eq!(b.next_frame().await["event"], "message.start");
    let done1 = b.next_frame().await;
    assert_eq!(done1["event"], "message.complete");
    assert_eq!(done1["status"], "completed");
    assert_eq!(done1["output"], save_usage);
    assert!(done1.get("persisted").is_none());
    assert_eq!(b.link.get_run(&run1).await.unwrap()["status"], "completed");
    assert_eq!(b.link.get_run(&run1).await.unwrap()["output"], save_usage);

    // 2. Another gateway command (/status) returning reply via `content` only (no `text`, no deltas).
    let (run2, _) = b.link.send_turn(SID, "/status", Vec::new(), None, "sub-status").await.expect("send /status");
    b.link.subscribe(&run2, false).await.expect("subscribe /status");
    fake.event("message.start", 3, Some("cmd-2"), json!({}));
    fake.event("message.complete", 4, Some("cmd-2"), json!({
        "content": status_reply,
        "status": "complete",
        "outcome": "completed"
    }));
    assert_eq!(b.next_frame().await["event"], "message.start");
    let done2 = b.next_frame().await;
    assert_eq!(done2["event"], "message.complete");
    assert_eq!(done2["status"], "completed");
    assert_eq!(done2["output"], status_reply);
    assert!(done2.get("persisted").is_none());
}

#[tokio::test]
async fn fast_command_reply_without_start_or_with_terminal_receipt_never_strands() {
    // Case A: terminal receipt on prompt.submit with no WS frames emitted (e.g. synchronous settle).
    let status_text = "Active model: alpha-large";
    let fake = Fake::start(basic(move |method, params| match method {
        "prompt.submit" => {
            if params["text"] == "/status" {
                Some(Reply::Ok(json!({ "admission_id": "sync-1", "status": "terminal" })))
            } else {
                Some(Reply::Ok(json!({ "admission_id": "fast-2", "status": "started" })))
            }
        }
        "prompt.receipt" => Some(Reply::Ok(json!({
            "admission_id": "sync-1",
            "status": "terminal",
            "outcome": "completed",
            "result": { "final_response": status_text }
        }))),
        _ => None,
    }))
    .await;
    let mut b = bench(&fake);

    let (run1, _) = b.link.send_turn(SID, "/status", Vec::new(), None, "sub-sync").await.expect("send /status");
    b.link.subscribe(&run1, false).await.expect("subscribe /status");
    let done1 = b.next_frame().await;
    assert_eq!(done1["event"], "message.complete");
    assert_eq!(done1["status"], "completed");
    assert_eq!(done1["output"], status_text);
    assert_eq!(b.link.get_run(&run1).await.unwrap()["status"], "completed");

    // Case B: message.complete arrives directly (no message.start) while prompt.submit is in flight.
    let key = SessionKey::new("agent-alpha", SID);
    let conn = {
        let mut guard = b.link.lock();
        let track = guard.sessions.get_mut(&key).unwrap();
        track.in_flight = 1;
        track.conn
    };
    let out = b.link.host.on_event(
        conn,
        Some("agent-alpha"),
        &json!({
            "type": "message.complete",
            "session_id": SID,
            "seq": 2,
            "admission_id": "direct-1",
            "payload": { "text": "Direct command output", "status": "complete" }
        }),
        false,
    );
    assert!(out.is_empty());
    b.link.subscribe(&run_id_of("direct-1"), false).await.expect("subscribe direct");
    let done2 = b.next_frame().await;
    assert_eq!(done2["event"], "message.complete");
    assert_eq!(done2["status"], "completed");
    assert_eq!(done2["output"], "Direct command output");
}

#[tokio::test]
async fn gateway_command_errors_and_replay_epoch_rotation_settle_cleanly() {
    let call_num = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&call_num);
    let fake = Fake::start(basic(move |method, _| match method {
        "prompt.submit" => {
            let n = counter.fetch_add(1, Ordering::SeqCst) + 1;
            Some(Reply::Ok(json!({ "admission_id": format!("err-{n}"), "status": "started" })))
        }
        _ => None,
    }))
    .await;
    let mut b = bench(&fake);

    // 1. An `error` event carrying an `admission_id` fails the run cleanly instead of stranding it.
    let (run1, _) = b.link.send_turn(SID, "/save bogus", Vec::new(), None, "sub-err-1").await.expect("send");
    b.link.subscribe(&run1, false).await.expect("subscribe");
    fake.event("message.start", 10, Some("err-1"), json!({}));
    assert_eq!(b.next_frame().await["event"], "message.start");
    fake.event("error", 11, Some("err-1"), json!({ "message": "Unsupported export format: bogus" }));
    let failed1 = b.next_frame().await;
    assert_eq!(failed1["event"], "message.complete");
    assert_eq!(failed1["status"], "failed");
    assert_eq!(failed1["error"], "Unsupported export format: bogus");
    assert_eq!(b.link.get_run(&run1).await.unwrap()["status"], "failed");

    // 2. After an idle replay_epoch rotation (seq resets to 1), command events are still delivered.
    let (run2, _) = b.link.send_turn(SID, "/save", Vec::new(), None, "sub-epoch").await.expect("send");
    b.link.subscribe(&run2, false).await.expect("subscribe");
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0",
        "method": "event",
        "params": {
            "type": "message.start",
            "session_id": SID,
            "seq": 1,
            "replay_epoch": "epoch-2",
            "execution_generation": 1,
            "admission_id": "err-2",
            "payload": {}
        }
    })));
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0",
        "method": "event",
        "params": {
            "type": "message.complete",
            "session_id": SID,
            "seq": 2,
            "replay_epoch": "epoch-2",
            "execution_generation": 1,
            "admission_id": "err-2",
            "payload": {
                "text": "Usage: /save <format>",
                "status": "complete",
                "outcome": "completed"
            }
        }
    })));
    assert_eq!(b.next_frame().await["event"], "message.start");
    let done2 = b.next_frame().await;
    assert_eq!(done2["event"], "message.complete");
    assert_eq!(done2["status"], "completed");
    assert_eq!(done2["output"], "Usage: /save <format>");
}

#[tokio::test]
async fn rejected_submit_after_direct_error_event_does_not_steal_concurrent_send_expecting() {
    let fake = Fake::start(basic(move |method, params| match method {
        "prompt.submit" => {
            if params["text"] == "/save bogus" {
                Some(Reply::After(
                    vec![event(
                        "error",
                        1,
                        Some("rej-1"),
                        json!({ "message": "Unsupported export format: bogus" }),
                    )],
                    // Rejected after emitting the error event; does not echo admission_id.
                    json!({ "error": { "code": -32000, "message": "command rejected" } }),
                ))
            } else {
                Some(Reply::Ok(json!({ "admission_id": "ok-2", "status": "started" })))
            }
        }
        _ => None,
    }))
    .await;
    let b = bench(&fake);

    // Attach the session via one normal turn first so the track exists on this connection.
    let (init_run, _) = b.link.send_turn(SID, "/init", Vec::new(), None, "sub-0").await.expect("init");
    b.link.subscribe(&init_run, false).await.expect("sub-0");

    // Simulate two concurrent in-flight submits: send 1 receives a direct error event and then
    // rejects on RPC; send 2 is still in flight and receives its message.start before its receipt.
    let key = SessionKey::new("agent-alpha", SID);
    let conn = {
        let mut guard = b.link.lock();
        let track = guard.sessions.get_mut(&key).unwrap();
        track.in_flight = 2;
        track.conn
    };

    // 1. Direct `error` event claims send 1's slot.
    let out1 = b.link.host.on_event(
        conn,
        Some("agent-alpha"),
        &json!({
            "type": "error",
            "session_id": SID,
            "seq": 5,
            "admission_id": "rej-1",
            "payload": { "message": "Unsupported export format: bogus" }
        }),
        false,
    );
    assert!(out1.is_empty());

    // 2. Send 1's RPC returns an error (without echoing admission_id); expecting must stay 1 for send 2.
    {
        let mut guard = b.link.lock();
        let state = &mut *guard;
        let track = state.sessions.get_mut(&key).unwrap();
        track.settle_submit_err(None, &state.runs);
        assert_eq!(track.in_flight, 1);
        assert_eq!(track.expecting_remaining(), 1);
    }

    // 3. Send 2's `message.start` arrives before its receipt: must NOT be announced as external.
    let out2 = b.link.host.on_event(
        conn,
        Some("agent-alpha"),
        &json!({
            "type": "message.start",
            "session_id": SID,
            "seq": 6,
            "admission_id": "ok-2",
            "payload": {}
        }),
        false,
    );
    assert!(
        !out2.iter().any(|item| matches!(item, Out::Turn(_))),
        "concurrent send must not be misclassified as an external turn"
    );

    // 4. Send 2's receipt arrives and settles cleanly back to zero.
    {
        let mut guard = b.link.lock();
        let track = guard.sessions.get_mut(&key).unwrap();
        track.settle_submit_ok("ok-2");
        assert_eq!(track.in_flight, 0);
        assert!(track.claimed_events.is_empty());
        assert_eq!(track.expecting_remaining(), 0);
    }
}

#[tokio::test]
async fn gateway_restart_resets_last_seq_when_replay_epoch_rotates_on_resume() {
    let resume_calls = Arc::new(AtomicUsize::new(0));
    let submit_calls = Arc::new(AtomicUsize::new(0));
    let resume_n = Arc::clone(&resume_calls);
    let submit_n = Arc::clone(&submit_calls);
    let fake = Fake::start(basic(move |method, _| match method {
        "session.resume" => {
            let n = resume_n.fetch_add(1, Ordering::SeqCst) + 1;
            if n == 1 {
                Some(Reply::Ok(json!({
                    "session_id": SID,
                    "running": false,
                    "last_sequence": 100,
                    "replay_epoch": "epoch-before-restart",
                    "execution_generation": 3,
                    "revision": 10,
                    "pending": [],
                })))
            } else {
                // New gateway process after restart: fresh replay_epoch and last_sequence reset to 0.
                Some(Reply::Ok(json!({
                    "session_id": SID,
                    "running": false,
                    "last_sequence": 0,
                    "replay_epoch": "epoch-after-restart",
                    "execution_generation": 4,
                    "revision": 11,
                    "pending": [],
                })))
            }
        }
        "prompt.submit" => {
            let n = submit_n.fetch_add(1, Ordering::SeqCst) + 1;
            if n == 1 {
                Some(Reply::Ok(json!({ "admission_id": "pre-1", "status": "started" })))
            } else {
                Some(Reply::Ok(json!({ "admission_id": "post-2", "status": "queued" })))
            }
        }
        _ => None,
    }))
    .await;
    let mut b = bench(&fake);

    // 1. Run a turn before restart so `track.last_seq` advances well past 100.
    let (run1, _) = b.link.send_turn(SID, "before restart", Vec::new(), None, "sub-pre").await.expect("send pre");
    b.link.subscribe(&run1, false).await.expect("sub pre");
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0",
        "method": "event",
        "params": {
            "type": "message.start",
            "session_id": SID,
            "seq": 101,
            "replay_epoch": "epoch-before-restart",
            "execution_generation": 3,
            "admission_id": "pre-1",
            "payload": {}
        }
    })));
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0",
        "method": "event",
        "params": {
            "type": "message.complete",
            "session_id": SID,
            "seq": 120,
            "replay_epoch": "epoch-before-restart",
            "execution_generation": 3,
            "admission_id": "pre-1",
            "payload": { "text": "Done before restart", "status": "complete", "outcome": "completed" }
        }
    })));
    assert_eq!(b.next_frame().await["event"], "message.start");
    assert_eq!(b.next_frame().await["event"], "message.complete");

    // 2. Simulate gateway restart: drop connection, let reconnect/re-attach run against epoch-after-restart.
    let _ = fake.push.send(Push::Hangup);
    // Wait briefly for disconnect to clear `track.conn`, then force a fresh attach via watch().
    tokio::time::sleep(Duration::from_millis(80)).await;
    b.link.watch(Some(SID)).await.expect("re-attach after restart");

    // 3. Submit a follow-up turn whose gateway events start again at seq=1 under the new epoch.
    let (run2, status2) = b.link.send_turn(SID, "continue", Vec::new(), None, "sub-post").await.expect("send post");
    assert_eq!(status2, "queued");
    b.link.subscribe(&run2, false).await.expect("sub post");
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0",
        "method": "event",
        "params": {
            "type": "message.start",
            "session_id": SID,
            "seq": 1,
            "replay_epoch": "epoch-after-restart",
            "execution_generation": 4,
            "admission_id": "post-2",
            "payload": {}
        }
    })));
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0",
        "method": "event",
        "params": {
            "type": "message.delta",
            "session_id": SID,
            "seq": 2,
            "replay_epoch": "epoch-after-restart",
            "execution_generation": 4,
            "admission_id": "post-2",
            "payload": { "text": "Resumed cleanly" }
        }
    })));
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0",
        "method": "event",
        "params": {
            "type": "message.complete",
            "session_id": SID,
            "seq": 3,
            "replay_epoch": "epoch-after-restart",
            "execution_generation": 4,
            "admission_id": "post-2",
            "payload": { "text": "Resumed cleanly", "status": "complete", "outcome": "completed" }
        }
    })));

    assert_eq!(b.next_frame().await["event"], "message.start");
    let delta = b.next_frame().await;
    assert_eq!(delta["event"], "message.delta");
    assert_eq!(delta["delta"], "Resumed cleanly");
    let done = b.next_frame().await;
    assert_eq!(done["event"], "message.complete");
    assert_eq!(done["status"], "completed");
    assert_eq!(done["output"], "Resumed cleanly");
}

#[tokio::test]
async fn reconcile_promotes_queued_run_on_started_receipt_and_resolves_unknown_receipt() {
    let receipt_mode = Arc::new(AtomicUsize::new(0));
    let resolved = Arc::new(AtomicUsize::new(0));
    let mode_c = Arc::clone(&receipt_mode);
    let resolved_c = Arc::clone(&resolved);
    let fake = Fake::start(basic(move |method, _| match method {
        "prompt.submit" => Some(Reply::Ok(json!({ "admission_id": "q-1", "status": "queued" }))),
        "prompt.receipt" => {
            if mode_c.load(Ordering::SeqCst) == 0 {
                Some(Reply::Ok(json!({ "admission_id": "q-1", "status": "started", "execution_generation": 2 })))
            } else {
                Some(Reply::Ok(json!({ "admission_id": "q-1", "status": "unknown", "execution_generation": 2 })))
            }
        }
        "prompt.resolve_unknown" => {
            resolved_c.fetch_add(1, Ordering::SeqCst);
            Some(Reply::Ok(json!({ "ok": true })))
        }
        _ => None,
    }))
    .await;
    let mut b = bench(&fake);

    let (run_id, status) = b.link.send_turn(SID, "hello", Vec::new(), None, "sub-q1").await.expect("send");
    assert_eq!(status, "queued");
    b.link.subscribe(&run_id, false).await.expect("sub");

    // 1. Receipt reports `started`: reconcile promotes Queued -> Running and delivers message.start.
    let polled1 = b.link.get_run(&run_id).await.expect("get_run started");
    assert_eq!(polled1["status"], "running");
    assert_eq!(b.next_frame().await["event"], "message.start");

    // 2. Receipt reports `unknown`: reconcile marks Interrupted, delivers message.complete, and resolves unknown.
    receipt_mode.store(1, Ordering::SeqCst);
    let polled2 = b.link.get_run(&run_id).await.expect("get_run unknown");
    assert_eq!(polled2["status"], "interrupted");
    let frame = b.next_frame().await;
    assert_eq!(frame["event"], "message.complete");
    assert_eq!(frame["status"], "interrupted");
    assert_eq!(resolved.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn send_turn_recovers_from_unknown_execution_refusal_by_resolving_and_retrying() {
    let submit_calls = Arc::new(AtomicUsize::new(0));
    let resolved = Arc::new(AtomicUsize::new(0));
    let resume_calls = Arc::new(AtomicUsize::new(0));
    let submit_c = Arc::clone(&submit_calls);
    let resolved_c = Arc::clone(&resolved);
    let resume_c = Arc::clone(&resume_calls);
    let fake = Fake::start(basic(move |method, _| match method {
        "session.resume" => {
            let n = resume_c.fetch_add(1, Ordering::SeqCst) + 1;
            let pending = if n >= 2 {
                json!([{ "admission_id": "stale-unk", "status": "unknown", "execution_generation": 5 }])
            } else {
                json!([])
            };
            Some(Reply::Ok(json!({
                "session_id": SID,
                "running": false,
                "last_sequence": 0,
                "replay_epoch": "epoch-unk",
                "execution_generation": 5,
                "revision": 2,
                "pending": pending,
            })))
        }
        "prompt.resolve_unknown" => {
            resolved_c.fetch_add(1, Ordering::SeqCst);
            Some(Reply::Ok(json!({ "ok": true })))
        }
        "prompt.submit" => {
            let n = submit_c.fetch_add(1, Ordering::SeqCst) + 1;
            if n == 1 {
                Some(Reply::Refuse(json!({
                    "reason": "unknown_execution",
                    "message": "previous turn outcome is unknown",
                })))
            } else {
                Some(Reply::Ok(json!({ "admission_id": "recovered-1", "status": "started" })))
            }
        }
        _ => None,
    }))
    .await;
    let b = bench(&fake);

    let (run_id, status) = b
        .link
        .send_turn(SID, "continue", Vec::new(), None, "sub-unk-retry")
        .await
        .expect("send_turn should settle unknown_execution and retry once");
    assert_eq!(run_id, run_id_of("recovered-1"));
    assert_eq!(status, "started");
    assert_eq!(submit_calls.load(Ordering::SeqCst), 2);
    assert_eq!(resolved.load(Ordering::SeqCst), 1);
}

/// An app state whose agent `alpha` talks to `fake`, with plain requests answered by `origin`.
fn state_over(dir: &tempfile::TempDir, fake: &Fake, origin: String) -> crate::AppState {
    struct Dialer {
        url: String,
        origin: String,
    }
    impl HostDialer for Dialer {
        fn dial_ws(&self) -> DialWsFuture {
            let url = self.url.clone();
            Box::pin(async move {
                Ok(DialGrant {
                    url,
                    protocols: vec![PROTOCOL.to_string(), "hermes-ticket.test".to_string()],
                    transport: ticket_client::NativeTransportKind::LocalLoopback,
                    api_origin: None,
                    instance_id: None,
                    code_sha: None,
                    probe_succeeded: true,
                    multiplexed: true,
                })
            })
        }
        fn mint_http(&self, _profile: Option<String>) -> MintHttpFuture {
            let api_origin = self.origin.clone();
            Box::pin(async move {
                Ok(ticket_client::HttpTicketGrant::gateway_ticket(api_origin, "t-1".into(), 30))
            })
        }
        fn probe_succeeded(&self) -> bool {
            true
        }
        fn invalidate_channel(&self) {}
    }

    let mut state = crate::media_stream::tests::fixture(dir, &origin);
    let url = fake.url.clone();
    state.links = Arc::new(SessionLinks::with_dialer_factory(
        EventEmitter::for_channel(state.web_events.clone()),
        Arc::new(move |_, _| Arc::new(Dialer { url: url.clone(), origin: origin.clone() })),
    ));
    state
}

/// Answers every plain request with `answer`.
async fn plain_answers(answer: Value) -> (String, tokio::task::JoinHandle<()>) {
    let app = axum::Router::new().fallback(move || {
        let answer = answer.clone();
        async move { axum::Json(answer) }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let origin = format!("http://{}", listener.local_addr().expect("addr"));
    (origin, tokio::spawn(async move { let _ = axum::serve(listener, app).await; }))
}

#[tokio::test]
async fn a_provider_key_is_saved_under_the_name_the_gateway_reads() {
    let fake = Fake::start(basic(|method, params| {
        (method == "model.save_key").then(|| {
            if params["slug"] == "provider-a" {
                Reply::Ok(json!({ "provider": { "slug": "provider-a", "authenticated": true } }))
            } else {
                Reply::Refuse(json!({ "reason": "slug and api_key are required" }))
            }
        })
    }))
    .await;
    let (origin, server) = plain_answers(json!({})).await;
    let dir = tempfile::tempdir().unwrap();
    let state = state_over(&dir, &fake, origin);
    let cfg = state.snapshot_config().unwrap();
    let stored = crate::native_gateway::set_provider_api_key_native(&state, &cfg, "alpha", "provider-a", "test-key").await;
    // The gateway names no variable, and nothing else may pass for one.
    assert_eq!(stored, Ok(Some(String::new())));
    let sent = &fake.calls("model.save_key")[0];
    assert_eq!((sent["slug"].as_str(), sent["api_key"].as_str()), (Some("provider-a"), Some("test-key")));
    assert!(sent.get("provider").is_none());
    server.abort();
}

#[tokio::test]
async fn a_chat_is_forked_at_a_message_and_a_refusal_says_what_to_do() {
    let fake = Fake::start(basic(|method, params| {
        (method == "session.mutate").then(|| match params["payload"]["through_message_id"].as_i64() {
            Some(7) => Reply::Ok(json!({ "operation": "branch", "branched_session_id": "local-child" })),
            Some(8) => Reply::Refuse(json!({ "reason": "session_busy" })),
            Some(10) => Reply::Refuse(json!({ "reason": "admission_conflict" })),
            _ => Reply::Refuse(json!({ "reason": "invalid_params" })),
        })
    }))
    .await;
    let (origin, server) = plain_answers(json!({
        "session_id": SID, "messages": [], "forkRevision": "from the gateway",
        "session": { "id": "local-child", "runtime_revision": 4, "runtime_generation": 2 },
    }))
    .await;
    let dir = tempfile::tempdir().unwrap();
    let state = state_over(&dir, &fake, origin);
    let cfg = state.snapshot_config().unwrap();

    // The page says that a message of it can be chosen.
    let page = crate::native_gateway::get_session_messages_native(&state, &cfg, "alpha", SID, None, None, None).await;
    assert_eq!(page.unwrap().unwrap()["forkRevision"], "gateway");

    let fork = |message| crate::native_gateway::fork_session_native(&state, &cfg, "alpha", SID, Some(message), Some("request-1"));
    assert_eq!(fork(7).await.unwrap().unwrap().id, "local-child");
    let sent = &fake.calls("session.mutate")[0];
    assert_eq!((sent["operation"].as_str(), sent["request_id"].as_str()), (Some("branch"), Some("request-1")));
    assert_eq!((sent["expected_revision"].as_i64(), sent["expected_generation"].as_i64()), (Some(4), Some(2)));

    assert!(fork(8).await.unwrap_err().contains("Wait for this turn to finish"));
    assert!(fork(9).await.unwrap_err().contains("Reload the transcript"));
    assert!(fork(10).await.unwrap_err().contains("may already exist"));
    server.abort();
}

#[tokio::test]
async fn native_session_messages_drops_unused_columns_and_preserves_unknown_fields() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let (origin, server) = plain_answers(json!({
        "session_id": SID,
        "pagination": { "has_more": true, "next_cursor": "41" },
        "messages": [
            {
                "id": 42,
                "session_id": SID,
                "role": "assistant",
                "content": "Done.",
                "reasoning": "checked",
                "future_column": "pass-through",
                "codex_reasoning_items": "X".repeat(2048),
                "reasoning_details": "Y".repeat(2048),
                "api_content": [{"type": "text"}],
                "codex_message_items": [{"id": "m1"}],
                "platform_message_id": "p1",
                "effect_disposition": "none",
                "active": 1,
                "compacted": 0,
                "observed": 1
            }
        ]
    }))
    .await;
    let dir = tempfile::tempdir().unwrap();
    let state = state_over(&dir, &fake, origin);
    let cfg = state.snapshot_config().unwrap();

    let page = crate::native_gateway::get_session_messages_native(
        &state,
        &cfg,
        "alpha",
        SID,
        Some(200),
        None,
        None,
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(page["forkRevision"], "gateway");
    assert_eq!(page["pagination"]["next_cursor"], "41");
    let row = page["messages"][0].as_object().unwrap();
    for dropped in [
        "codex_reasoning_items",
        "reasoning_details",
        "api_content",
        "codex_message_items",
        "platform_message_id",
        "effect_disposition",
        "active",
        "compacted",
        "observed",
    ] {
        assert!(!row.contains_key(dropped), "{dropped} must be dropped on native route");
    }
    assert_eq!(row["content"], "Done.");
    assert_eq!(row["reasoning"], "checked");
    assert_eq!(row["future_column"], "pass-through");
    server.abort();
}

/// Multiplexed async loopback WebSocket test server that dispatches each incoming JSON-RPC
/// request onto its own task so tests can deterministically gate, overlap, or drop connections.
struct AsyncFake {
    url: String,
    hangup_tx: broadcast::Sender<()>,
}

type AsyncHandler = Arc<
    dyn Fn(usize, String, Value) -> Pin<Box<dyn Future<Output = Option<Reply>> + Send>>
        + Send
        + Sync,
>;

impl AsyncFake {
    async fn start(handler: AsyncHandler) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = format!("ws://{}/api/ws", listener.local_addr().expect("addr"));
        let (hangup_tx, _) = broadcast::channel::<()>(16);
        let hangup_tx_c = hangup_tx.clone();
        let conn_seq = Arc::new(AtomicUsize::new(0));
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let conn_num = conn_seq.fetch_add(1, Ordering::SeqCst) + 1;
                let handler = Arc::clone(&handler);
                let mut hrx = hangup_tx_c.subscribe();
                tokio::spawn(async move {
                    let accept = tokio_tungstenite::accept_hdr_async(
                        stream,
                        |_req: &Request, mut resp: Response| {
                            resp.headers_mut().insert(
                                "Sec-WebSocket-Protocol",
                                PROTOCOL.parse().expect("header"),
                            );
                            Ok(resp)
                        },
                    );
                    let Ok(socket) = accept.await else {
                        return;
                    };
                    let (mut sink, mut rx) = socket.split();
                    let (tx, mut out_rx) = mpsc::unbounded_channel::<Option<String>>();
                    let close_conn = Arc::new(tokio::sync::Notify::new());
                    let writer = tokio::spawn(async move {
                        while let Some(msg) = out_rx.recv().await {
                            match msg {
                                Some(text) => {
                                    if sink.send(Message::text(text)).await.is_err() {
                                        break;
                                    }
                                }
                                None => {
                                    let _ = sink.close().await;
                                    break;
                                }
                            }
                        }
                    });
                    loop {
                        tokio::select! {
                            incoming = rx.next() => {
                                let Some(Ok(Message::Text(text))) = incoming else {
                                    break;
                                };
                                let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else {
                                    continue;
                                };
                                let Some(method) = frame.get("method").and_then(Value::as_str).map(str::to_string) else {
                                    continue;
                                };
                                let id = frame.get("id").cloned().unwrap_or(Value::Null);
                                let params = frame.get("params").cloned().unwrap_or(Value::Null);
                                let handler_c = Arc::clone(&handler);
                                let tx_c = tx.clone();
                                let close_c = Arc::clone(&close_conn);
                                tokio::spawn(async move {
                                    let reply = if method == "runtime.describe" {
                                        Some(Reply::Ok(json!({
                                            "capabilities": ["durable-admission-v1", "event-replay-v1", "client-identity-v1"],
                                            "session_create": {
                                                "sources": ["cli", "tui"],
                                                "parameters": ["cwd", "title", "client", "model", "provider", "reasoning"],
                                            }
                                        })))
                                    } else if method == "client.capabilities" || method == "gateway.ping" {
                                        Some(Reply::Ok(json!({})))
                                    } else {
                                        handler_c(conn_num, method, params).await
                                    };
                                    match reply {
                                        Some(Reply::Ok(result)) => {
                                            let _ = tx_c.send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string()));
                                        }
                                        Some(Reply::Refuse(data)) => {
                                            let _ = tx_c.send(Some(json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "error": { "code": 4001, "message": data["reason"], "data": data }
                                            }).to_string()));
                                        }
                                        Some(Reply::After(frames, result)) => {
                                            for frame in frames {
                                                let _ = tx_c.send(Some(frame.to_string()));
                                            }
                                            let _ = tx_c.send(Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string()));
                                        }
                                        // Returning None instructs the server to drop this socket.
                                        None => {
                                            let _ = tx_c.send(None);
                                            close_c.notify_one();
                                        }
                                    }
                                });
                            }
                            _ = hrx.recv() => {
                                let _ = tx.send(None);
                                break;
                            }
                            _ = close_conn.notified() => {
                                let _ = tx.send(None);
                                break;
                            }
                        }
                    }
                    let _ = tx.send(None);
                    writer.abort();
                });
            }
        });
        Self { url, hangup_tx }
    }

    fn host(&self) -> (Arc<HostLink>, broadcast::Receiver<WebEvent>) {
        let (tx, rx) = broadcast::channel(512);
        let url = self.url.clone();
        let attach: AttachFn = Arc::new(move |_t: AttachTarget| {
            let u = url.clone();
            Box::pin(async move {
                Ok(AttachGrant {
                    url: u,
                    protocols: vec![PROTOCOL.to_string(), "ticket.test".to_string()],
                })
            })
        });
        let link = AgentLink::new(
            "agent-alpha",
            AttachTarget { profile: None, hermes_home: None },
            EventEmitter::for_channel(tx),
            attach,
        );
        (Arc::clone(&link.host), rx)
    }
}

fn record_peak(in_flight: &AtomicUsize, peak: &AtomicUsize) -> usize {
    let cur = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
    let mut prev = peak.load(Ordering::SeqCst);
    while cur > prev {
        match peak.compare_exchange_weak(prev, cur, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => break,
            Err(actual) => prev = actual,
        }
    }
    cur
}

#[tokio::test]
async fn concurrent_attach_different_sessions_runs_in_parallel() {
    let barrier = Arc::new(tokio::sync::Barrier::new(MAX_WATCHED));
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));

    let barrier_c = Arc::clone(&barrier);
    let in_flight_c = Arc::clone(&in_flight);
    let peak_c = Arc::clone(&peak);
    let fake = AsyncFake::start(Arc::new(move |_conn, method, params| {
        let barrier = Arc::clone(&barrier_c);
        let in_flight = Arc::clone(&in_flight_c);
        let peak = Arc::clone(&peak_c);
        Box::pin(async move {
            if method == "session.resume" {
                let sid = params["session_id"].as_str().unwrap_or(SID).to_string();
                record_peak(&in_flight, &peak);
                // Barrier only completes when all MAX_WATCHED sessions are in flight together.
                barrier.wait().await;
                in_flight.fetch_sub(1, Ordering::SeqCst);
                return Some(Reply::Ok(snapshot(json!({ "session_id": sid, "stored_session_id": sid }))));
            }
            Some(Reply::Ok(json!({})))
        })
    }))
    .await;

    let (host, _rx) = fake.host();
    host.ensure_connected().await.unwrap();
    let sids: Vec<String> = (0..MAX_WATCHED).map(|i| format!("par-sess-{i}")).collect();
    let results = tokio::time::timeout(
        Duration::from_secs(5),
        futures_util::future::join_all(
            sids.iter()
                .map(|sid| host.attach_session_detailed("agent-alpha", None, sid, false)),
        ),
    )
    .await
    .expect("16 distinct session attaches must run concurrently without host-wide serialization");
    assert!(results.iter().all(|r| r.is_ok()));
    assert_eq!(peak.load(Ordering::SeqCst), MAX_WATCHED);
    assert_eq!(host.ops.len(), 0);
}

#[tokio::test]
async fn same_session_attach_and_set_model_stay_serialized() {
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let resume_calls = Arc::new(AtomicUsize::new(0));
    let mutate_calls = Arc::new(AtomicUsize::new(0));
    let hold_resume = Arc::new(AtomicBool::new(false));
    let hold_mutate = Arc::new(AtomicBool::new(false));
    let resume_entered = Arc::new(tokio::sync::Notify::new());
    let resume_release = Arc::new(tokio::sync::Notify::new());
    let mutate_entered = Arc::new(tokio::sync::Notify::new());
    let mutate_release = Arc::new(tokio::sync::Notify::new());

    let in_flight_c = Arc::clone(&in_flight);
    let peak_c = Arc::clone(&peak);
    let resume_calls_c = Arc::clone(&resume_calls);
    let mutate_calls_c = Arc::clone(&mutate_calls);
    let hold_resume_c = Arc::clone(&hold_resume);
    let hold_mutate_c = Arc::clone(&hold_mutate);
    let resume_entered_c = Arc::clone(&resume_entered);
    let resume_release_c = Arc::clone(&resume_release);
    let mutate_entered_c = Arc::clone(&mutate_entered);
    let mutate_release_c = Arc::clone(&mutate_release);
    let fake = AsyncFake::start(Arc::new(move |_conn, method, params| {
        let in_flight = Arc::clone(&in_flight_c);
        let peak = Arc::clone(&peak_c);
        let resume_calls = Arc::clone(&resume_calls_c);
        let mutate_calls = Arc::clone(&mutate_calls_c);
        let hold_resume = Arc::clone(&hold_resume_c);
        let hold_mutate = Arc::clone(&hold_mutate_c);
        let resume_entered = Arc::clone(&resume_entered_c);
        let resume_release = Arc::clone(&resume_release_c);
        let mutate_entered = Arc::clone(&mutate_entered_c);
        let mutate_release = Arc::clone(&mutate_release_c);
        Box::pin(async move {
            match method.as_str() {
                "session.resume" => {
                    let sid = params["session_id"].as_str().unwrap_or(SID).to_string();
                    record_peak(&in_flight, &peak);
                    resume_calls.fetch_add(1, Ordering::SeqCst);
                    if hold_resume.swap(false, Ordering::SeqCst) {
                        resume_entered.notify_one();
                        resume_release.notified().await;
                    }
                    in_flight.fetch_sub(1, Ordering::SeqCst);
                    Some(Reply::Ok(snapshot(json!({ "session_id": sid, "stored_session_id": sid }))))
                }
                "session.mutate" => {
                    record_peak(&in_flight, &peak);
                    mutate_calls.fetch_add(1, Ordering::SeqCst);
                    if hold_mutate.swap(false, Ordering::SeqCst) {
                        mutate_entered.notify_one();
                        mutate_release.notified().await;
                    }
                    in_flight.fetch_sub(1, Ordering::SeqCst);
                    Some(Reply::Ok(json!({ "revision": 4, "execution_generation": 1 })))
                }
                _ => Some(Reply::Ok(json!({}))),
            }
        })
    }))
    .await;

    let (host, _rx) = fake.host();
    host.attach_session("agent-alpha", None, SID).await.unwrap();

    // Phase 1: hold `attach_session_detailed(force_resume=true)` in flight; `set_model` on the
    // same session must wait for the per-session lock before issuing `session.mutate`.
    hold_resume.store(true, Ordering::SeqCst);
    let h1 = Arc::clone(&host);
    let attach_task = tokio::spawn(async move {
        h1.attach_session_detailed("agent-alpha", None, SID, true).await
    });
    tokio::time::timeout(Duration::from_secs(3), resume_entered.notified())
        .await
        .expect("resume entered");
    let h2 = Arc::clone(&host);
    let pick_b = ModelPick { model: "model-b".into(), provider: None, effort: None, fast: None };
    let mutate_task = tokio::spawn(async move {
        h2.set_model("agent-alpha", None, SID, &pick_b).await
    });
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(mutate_calls.load(Ordering::SeqCst), 0, "set_model must wait for same-session attach");
    resume_release.notify_one();
    attach_task.await.unwrap().unwrap();
    mutate_task.await.unwrap().unwrap();
    assert_eq!(mutate_calls.load(Ordering::SeqCst), 1);

    // Phase 2: hold `set_model` in flight; `attach_session_detailed(force_resume=true)` on the
    // same session must wait before issuing `session.resume`.
    let resumes_before = resume_calls.load(Ordering::SeqCst);
    hold_mutate.store(true, Ordering::SeqCst);
    let h3 = Arc::clone(&host);
    let pick_c = ModelPick { model: "model-c".into(), provider: None, effort: None, fast: None };
    let mutate_task2 = tokio::spawn(async move {
        h3.set_model("agent-alpha", None, SID, &pick_c).await
    });
    tokio::time::timeout(Duration::from_secs(3), mutate_entered.notified())
        .await
        .expect("mutate entered");
    let h4 = Arc::clone(&host);
    let attach_task2 = tokio::spawn(async move {
        h4.attach_session_detailed("agent-alpha", None, SID, true).await
    });
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(
        resume_calls.load(Ordering::SeqCst),
        resumes_before,
        "same-session attach must wait for in-flight set_model"
    );
    mutate_release.notify_one();
    mutate_task2.await.unwrap().unwrap();
    attach_task2.await.unwrap().unwrap();

    assert_eq!(peak.load(Ordering::SeqCst), 1, "same-session ops must never overlap");
    assert_eq!(host.ops.len(), 0);
}

#[tokio::test]
async fn recover_reattaches_watched_sessions_concurrently_bounded_and_emits_reconnected_last() {
    let barrier = Arc::new(tokio::sync::Barrier::new(RECOVER_CONCURRENCY));
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let conn2_started = Arc::new(AtomicUsize::new(0));
    let conn2_completed = Arc::new(AtomicUsize::new(0));
    let last_entered = Arc::new(tokio::sync::Notify::new());
    let last_release = Arc::new(tokio::sync::Notify::new());

    let barrier_c = Arc::clone(&barrier);
    let in_flight_c = Arc::clone(&in_flight);
    let peak_c = Arc::clone(&peak);
    let conn2_started_c = Arc::clone(&conn2_started);
    let conn2_completed_c = Arc::clone(&conn2_completed);
    let last_entered_c = Arc::clone(&last_entered);
    let last_release_c = Arc::clone(&last_release);
    let fake = AsyncFake::start(Arc::new(move |conn_num, method, params| {
        let barrier = Arc::clone(&barrier_c);
        let in_flight = Arc::clone(&in_flight_c);
        let peak = Arc::clone(&peak_c);
        let conn2_started = Arc::clone(&conn2_started_c);
        let conn2_completed = Arc::clone(&conn2_completed_c);
        let last_entered = Arc::clone(&last_entered_c);
        let last_release = Arc::clone(&last_release_c);
        Box::pin(async move {
            if method == "session.resume" {
                let sid = params["session_id"].as_str().unwrap_or(SID).to_string();
                if conn_num == 2 {
                    let idx = conn2_started.fetch_add(1, Ordering::SeqCst) + 1;
                    record_peak(&in_flight, &peak);
                    if idx <= RECOVER_CONCURRENCY {
                        // First wave must fill all RECOVER_CONCURRENCY slots simultaneously.
                        barrier.wait().await;
                    } else if idx == MAX_WATCHED {
                        // Hold the final resume until we verify host.reconnected has not fired yet.
                        last_entered.notify_one();
                        last_release.notified().await;
                    }
                    in_flight.fetch_sub(1, Ordering::SeqCst);
                    conn2_completed.fetch_add(1, Ordering::SeqCst);
                }
                return Some(Reply::Ok(snapshot(json!({ "session_id": sid, "stored_session_id": sid }))));
            }
            Some(Reply::Ok(json!({})))
        })
    }))
    .await;

    let (host, mut rx) = fake.host();
    let sids: Vec<String> = (0..MAX_WATCHED).map(|i| format!("rec-sess-{i}")).collect();
    for sid in &sids {
        host.watch("agent-alpha", None, Some(sid)).await.unwrap();
    }
    while rx.try_recv().is_ok() {}

    let _ = fake.hangup_tx.send(());
    tokio::time::timeout(Duration::from_secs(5), last_entered.notified())
        .await
        .expect("recover must reach 16th watched session with bounded concurrency");
    tokio::time::sleep(Duration::from_millis(40)).await;
    while let Ok(ev) = rx.try_recv() {
        assert!(
            !(ev.event == "iris://sessions-changed" && ev.payload["type"] == "host.reconnected"),
            "host.reconnected must not emit before all watched sessions finish re-attaching"
        );
    }

    last_release.notify_one();
    let mut saw_reconnected = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(rem, rx.recv()).await {
            Ok(Ok(ev))
                if ev.event == "iris://sessions-changed"
                    && ev.payload["type"] == "host.reconnected" =>
            {
                saw_reconnected = true;
                break;
            }
            Ok(Ok(_)) => continue,
            _ => break,
        }
    }
    assert!(saw_reconnected, "recover must emit host.reconnected after all watched sessions finish");
    assert_eq!(conn2_completed.load(Ordering::SeqCst), MAX_WATCHED);
    assert_eq!(
        peak.load(Ordering::SeqCst),
        RECOVER_CONCURRENCY,
        "recover concurrency must reach and stay bounded by RECOVER_CONCURRENCY"
    );
    let conn_id = host.connection().await.unwrap().id;
    {
        let st = host.lock();
        for sid in &sids {
            assert_eq!(
                st.sessions.get(&SessionKey::new("agent-alpha", sid)).map(|t| t.conn),
                Some(conn_id)
            );
        }
    }
    assert_eq!(host.ops.len(), 0);
}

#[tokio::test]
async fn mid_recover_disconnect_aborts_cleanly_without_stale_reconnected_or_leaked_locks() {
    let conn2_resumes = Arc::new(AtomicUsize::new(0));
    let conn3_resumes = Arc::new(AtomicUsize::new(0));
    let conn2_resumes_c = Arc::clone(&conn2_resumes);
    let conn3_resumes_c = Arc::clone(&conn3_resumes);

    let fake = AsyncFake::start(Arc::new(move |conn_num, method, params| {
        let conn2_resumes = Arc::clone(&conn2_resumes_c);
        let conn3_resumes = Arc::clone(&conn3_resumes_c);
        Box::pin(async move {
            if method == "session.resume" {
                let sid = params["session_id"].as_str().unwrap_or(SID).to_string();
                if conn_num == 2 {
                    let n = conn2_resumes.fetch_add(1, Ordering::SeqCst) + 1;
                    if n == 4 {
                        // Drop the socket mid-recover while sibling resumes are in flight.
                        return None;
                    }
                    // Park other conn #2 resumes so they are genuinely mid-flight when conn #2 drops.
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    return Some(Reply::Ok(snapshot(json!({ "session_id": sid, "stored_session_id": sid }))));
                }
                if conn_num >= 3 {
                    conn3_resumes.fetch_add(1, Ordering::SeqCst);
                }
                return Some(Reply::Ok(snapshot(json!({ "session_id": sid, "stored_session_id": sid }))));
            }
            Some(Reply::Ok(json!({})))
        })
    }))
    .await;

    let (host, mut rx) = fake.host();
    let sids: Vec<String> = (0..MAX_WATCHED).map(|i| format!("drop-rec-{i}")).collect();
    for sid in &sids {
        host.watch("agent-alpha", None, Some(sid)).await.unwrap();
    }
    while rx.try_recv().is_ok() {}

    let _ = fake.hangup_tx.send(());
    let mut reconnected_events = 0usize;
    let deadline = Instant::now() + Duration::from_secs(8);
    while Instant::now() < deadline {
        while let Ok(ev) = rx.try_recv() {
            if ev.event == "iris://sessions-changed" && ev.payload["type"] == "host.reconnected" {
                reconnected_events += 1;
            }
        }
        if conn3_resumes.load(Ordering::SeqCst) >= MAX_WATCHED && reconnected_events >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    // Give any stray stale event a brief window to surface so we can reject duplicates.
    tokio::time::sleep(Duration::from_millis(60)).await;
    while let Ok(ev) = rx.try_recv() {
        if ev.event == "iris://sessions-changed" && ev.payload["type"] == "host.reconnected" {
            reconnected_events += 1;
        }
    }

    assert_eq!(
        reconnected_events,
        1,
        "dropped mid-recover socket must not emit a stale host.reconnected"
    );
    let live_conn = host.connection().await.unwrap().id;
    {
        let st = host.lock();
        for sid in &sids {
            assert_eq!(
                st.sessions.get(&SessionKey::new("agent-alpha", sid)).map(|t| t.conn),
                Some(live_conn)
            );
        }
    }
    assert_eq!(host.ops.len(), 0, "mid-recover disconnect must not leak per-session locks");
}

#[tokio::test]
async fn slow_or_failing_session_does_not_block_healthy_siblings() {
    let slow_mutate_entered = Arc::new(tokio::sync::Notify::new());
    let slow_mutate_release = Arc::new(tokio::sync::Notify::new());
    let slow_resume_entered = Arc::new(tokio::sync::Notify::new());
    let slow_resume_release = Arc::new(tokio::sync::Notify::new());
    let healthy_recovered = Arc::new(AtomicUsize::new(0));
    let healthy_all_done = Arc::new(tokio::sync::Notify::new());

    let sm_in = Arc::clone(&slow_mutate_entered);
    let sm_rel = Arc::clone(&slow_mutate_release);
    let sr_in = Arc::clone(&slow_resume_entered);
    let sr_rel = Arc::clone(&slow_resume_release);
    let hr = Arc::clone(&healthy_recovered);
    let had = Arc::clone(&healthy_all_done);
    let fake = AsyncFake::start(Arc::new(move |conn_num, method, params| {
        let sm_in = Arc::clone(&sm_in);
        let sm_rel = Arc::clone(&sm_rel);
        let sr_in = Arc::clone(&sr_in);
        let sr_rel = Arc::clone(&sr_rel);
        let hr = Arc::clone(&hr);
        let had = Arc::clone(&had);
        Box::pin(async move {
            let sid = params["session_id"].as_str().unwrap_or(SID).to_string();
            match method.as_str() {
                "session.mutate" if sid == "hol-slow" => {
                    sm_in.notify_one();
                    sm_rel.notified().await;
                    Some(Reply::Ok(json!({ "revision": 3, "execution_generation": 1 })))
                }
                "session.resume" if conn_num == 2 && sid == "iso-0" => {
                    Some(Reply::Refuse(json!({ "reason": "session_not_found" })))
                }
                "session.resume" if conn_num == 2 && sid == "iso-1" => {
                    sr_in.notify_one();
                    sr_rel.notified().await;
                    Some(Reply::Ok(snapshot(json!({ "session_id": sid, "stored_session_id": sid }))))
                }
                "session.resume" => {
                    if conn_num == 2 && sid.starts_with("iso-") && hr.fetch_add(1, Ordering::SeqCst) + 1 == MAX_WATCHED - 2 {
                        had.notify_one();
                    }
                    Some(Reply::Ok(snapshot(json!({ "session_id": sid, "stored_session_id": sid }))))
                }
                _ => Some(Reply::Ok(json!({}))),
            }
        })
    }))
    .await;

    let (host, mut rx) = fake.host();

    // Part A: slow `set_model` on `hol-slow` must not block `attach_session` on `hol-healthy`.
    host.attach_session("agent-alpha", None, "hol-slow").await.unwrap();
    let host_slow = Arc::clone(&host);
    let pick = ModelPick { model: "model-b".into(), provider: None, effort: None, fast: None };
    let slow_task = tokio::spawn(async move {
        host_slow.set_model("agent-alpha", None, "hol-slow", &pick).await
    });
    tokio::time::timeout(Duration::from_secs(3), slow_mutate_entered.notified())
        .await
        .expect("slow set_model entered");
    tokio::time::timeout(
        Duration::from_secs(2),
        host.attach_session("agent-alpha", None, "hol-healthy"),
    )
    .await
    .expect("healthy attach must finish while slow set_model on another session is blocked")
    .unwrap();
    slow_mutate_release.notify_one();
    slow_task.await.unwrap().unwrap();

    // Part B: during `recover()`, one refusing session (`iso-0`) and one hung session (`iso-1`)
    // must not block the remaining 14 healthy siblings.
    let sids: Vec<String> = (0..MAX_WATCHED).map(|i| format!("iso-{i}")).collect();
    for sid in &sids {
        host.watch("agent-alpha", None, Some(sid)).await.unwrap();
    }
    while rx.try_recv().is_ok() {}
    let _ = fake.hangup_tx.send(());
    tokio::time::timeout(Duration::from_secs(5), slow_resume_entered.notified())
        .await
        .expect("slow session entered recover");
    tokio::time::timeout(Duration::from_secs(5), healthy_all_done.notified())
        .await
        .expect("all 14 healthy siblings must complete while iso-1 is blocked and iso-0 fails");
    assert_eq!(healthy_recovered.load(Ordering::SeqCst), MAX_WATCHED - 2);

    slow_resume_release.notify_one();
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut saw_reconnected = false;
    while Instant::now() < deadline {
        let rem = deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(rem, rx.recv()).await {
            Ok(Ok(ev))
                if ev.event == "iris://sessions-changed"
                    && ev.payload["type"] == "host.reconnected" =>
            {
                saw_reconnected = true;
                break;
            }
            Ok(Ok(_)) => continue,
            _ => break,
        }
    }
    assert!(saw_reconnected);
    let conn_id = host.connection().await.unwrap().id;
    {
        let st = host.lock();
        for sid in &sids[1..] {
            assert_eq!(
                st.sessions.get(&SessionKey::new("agent-alpha", sid)).map(|t| t.conn),
                Some(conn_id)
            );
        }
    }
    assert_eq!(host.ops.len(), 0);
}

#[tokio::test]
async fn session_op_locks_prunes_entries_after_drop_and_cancellation() {
    let table = SessionOpLocks::new();
    for i in 0..500 {
        let guard = table.lock(SessionKey::new("agent-alpha", &format!("k-{i}"))).await;
        assert_eq!(table.len(), 1);
        drop(guard);
        assert_eq!(table.len(), 0);
    }

    // Cancellation case 1: waiter dropped while holder still holds the lock.
    let k1 = SessionKey::new("agent-alpha", "cancel-waiter-first");
    let holder = table.lock(k1.clone()).await;
    {
        let mut waiter = Box::pin(table.lock(k1.clone()));
        assert!(tokio::time::timeout(Duration::from_millis(10), &mut waiter).await.is_err());
        assert_eq!(table.len(), 1);
        drop(waiter);
    }
    assert_eq!(table.len(), 1);
    drop(holder);
    assert_eq!(table.len(), 0);

    // Cancellation case 2: holder dropped BEFORE a suspended waiter is dropped without re-polling.
    let k2 = SessionKey::new("agent-alpha", "cancel-holder-first");
    let holder = table.lock(k2.clone()).await;
    let mut waiter = Box::pin(table.lock(k2.clone()));
    assert!(tokio::time::timeout(Duration::from_millis(10), &mut waiter).await.is_err());
    drop(holder);
    drop(waiter);
    assert_eq!(table.len(), 0);

    // End-to-end: 500 distinct sessions attached on HostLink leave zero entries in ops map.
    let fake = AsyncFake::start(Arc::new(|_conn, method, params| {
        Box::pin(async move {
            if method == "session.resume" {
                let sid = params["session_id"].as_str().unwrap_or(SID).to_string();
                return Some(Reply::Ok(snapshot(json!({ "session_id": sid, "stored_session_id": sid }))));
            }
            Some(Reply::Ok(json!({})))
        })
    }))
    .await;
    let (host, _rx) = fake.host();
    host.ensure_connected().await.unwrap();
    for batch in (0..500usize).collect::<Vec<_>>().chunks(25) {
        let futs = batch.iter().map(|i| {
            let sid = format!("prune-sess-{i}");
            let host = Arc::clone(&host);
            async move { host.attach_session("agent-alpha", None, &sid).await }
        });
        let res = futures_util::future::join_all(futs).await;
        assert!(res.iter().all(|r| r.is_ok()));
    }
    assert_eq!(host.ops.len(), 0, "per-session lock table must have 0 leaked entries after 500 sessions");
}

#[tokio::test]
async fn sessions_changed_forwards_profile_deltas_and_full_refresh_flag() {
    let fake = Fake::start(basic(|_, _| None)).await;
    let (tx, mut events) = broadcast::channel(64);
    let links = SessionLinks::with_attach(EventEmitter::for_channel(tx), fake.attach());
    let cfg = two_agent_local_config();
    let host = links.host_link(&cfg, "host-local").expect("host link");
    host.ensure_connected().await.expect("connect");
    let _ = tokio::time::timeout(Duration::from_secs(5), events.recv())
        .await
        .expect("ready event")
        .expect("channel open");

    let delta = json!([{
        "profile": "default",
        "seq": 7,
        "session_ids": ["s-1"],
        "deleted_ids": ["s-gone"],
        "full_refresh": false,
        "tree_changed": true
    }]);
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0",
        "method": "event",
        "params": {
            "type": "sessions.changed",
            "session_id": "",
            "payload": {
                "profiles": ["default"],
                "changes": delta,
                "full_refresh": false
            }
        }
    })));
    let ev = tokio::time::timeout(Duration::from_secs(5), events.recv())
        .await
        .expect("targeted sessions-changed")
        .expect("channel open");
    assert_eq!(ev.event, "iris://sessions-changed");
    assert_eq!(ev.payload["hostId"], "host-local");
    assert_eq!(ev.payload["type"], "sessions.changed");
    assert!(ev.payload["sessionId"].is_null(), "empty session_id must normalize to null");
    assert_eq!(ev.payload["changes"], delta);
    assert_eq!(ev.payload["fullRefresh"], false);

    // Legacy empty payload still emits cleanly without `changes`.
    let _ = fake.push.send(Push::Frame(json!({
        "jsonrpc": "2.0",
        "method": "event",
        "params": { "type": "sessions.changed", "payload": {} }
    })));
    let legacy = tokio::time::timeout(Duration::from_secs(5), events.recv())
        .await
        .expect("legacy sessions-changed")
        .expect("channel open");
    assert_eq!(legacy.event, "iris://sessions-changed");
    assert!(legacy.payload.get("changes").is_none());
    assert!(legacy.payload.get("fullRefresh").is_none());
}

#[tokio::test]
async fn list_pending_approvals_scoped_to_agent_ids_queries_only_requested_agents() {
    let fake = Fake::start(basic(|method, params| {
        (method == "plugin.iris-gateway-bridge.approvals").then(|| {
            let profile = params.get("profile").and_then(Value::as_str).unwrap_or("default");
            Reply::Ok(json!({
                "approvals": [{
                    "session_id": format!("sess-{profile}"),
                    "request_id": format!("req-{profile}"),
                    "execution_generation": 1,
                    "tool": "terminal",
                    "command": "ls",
                    "choices": ["once", "deny"]
                }]
            }))
        })
    }))
    .await;
    let (tx, _rx) = broadcast::channel(64);
    let links = SessionLinks::with_attach(EventEmitter::for_channel(tx), fake.attach());
    let cfg = two_agent_local_config();
    let host = links.host_link(&cfg, "host-local").expect("host link");
    host.ensure_connected().await.expect("connect");
    let gw = crate::gateway::GatewayClient::new(
        Arc::new(crate::secrets::MemorySecretStore::default()),
    );

    // Scoped to one agent: only one RPC is sent, never the sibling profile.
    let scoped = crate::native_gateway::list_pending_approvals_hybrid_with(
        &links,
        &gw,
        None,
        &cfg,
        Some(&["agent-alpha".to_string()]),
    )
    .await;
    assert_eq!(scoped.len(), 1);
    assert_eq!(scoped[0].agent_id, "agent-alpha");
    assert_eq!(fake.calls("plugin.iris-gateway-bridge.approvals").len(), 1);

    // Empty scope performs zero RPCs.
    let empty = crate::native_gateway::list_pending_approvals_hybrid_with(
        &links,
        &gw,
        None,
        &cfg,
        Some(&[]),
    )
    .await;
    assert!(empty.is_empty());
    assert_eq!(fake.calls("plugin.iris-gateway-bridge.approvals").len(), 1);

    // Unscoped queries both agents on the host.
    let all = crate::native_gateway::list_pending_approvals_hybrid_with(
        &links, &gw, None, &cfg, None,
    )
    .await;
    assert_eq!(all.len(), 2);
    assert_eq!(fake.calls("plugin.iris-gateway-bridge.approvals").len(), 3);
}

#[tokio::test]
async fn list_pending_approvals_scoped_propagates_rpc_errors_while_unscoped_stays_best_effort() {
    let fake = Fake::start(basic(|method, params| {
        (method == "plugin.iris-gateway-bridge.approvals").then(|| {
            let profile = params.get("profile").and_then(Value::as_str).unwrap_or("default");
            if profile == "default" {
                Reply::Refuse(json!({ "code": -32000, "message": "gateway busy" }))
            } else {
                Reply::Ok(json!({
                    "approvals": [{
                        "session_id": "sess-p1",
                        "request_id": "req-p1",
                        "execution_generation": 1,
                        "tool": "terminal",
                        "command": "ls",
                        "choices": ["once", "deny"]
                    }]
                }))
            }
        })
    }))
    .await;
    let (tx, _rx) = broadcast::channel(64);
    let links = SessionLinks::with_attach(EventEmitter::for_channel(tx), fake.attach());
    let cfg = two_agent_local_config();
    let host = links.host_link(&cfg, "host-local").expect("host link");
    host.ensure_connected().await.expect("connect");
    let gw = crate::gateway::GatewayClient::new(
        Arc::new(crate::secrets::MemorySecretStore::default()),
    );

    // Scoped call for failing agent returns Err instead of silently returning [] (which would wipe badges).
    let failed = crate::native_gateway::list_pending_approvals_hybrid_checked_with(
        &links,
        &gw,
        None,
        &cfg,
        Some(&["agent-alpha".to_string()]),
    )
    .await;
    assert!(failed.is_err(), "scoped approval RPC error must propagate");

    // Scoped call for healthy sibling still succeeds independently.
    let sibling = crate::native_gateway::list_pending_approvals_hybrid_checked_with(
        &links,
        &gw,
        None,
        &cfg,
        Some(&["agent-beta".to_string()]),
    )
    .await
    .expect("healthy sibling succeeds");
    assert_eq!(sibling.len(), 1);
    assert_eq!(sibling[0].agent_id, "agent-beta");

    // Unscoped full poll stays best-effort so one failing agent does not hide sibling approvals.
    let all = crate::native_gateway::list_pending_approvals_hybrid_checked_with(
        &links, &gw, None, &cfg, None,
    )
    .await
    .expect("unscoped poll is best-effort");
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].agent_id, "agent-beta");
}

#[tokio::test]
async fn list_pending_approvals_scoped_falls_back_to_ws_when_bridge_absent() {
    let fake = Fake::start(basic(|method, params| match method {
        "plugin.iris-gateway-bridge.approvals" => {
            Some(Reply::Refuse(json!({ "code": -32601, "message": "method not found" })))
        }
        "session.list" => Some(Reply::Ok(json!({
            "sessions": [{ "session_id": "s-live" }]
        }))),
        "approval.pending" => {
            let sid = params.get("session_id").and_then(Value::as_str).unwrap_or("");
            Some(Reply::Ok(json!({
                "approvals": [{
                    "request_id": format!("req-{sid}"),
                    "execution_generation": 2,
                    "tool": "terminal",
                    "command": "pwd",
                    "choices": ["once", "deny"]
                }]
            })))
        }
        _ => None,
    }))
    .await;
    let (tx, _rx) = broadcast::channel(64);
    let links = SessionLinks::with_attach(EventEmitter::for_channel(tx), fake.attach());
    let cfg = two_agent_local_config();
    let host = links.host_link(&cfg, "host-local").expect("host link");
    host.ensure_connected().await.expect("connect");
    let gw = crate::gateway::GatewayClient::new(
        Arc::new(crate::secrets::MemorySecretStore::default()),
    );

    let ws = crate::native_gateway::list_pending_approvals_hybrid_checked_with(
        &links,
        &gw,
        None,
        &cfg,
        Some(&["agent-alpha".to_string()]),
    )
    .await
    .expect("method_not_found falls back to WS");
    assert_eq!(ws.len(), 1);
    assert_eq!(ws[0].request_id, "req-s-live");
}

#[tokio::test]
async fn list_pending_approvals_with_coverage_reports_unavailable_and_current_per_profile() {
    use crate::gateway::ApprovalCoverageStatus;

    let fake = Fake::start(basic(|method, params| {
        (method == "plugin.iris-gateway-bridge.approvals").then(|| {
            let profile = params.get("profile").and_then(Value::as_str).unwrap_or("default");
            if profile == "default" {
                Reply::Refuse(json!({ "code": -32000, "message": "gateway busy" }))
            } else {
                Reply::Ok(json!({
                    "approvals": [{
                        "session_id": "sess-p1",
                        "request_id": "req-p1",
                        "execution_generation": 1,
                        "tool": "terminal",
                        "command": "ls",
                        "choices": ["once", "deny"]
                    }]
                }))
            }
        })
    }))
    .await;
    let (tx, _rx) = broadcast::channel(64);
    let links = SessionLinks::with_attach(EventEmitter::for_channel(tx), fake.attach());
    let cfg = two_agent_local_config();
    let host = links.host_link(&cfg, "host-local").expect("host link");
    host.ensure_connected().await.expect("connect");
    let gw = crate::gateway::GatewayClient::new(Arc::new(
        crate::secrets::MemorySecretStore::new().with_secret("iris:host:http", "test-secret"),
    ));

    let resp = crate::native_gateway::list_pending_approvals_with_coverage_with(
        &links, &gw, None, &cfg, None,
    )
    .await;
    assert_eq!(resp.approvals.len(), 1);
    assert_eq!(resp.approvals[0].agent_id, "agent-beta");
    assert_eq!(resp.approvals[0].request_id, "req-p1");

    let alpha_cov = resp
        .coverage
        .iter()
        .find(|c| c.agent_id == "agent-alpha")
        .expect("coverage for failing profile");
    assert_eq!(alpha_cov.status, ApprovalCoverageStatus::Unavailable);
    assert!(
        alpha_cov
            .detail
            .as_deref()
            .is_some_and(|d| !d.trim().is_empty()),
        "expected failure detail, got {:?}",
        alpha_cov.detail
    );

    let beta_cov = resp
        .coverage
        .iter()
        .find(|c| c.agent_id == "agent-beta")
        .expect("coverage for healthy profile");
    assert_eq!(beta_cov.status, ApprovalCoverageStatus::Current);
    assert_eq!(beta_cov.detail, None);
}

#[tokio::test]
async fn list_pending_approvals_with_coverage_distinguishes_unsupported_current_and_unavailable_on_http_hosts() {
    use crate::gateway::ApprovalCoverageStatus;
    use axum::http::StatusCode;
    use axum::routing::get;

    let app = axum::Router::new()
        // Root profile: bridge not installed (404) -> Unsupported
        .route("/api/iris/approvals", get(|| async { StatusCode::NOT_FOUND }))
        // Profile "verified-empty": bridge installed, 0 pending -> Current
        .route(
            "/p/verified-empty/api/iris/approvals",
            get(|| async { axum::Json(json!({ "approvals": [] })) }),
        )
        // Profile "broken": HTTP 503 -> Unavailable
        .route(
            "/p/broken/api/iris/approvals",
            get(|| async { (StatusCode::SERVICE_UNAVAILABLE, "upstream down") }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let cfg = IrisConfig {
        hosts: vec![HostConfig {
            id: "host-http".into(),
            name: "Remote HTTP".into(),
            base_url: format!("http://{addr}"),
            secret_ref: "iris:host:http".into(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: crate::config::SessionConnection::Api,
        }],
        agents: vec![
            AgentConfig {
                id: "agent-unsupported".into(),
                host_id: "host-http".into(),
                profile: None,
                name: "Primary".into(),
                color: "#6366f1".into(),
                default_project: None,
            },
            AgentConfig {
                id: "agent-current".into(),
                host_id: "host-http".into(),
                profile: Some("verified-empty".into()),
                name: "Empty".into(),
                color: "#10b981".into(),
                default_project: None,
            },
            AgentConfig {
                id: "agent-unavailable".into(),
                host_id: "host-http".into(),
                profile: Some("broken".into()),
                name: "Broken".into(),
                color: "#ef4444".into(),
                default_project: None,
            },
        ],
        ..IrisConfig::default()
    };

    let (tx, _rx) = broadcast::channel(8);
    let links = SessionLinks::new(EventEmitter::for_channel(tx));
    let gw = crate::gateway::GatewayClient::new(Arc::new(
        crate::secrets::MemorySecretStore::new().with_secret("iris:host:http", "test-secret"),
    ));

    let resp = crate::native_gateway::list_pending_approvals_with_coverage_with(
        &links, &gw, None, &cfg, None,
    )
    .await;
    server.abort();

    assert!(resp.approvals.is_empty());
    let status_of = |id: &str| {
        resp.coverage
            .iter()
            .find(|c| c.agent_id == id)
            .map(|c| c.status)
    };
    assert_eq!(status_of("agent-unsupported"), Some(ApprovalCoverageStatus::Unsupported));
    assert_eq!(status_of("agent-current"), Some(ApprovalCoverageStatus::Current));
    assert_eq!(status_of("agent-unavailable"), Some(ApprovalCoverageStatus::Unavailable));
}
