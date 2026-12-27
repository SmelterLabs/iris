//! Desktop-only, explicitly configured lifecycle of local OpenAI-compatible model servers.
use crate::{config::IrisConfig, custom_endpoints::{request_endpoints, validate_url, EndpointRequest}, AppState, IrisState};
use futures_util::future::{join_all, OptionFuture};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::{HashMap, HashSet}, fs, net::{IpAddr, SocketAddr}, path::Path, process::{Child, Command, Stdio}, sync::OnceLock, time::Duration};
use tokio::{net::TcpStream, time::{sleep, timeout, Instant}};

const POLL: Duration = Duration::from_millis(500);
/// Budget of one loopback port or model-list check. Windows retries a refused loopback connection
/// for two seconds before reporting it, so checks that do not depend on each other run together.
const PROBE: Duration = Duration::from_secs(3);
/// Budget of one gateway request. A gateway busy with turns can take well over a probe's budget.
const GATEWAY: Duration = Duration::from_secs(20);
// Large local models can take several minutes to map weights and warm up on a cold start.
const WAIT: Duration = Duration::from_secs(600);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    endpoint_id: String,
    api_url: String,
    model: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Program {
    executable: String,
    args: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    start: Option<Program>,
    stop: Option<Program>,
    group: String,
    conflict_port: Option<u16>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    agent_id: String,
    host_id: String,
    host_url: String,
    profile: Option<String>,
    hermes_home: Option<String>,
    legacy_http: bool,
    binding: Binding,
    settings: Settings,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum Request {
    List { #[serde(default)] probe: bool },
    Save { binding: Binding, settings: Option<Settings> },
    Plan { binding: Binding, unload: bool },
    /// `allow_active_turns` is the user's consent to unload under chats that are mid-turn on the model.
    Apply { binding: Binding, unload: bool, token: String, allow_conflict: bool, #[serde(default)] allow_active_turns: bool },
}

fn loopback_url(value: &str) -> Result<(reqwest::Url, SocketAddr), String> {
    let url = reqwest::Url::parse(&validate_url(value)?).map_err(|_| "Invalid local URL.")?;
    let ip: IpAddr = match url.host_str() {
        Some("localhost") => "127.0.0.1".parse().unwrap(),
        Some(host) => host.trim_matches(['[', ']']).parse().map_err(|_| "Use a loopback endpoint.")?,
        None => return Err("Use a loopback endpoint.".into()),
    };
    if !ip.is_loopback() { return Err("Use a loopback endpoint.".into()); }
    let addr = SocketAddr::new(ip, url.port_or_known_default().ok_or("Missing port.")?);
    Ok((url, addr))
}

fn checked_entry(cfg: &IrisConfig, agent_id: &str, binding: Binding, settings: Settings) -> Result<Entry, String> {
    let (agent, host) = cfg.host_for_agent(agent_id).ok_or("Unknown agent profile.")?;
    if !crate::deploy::is_local_base_url(&host.base_url) { return Err("Use a local desktop host.".into()); }
    loopback_url(&host.base_url)?;
    loopback_url(&binding.api_url)?;
    if settings.group.trim().is_empty() || settings.group.trim() != settings.group || settings.group.len() > 128 || settings.group.chars().any(char::is_control)
        || settings.conflict_port == Some(0) || (settings.start.is_none() && settings.stop.is_none()) {
        return Err("Enter a GPU group and at least one command. The conflict port must be 1–65535.".into());
    }
    for program in [&settings.start, &settings.stop].into_iter().flatten() { validate_program(program)?; }
    Ok(Entry { agent_id: agent_id.into(), host_id: host.id.clone(), host_url: host.base_url.clone(),
        profile: agent.profile.clone(), hermes_home: host.hermes_home.clone(),
        legacy_http: host.uses_legacy_http_api(), binding, settings })
}

fn validate_program(program: &Program) -> Result<(), String> {
    let path = Path::new(&program.executable);
    if !path.is_absolute() || program.executable.contains('\0') || program.args.len() > 128
        || program.args.iter().any(|arg| arg.contains('\0') || arg.len() > 8192)
        || (cfg!(windows) && !path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))) {
        return Err("Use an absolute executable path and individual arguments (an .exe on Windows).".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpListener};

    fn program() -> Program {
        Program {
            executable: std::env::current_exe().unwrap().to_string_lossy().into_owned(),
            args: vec!["--exact".into(), "local_models::tests::harmless_process_fixture".into(), "--nocapture".into()],
        }
    }

    #[test]
    fn harmless_process_fixture() {
        // This test is also invoked as a disposable executable by the process runner test.
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sample.txt");
        fs::write(&file, "fixture").unwrap();
        assert_eq!(fs::read_to_string(file).unwrap(), "fixture");
    }

    #[test]
    fn process_runner_uses_executable_and_individual_arguments() {
        let mut child = launch(&program()).expect("launch harmless test fixture");
        assert!(child.wait().unwrap().success());
        let mut invalid = program();
        invalid.executable = "relative-command".into();
        assert!(launch(&invalid).is_err());
        invalid = program();
        invalid.args.push("bad\0arg".into());
        assert!(launch(&invalid).is_err());
    }

    #[test]
    fn loopback_and_atomic_settings_round_trip() {
        assert!(loopback_url("http://127.0.0.1:8080/v1").is_ok());
        assert!(loopback_url("http://localhost:8080").is_ok());
        assert!(loopback_url("http://[::1]:8080").is_ok());
        for url in ["http://example.test:8080", "http://127.0.0.1@remote.test", "http://0.0.0.0:8080", "http://127.0.0.1/v1?key=x"] {
            assert!(loopback_url(url).is_err());
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("local-models.json");
        let cfg = IrisConfig::default();
        let entry = checked_entry(&cfg, &cfg.agents[0].id, Binding {
            endpoint_id: "custom:demo".into(), api_url: "http://127.0.0.1:8080/v1".into(), model: "demo/exact".into(),
        }, Settings { start: Some(program()), stop: None, group: "demo-gpu".into(), conflict_port: None }).unwrap();
        assert!(read_entries(&path).unwrap().is_empty());
        save_entries(&path, &[entry.clone()]).unwrap();
        assert_eq!(read_entries(&path).unwrap(), vec![entry]);
        save_entries(&path, &[]).unwrap();
        assert!(read_entries(&path).unwrap().is_empty());
        assert!(!path.with_extension("json.tmp").exists());
        fs::write(&path, "broken").unwrap();
        assert!(read_entries(&path).is_err());
    }

    #[test]
    fn profiles_sharing_one_server_are_one_running_model() {
        let entry = |agent: &str, url: &str, model: &str, stop: bool| Entry {
            agent_id: agent.into(), host_id: "local".into(), host_url: "http://127.0.0.1:8642".into(),
            profile: None, hermes_home: None, legacy_http: false,
            binding: Binding { endpoint_id: "lab".into(), api_url: url.into(), model: model.into() },
            settings: Settings { start: Some(program()), stop: stop.then(program), group: "gpu".into(), conflict_port: None },
        };
        let small_a = entry("agent-a", "http://127.0.0.1:8001/v1", "small", true);
        let small_b = entry("agent-b", "http://127.0.0.1:8001/v1", "small", true);
        let small_c = entry("agent-c", "http://127.0.0.1:8001/v1", "small", false);
        let large_b = entry("agent-b", "http://127.0.0.1:8002/v1", "large", true);
        let group = vec![&small_a, &small_c, &small_b, &large_b];
        // The requester's own entry owns the shared server.
        assert_eq!(owner_of(&group, &large_b, "http://127.0.0.1:8001/v1", "small"), Some(&small_b));
        // Without one, any entry that can stop it does, never one without a stop command.
        let other = entry("agent-d", "http://127.0.0.1:8002/v1", "large", true);
        let shared = vec![&small_c, &small_a];
        assert_eq!(owner_of(&shared, &other, "http://127.0.0.1:8001/v1", "small"), Some(&small_a));
        // A model no saved entry names is not adopted.
        assert_eq!(owner_of(&group, &large_b, "http://127.0.0.1:8001/v1", "unknown"), None);
    }

    #[test]
    fn only_turns_on_a_group_model_block_a_swap() {
        let models = HashSet::from(["small", "large"]);
        assert!(uses_group(&models, Some("small")));
        assert!(!uses_group(&models, Some("hosted/elsewhere")));
        // A turn whose model is not known is assumed to use the group.
        assert!(uses_group(&models, None));
        let listed = listed_sessions(&json!({"sessions":[
            {"session_id":"a","running":true,"model":"hosted/elsewhere"},
            {"session_id":"b","running":false,"model":"small"},
            {"session_id":"c","running":true,"model":""}
        ]})).unwrap();
        assert_eq!(listed["a"], (true, Some("hosted/elsewhere".to_string())));
        assert_eq!(listed["b"], (false, Some("small".to_string())));
        assert_eq!(listed["c"], (true, None));
        // A reply that may be incomplete, or a row without its running flag, is not trusted.
        assert!(listed_sessions(&json!({"sessions":[], "has_more":true})).is_none());
        assert!(listed_sessions(&json!({"sessions":[{"session_id":"a","model":"small"}]})).is_none());
        assert!(listed_sessions(&json!({})).is_none());
    }

    #[test]
    fn unload_counts_the_turns_it_would_interrupt() {
        let models = HashSet::from(["small"]);
        let listed = listed_sessions(&json!({"sessions":[
            {"session_id":"a","running":true,"model":"small"},
            {"session_id":"b","running":true,"model":"hosted/elsewhere"},
            {"session_id":"c","running":false,"model":"small"},
            {"session_id":"d","running":true,"model":""}
        ]})).unwrap();
        let chosen = |id: &str| (id == "d" || id == "e").then(|| "small".to_string());
        // `a` is listed and also just started: one turn, not two. `d` and `e` fall back to the
        // recorded choice. `f` has no known model and is assumed to use the server.
        assert_eq!(turns_using(&models, &listed, ["a", "e", "f"].into_iter(), chosen), 4);
        assert_eq!(turns_using(&models, &listed, std::iter::empty(), |_| Some("hosted/elsewhere".into())), 1);
        let keys = ["agent-a:run-1".to_string(), "agent-ab:run-2".to_string(), "agent-a:run-3".to_string()];
        assert_eq!(streams_of(keys.iter(), "agent-a"), 2);
        assert_eq!(streams_of(keys.iter(), "agent-ab"), 1);
        assert_eq!(streams_of(keys.iter(), "agent-b"), 0);
        // Consent to interrupt is explicit: a request without the field does not carry it.
        let apply: Request = serde_json::from_value(json!({"action":"apply","binding":{"endpointId":"lab","apiUrl":"http://127.0.0.1:8001/v1","model":"small"},
            "unload":true,"token":"t","allowConflict":false})).unwrap();
        assert!(matches!(apply, Request::Apply { allow_active_turns: false, .. }));
    }

    async fn probe_response(body: &'static str) -> Probe {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = [0; 4096];
            let size = socket.read(&mut bytes).await.unwrap();
            assert!(String::from_utf8_lossy(&bytes[..size]).starts_with("GET /v1/models "));
            let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let result = probe(&format!("http://{addr}/v1")).await;
        server.await.unwrap();
        result
    }

    #[tokio::test]
    async fn servers_are_probed_together() {
        // Each server holds its answer until the other has been asked too. Probed one after
        // the other, the first would use up its budget and read as unknown.
        let both_asked = std::sync::Arc::new(tokio::sync::Barrier::new(2));
        let mut urls = vec![];
        for id in ["demo/a", "demo/b"] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            urls.push((format!("http://{}/v1", listener.local_addr().unwrap()), id));
            let both_asked = both_asked.clone();
            tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let _ = socket.read(&mut [0; 4096]).await.unwrap();
                both_asked.wait().await;
                let body = format!(r#"{{"data":[{{"id":"{id}"}}]}}"#);
                let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                socket.write_all(response.as_bytes()).await.unwrap();
            });
        }
        let probes = probe_all(urls.iter().map(|(url, _)| url.as_str()).collect()).await;
        for (url, id) in &urls { assert_eq!(probes[url.as_str()], Probe::Served(id.to_string())); }
    }

    #[tokio::test]
    async fn conflict_port_reports_a_listener_on_either_address() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let number = listener.local_addr().unwrap().port();
        assert_eq!(conflict_listener(number).await, Some(true));
    }

    #[tokio::test]
    async fn health_requires_exact_single_model_and_rejects_ambiguous_payloads() {
        assert_eq!(probe_response(r#"{"data":[{"id":"demo/exact"}]}"#).await, Probe::Served("demo/exact".into()));
        assert_eq!(probe_response(r#"{"data":[{"id":"demo/other"}]}"#).await, Probe::Served("demo/other".into()));
        assert_eq!(probe_response(r#"{"data":[{"id":"demo/exact"},{"id":"demo/other"}]}"#).await, Probe::Unknown);
        assert_eq!(probe_response(r#"{"data":[]}"#).await, Probe::Unknown);
    }

    #[tokio::test]
    async fn shared_probe_client_reuses_keepalive_connection_for_ip_and_localhost() {
        use std::sync::{atomic::{AtomicUsize, Ordering}, Arc};

        async fn spawn_keepalive(model: &'static str) -> (u16, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let accepts = Arc::new(AtomicUsize::new(0));
            let accepts_srv = Arc::clone(&accepts);
            let handle = tokio::spawn(async move {
                loop {
                    let Ok((mut socket, _)) = listener.accept().await else { break; };
                    accepts_srv.fetch_add(1, Ordering::Relaxed);
                    tokio::spawn(async move {
                        let mut buf = [0u8; 4096];
                        loop {
                            let mut filled = 0;
                            let ok = loop {
                                match socket.read(&mut buf[filled..]).await {
                                    Ok(0) | Err(_) => break false,
                                    Ok(n) => {
                                        filled += n;
                                        if buf[..filled].windows(4).any(|w| w == b"\r\n\r\n") || filled == buf.len() { break true; }
                                    }
                                }
                            };
                            if !ok { break; }
                            let body = format!(r#"{{"data":[{{"id":"{model}"}}]}}"#);
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body}",
                                body.len()
                            );
                            if socket.write_all(resp.as_bytes()).await.is_err() { break; }
                        }
                    });
                }
            });
            (port, accepts, handle)
        }

        let (ip_port, ip_accepts, ip_srv) = spawn_keepalive("demo/ip").await;
        for _ in 0..5 {
            assert_eq!(probe(&format!("http://127.0.0.1:{ip_port}/v1")).await, Probe::Served("demo/ip".into()));
        }
        assert_eq!(ip_accepts.load(Ordering::Relaxed), 1, "expected IP loopback probes to reuse 1 keep-alive connection");
        ip_srv.abort();

        let (lh_port, lh_accepts, lh_srv) = spawn_keepalive("demo/localhost").await;
        for _ in 0..5 {
            assert_eq!(probe(&format!("http://localhost:{lh_port}/v1")).await, Probe::Served("demo/localhost".into()));
        }
        assert_eq!(lh_accepts.load(Ordering::Relaxed), 1, "expected localhost probes to resolve to 127.0.0.1 and reuse 1 connection");
        lh_srv.abort();
    }

    #[tokio::test]
    async fn probe_preserves_down_redirect_timeout_and_server_close_recovery() {
        use std::sync::{atomic::{AtomicUsize, Ordering}, Arc};

        // Closed port reports Probe::Down.
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed.local_addr().unwrap();
        drop(closed);
        assert_eq!(probe(&format!("http://{closed_addr}/v1")).await, Probe::Down);

        // Live non-HTTP listener reports Probe::Unknown (never Probe::Down).
        let raw = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let raw_addr = raw.local_addr().unwrap();
        let raw_srv = tokio::spawn(async move {
            while let Ok((mut socket, _)) = raw.accept().await {
                let _ = socket.write_all(b"NOT_HTTP\r\n").await;
                drop(socket);
            }
        });
        assert_eq!(probe(&format!("http://{raw_addr}/v1")).await, Probe::Unknown);
        raw_srv.abort();

        // Server drops keep-alive connection after first reply; next probe reconnects cleanly.
        let drop_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let drop_addr = drop_listener.local_addr().unwrap();
        let drop_accepts = Arc::new(AtomicUsize::new(0));
        let drop_accepts_srv = Arc::clone(&drop_accepts);
        let drop_srv = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = drop_listener.accept().await else { break; };
                drop_accepts_srv.fetch_add(1, Ordering::Relaxed);
                let mut buf = [0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let body = r#"{"data":[{"id":"demo/recover"}]}"#;
                let resp = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body}", body.len());
                let _ = socket.write_all(resp.as_bytes()).await;
                drop(socket);
            }
        });
        assert_eq!(probe(&format!("http://{drop_addr}/v1")).await, Probe::Served("demo/recover".into()));
        sleep(Duration::from_millis(20)).await;
        assert_eq!(probe(&format!("http://{drop_addr}/v1")).await, Probe::Served("demo/recover".into()));
        assert_eq!(drop_accepts.load(Ordering::Relaxed), 2);
        // Stopping the server after a keep-alive probe reports Probe::Down.
        drop_srv.abort();
        let _ = drop_srv.await;
        assert_eq!(probe(&format!("http://{drop_addr}/v1")).await, Probe::Down);

        // Redirects are never followed (Policy::none()).
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target.local_addr().unwrap();
        let target_hits = Arc::new(AtomicUsize::new(0));
        let target_hits_srv = Arc::clone(&target_hits);
        let target_srv = tokio::spawn(async move {
            if let Ok((mut socket, _)) = target.accept().await {
                target_hits_srv.fetch_add(1, Ordering::Relaxed);
                let _ = socket.read(&mut [0u8; 1024]).await;
            }
        });
        let redir = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let redir_addr = redir.local_addr().unwrap();
        let redir_srv = tokio::spawn(async move {
            if let Ok((mut socket, _)) = redir.accept().await {
                let _ = socket.read(&mut [0u8; 4096]).await;
                let resp = format!("HTTP/1.1 302 Found\r\nLocation: http://{target_addr}/v1/models\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                let _ = socket.write_all(resp.as_bytes()).await;
            }
        });
        assert_eq!(probe(&format!("http://{redir_addr}/v1")).await, Probe::Unknown);
        assert_eq!(target_hits.load(Ordering::Relaxed), 0);
        redir_srv.abort();
        target_srv.abort();

        // Per-request timeout aborts a hung server without poisoning sibling probes.
        let hung = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hung_addr = hung.local_addr().unwrap();
        let hung_srv = tokio::spawn(async move {
            if let Ok((_socket, _)) = hung.accept().await {
                sleep(Duration::from_secs(5)).await;
            }
        });
        let started = Instant::now();
        assert_eq!(probe_with_timeout(&format!("http://{hung_addr}/v1"), Duration::from_millis(120)).await, Probe::Unknown);
        assert!(started.elapsed() < Duration::from_secs(2));
        hung_srv.abort();

        assert_eq!(probe_response(r#"{"data":[{"id":"demo/after-timeout"}]}"#).await, Probe::Served("demo/after-timeout".into()));
    }
}

fn read_entries(path: &Path) -> Result<Vec<Entry>, String> {
    match fs::read(path) {
        Ok(bytes) => {
            let entries: Vec<Entry> = serde_json::from_slice(&bytes).map_err(|_| "Local model settings are invalid.")?;
            let mut identities = HashSet::new();
            if entries.iter().any(|entry| !identities.insert((&entry.agent_id, &entry.binding.endpoint_id))) {
                return Err("Local model settings contain duplicate endpoint bindings.".into());
            }
            Ok(entries)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(_) => Err("Could not read local model settings.".into()),
    }
}

fn save_entries(path: &Path, entries: &[Entry]) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(entries).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    crate::private_files::write(&tmp, bytes).and_then(|_| fs::rename(tmp, path)).map_err(|_| "Could not save local model settings.".into())
}

async fn verify_entry(state: &AppState, cfg: &IrisConfig, entry: &Entry) -> Result<(), String> {
    let checked = checked_entry(cfg, &entry.agent_id, entry.binding.clone(), entry.settings.clone())?;
    if &checked != entry { return Err("Local model settings no longer match the host profile.".into()); }
    let reply = request_endpoints(state, entry.agent_id.clone(), EndpointRequest::List).await?;
    let matches = reply.endpoints.iter().filter(|e| e.id == entry.binding.endpoint_id).collect::<Vec<_>>();
    if !reply.bridge_available || matches.len() != 1 || matches[0].api_url != entry.binding.api_url || matches[0].model != entry.binding.model {
        return Err(format!("Local model settings for {} no longer match the saved endpoint and model.", entry.agent_id));
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
enum Probe { Down, Served(String), Unknown }

async fn port(addr: SocketAddr) -> Option<bool> {
    match timeout(PROBE, TcpStream::connect(addr)).await {
        Ok(Ok(_)) => Some(true),
        Ok(Err(err)) if err.kind() == std::io::ErrorKind::ConnectionRefused => Some(false),
        _ => None,
    }
}

fn probe_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .resolve("localhost", SocketAddr::from(([127, 0, 0, 1], 0)))
            .timeout(PROBE)
            .pool_idle_timeout(Duration::from_secs(60))
            .build()
            .expect("local model probe client builds")
    })
}

fn is_connection_refused(err: &(dyn std::error::Error + 'static)) -> bool {
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(source) = current {
        if let Some(io_err) = source.downcast_ref::<std::io::Error>() {
            if io_err.kind() == std::io::ErrorKind::ConnectionRefused {
                return true;
            }
        }
        current = source.source();
    }
    false
}

async fn probe(base: &str) -> Probe {
    probe_with_timeout(base, PROBE).await
}

async fn probe_with_timeout(base: &str, request_timeout: Duration) -> Probe {
    let Ok((mut url, addr)) = loopback_url(base) else { return Probe::Unknown; };
    let path = if url.path().trim_end_matches('/').is_empty() { "/v1/models".into() } else { format!("{}/models", url.path().trim_end_matches('/')) };
    url.set_path(&path);
    let mut response = match probe_client().get(url).timeout(request_timeout).send().await {
        Ok(response) => response,
        Err(err) => {
            if is_connection_refused(&err) {
                return Probe::Down;
            }
            if !err.is_timeout() && port(addr).await == Some(false) {
                return Probe::Down;
            }
            return Probe::Unknown;
        }
    };
    if !response.status().is_success() { return Probe::Unknown; }
    let mut body = Vec::new();
    loop {
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(_) => return Probe::Unknown,
        };
        if body.len() + chunk.len() > 256 * 1024 { return Probe::Unknown; }
        body.extend_from_slice(&chunk);
    }
    let Ok(raw) = serde_json::from_slice::<Value>(&body) else { return Probe::Unknown; };
    let Some(rows) = raw.get("data").and_then(Value::as_array) else { return Probe::Unknown; };
    if rows.len() != 1 { return Probe::Unknown; }
    match rows[0].get("id").and_then(Value::as_str) {
        Some(id) if !id.is_empty() => Probe::Served(id.into()),
        _ => Probe::Unknown,
    }
}

async fn probe_all(urls: HashSet<&str>) -> HashMap<&str, Probe> {
    join_all(urls.into_iter().map(|url| async move { (url, probe(url).await) })).await.into_iter().collect()
}

/// Whether another app listens on `number` on either loopback address; `None` when unverifiable.
async fn conflict_listener(number: u16) -> Option<bool> {
    let (v4, v6) = tokio::join!(
        port(SocketAddr::from(([127, 0, 0, 1], number))),
        port(SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], number))),
    );
    match (v4, v6) {
        (Some(true), _) | (_, Some(true)) => Some(true),
        (Some(false), Some(false)) => Some(false),
        _ => None,
    }
}

/// Whether a turn on `model` uses a server of the GPU group. A turn whose model is not known is
/// assumed to: stopping a server under a running turn is the failure this check exists to prevent.
fn uses_group(models: &HashSet<&str>, model: Option<&str>) -> bool {
    model.is_none_or(|model| models.contains(model))
}

/// The sessions of one `session.list` reply: id to (running, model). `None` when the reply is
/// malformed or may be incomplete, so a running session could be missing from it.
fn listed_sessions(raw: &Value) -> Option<HashMap<String, (bool, Option<String>)>> {
    let rows = raw.get("sessions")?.as_array()?;
    if rows.len() >= 200 || raw.get("next_cursor").is_some_and(|cursor| !cursor.is_null()) || raw.get("has_more").and_then(Value::as_bool) == Some(true) { return None; }
    rows.iter().map(|row| Some((
        row.get("session_id")?.as_str()?.to_string(),
        (row.get("running")?.as_bool()?, row.get("model").and_then(Value::as_str).filter(|model| !model.is_empty()).map(str::to_string)),
    ))).collect()
}

/// The sessions among `started` and the running rows of `listed` whose turn uses one of `models`.
/// The gateway's row names the model; Iris's recorded choice (`chosen`) stands in when it does not.
fn turns_using<'a>(models: &HashSet<&str>, listed: &'a HashMap<String, (bool, Option<String>)>, started: impl Iterator<Item = &'a str>, chosen: impl Fn(&str) -> Option<String>) -> usize {
    let running = listed.iter().filter(|(_, (running, _))| *running).map(|(id, _)| id.as_str());
    started.chain(running).collect::<HashSet<_>>().into_iter().filter(|id| {
        let model = listed.get(*id).and_then(|(_, model)| model.clone()).or_else(|| chosen(id));
        uses_group(models, model.as_deref())
    }).count()
}

/// The streams of one profile among the stream keys (`<agentId>:<runId>`).
fn streams_of<'a>(keys: impl Iterator<Item = &'a String>, agent_id: &str) -> usize {
    let prefix = format!("{agent_id}:");
    keys.filter(|key| key.starts_with(&prefix)).count()
}

/// How many turns are running on one of `models` across the local profiles. Sessions on any other
/// model (a cloud provider, another GPU group) talk to a different server and are not counted.
async fn active_turns(state: &AppState, cfg: &IrisConfig, models: &HashSet<&str>) -> Result<usize, String> {
    let unknown = || "Could not verify that every local session is idle.".to_string();
    let late = |_| "Could not verify that every local session is idle: the gateway did not answer in time.".to_string();
    let local_agents: Vec<_> = cfg.agents.iter().filter(|agent| cfg.host_for_agent(&agent.id)
        .is_some_and(|(_, host)| crate::deploy::is_local_base_url(&host.base_url))).collect();
    // A stream is keyed by run, not session, so its model is not known here and it cannot be
    // matched to a session row.
    let streams: Vec<usize> = {
        let active = state.active_streams.lock().map_err(|_| unknown())?;
        local_agents.iter().map(|agent| streams_of(active.keys(), &agent.id)).collect()
    };
    let linked = &state.links.active_non_terminal_sessions();
    let counts = join_all(local_agents.into_iter().zip(streams).map(|(agent, streaming)| async move {
        let Some((_, host)) = cfg.host_for_agent(&agent.id) else { return Ok::<usize, String>(streaming); };
        let mut listed = HashMap::new();
        if host.uses_legacy_http_api() {
            let raw = timeout(GATEWAY, state.gateway.agent_json(cfg, &agent.id, reqwest::Method::GET, "/api/iris/sessions/running", None))
                .await.map_err(late)?.map_err(|_| unknown())?;
            for id in raw.get("session_ids").and_then(Value::as_array).ok_or_else(unknown)? {
                listed.insert(id.as_str().ok_or_else(unknown)?.to_string(), (true, None));
            }
        } else {
            let (link, profile) = state.links.host_link_for_agent(cfg, &agent.id).ok_or_else(unknown)?;
            let raw = link.rpc_call(profile.as_deref(), "session.list", json!({"scope":"live","limit":200,"include_hidden":true}), GATEWAY).await
                .map_err(|err| format!("Could not verify that every local session is idle: {err}"))?;
            listed = listed_sessions(&raw).ok_or_else(unknown)?;
        }
        // A turn Iris just started may not be marked running by the gateway yet.
        let started = linked.iter().filter(|session| session.agent_id == agent.id).map(|session| session.session_id.as_str());
        let sessions = turns_using(models, &listed, started, |id| state.gateway.session_model_choice(&agent.id, id).map(|choice| choice.model));
        // A streamed turn is also one of the profile's running sessions: the same turn seen
        // twice. The larger figure counts each turn once.
        Ok(streaming.max(sessions))
    })).await;
    counts.into_iter().sum()
}

/// Refuses while a turn is running on a model of `group`: a load or swap never stops a server
/// under a running turn. Unloading asks the user instead (`Plan::active_turns`).
async fn require_idle(state: &AppState, cfg: &IrisConfig, group: &[&Entry]) -> Result<(), String> {
    let models: HashSet<&str> = group.iter().map(|entry| entry.binding.model.as_str()).collect();
    if active_turns(state, cfg, &models).await? > 0 { return Err("A turn is active on a local model. Wait until that chat is idle.".into()); }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    token: String, current_model: Option<String>, requested_model: String, conflict_port: Option<u16>, unload: bool, ready: bool,
    /// Turns running on the model an unload would stop. The confirmation names them; a load or
    /// swap is refused instead, so this is 0 there.
    active_turns: usize,
}

/// The group entry that accounts for `model` served at `url`. Profiles sharing one server and
/// model are the same running model: prefer the requester's entry, then one with a stop command.
fn owner_of<'a>(group: &[&'a Entry], target: &Entry, url: &str, model: &str) -> Option<&'a Entry> {
    let candidates: Vec<&Entry> = group.iter().copied().filter(|e| e.binding.api_url == url && e.binding.model == model).collect();
    candidates.iter().find(|e| e.agent_id == target.agent_id)
        .or_else(|| candidates.iter().find(|e| e.settings.stop.is_some()))
        .or(candidates.first()).copied()
}

async fn inspect(state: &AppState, cfg: &IrisConfig, entries: &[Entry], target: &Entry, unload: bool) -> Result<(Plan, Option<Entry>), String> {
    let group: Vec<_> = entries.iter().filter(|e| e.settings.group == target.settings.group).collect();
    // Only the requested entry is verified against its profile here; the running one is verified
    // below. Other profiles' entries only name servers to probe, so one profile's unrelated
    // gateway hiccup cannot block another profile's load.
    verify_entry(state, cfg, target).await?;
    let (probes, conflict) = tokio::join!(
        probe_all(group.iter().map(|entry| entry.binding.api_url.as_str()).collect()),
        OptionFuture::from(target.settings.conflict_port.filter(|_| !unload).map(conflict_listener)),
    );
    // An occupied endpoint is actionable only if a member of this group accounts for it. Several
    // profiles may save the same server and model: that is one running model, not a conflict.
    // Prefer the requester's own entry, then any entry that can stop it.
    let mut running = Vec::new();
    for (url, status) in &probes {
        match status {
            Probe::Down => {},
            Probe::Served(model) => {
                let chosen = owner_of(&group, target, url, model)
                    .ok_or("The endpoint is serving a model that is not saved in this GPU group.")?;
                running.push(chosen.clone());
            }
            Probe::Unknown => return Err("Could not verify local endpoint state.".into()),
        }
    }
    if running.len() > 1 { return Err("Multiple models in the GPU group are running. Resolve the conflict first.".into()); }
    let current = running.pop();
    let ready = current.as_ref().is_some_and(|e| e.binding.api_url == target.binding.api_url && e.binding.model == target.binding.model);
    if let Some(ref running) = current { if !ready { verify_entry(state, cfg, running).await?; } }
    let active_turns = if unload {
        active_turns(state, cfg, &HashSet::from([target.binding.model.as_str()])).await?
    } else {
        if !ready { require_idle(state, cfg, &group).await?; }
        0
    };
    if unload && !ready { return Err("The requested model is not verified as running.".into()); }
    if !unload && !ready && target.settings.start.is_none() { return Err("No start command is configured for this model.".into()); }
    if (unload || !ready) && current.as_ref().is_some_and(|e| e.settings.stop.is_none()) { return Err("The running model has no stop command.".into()); }
    let conflict_port = if !unload && !ready {
        match conflict {
            Some(Some(true)) => target.settings.conflict_port,
            Some(None) => return Err("Could not verify the other app's conflict port.".into()),
            Some(Some(false)) | None => None,
        }
    } else { None };
    let token = format!("{:x}", Sha256::digest(serde_json::to_vec(&(&group, &current, &target.binding, unload, conflict_port)).map_err(|e| e.to_string())?));
    Ok((Plan { token, current_model: current.as_ref().map(|e| e.binding.model.clone()), requested_model: target.binding.model.clone(), conflict_port, unload, ready, active_turns }, current))
}

fn launch(program: &Program) -> Result<Child, String> {
    validate_program(program)?;
    let mut command = Command::new(&program.executable);
    command.args(&program.args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)] { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
    command.spawn().map_err(|_| "Could not launch the configured executable.".into())
}

async fn wait_for(entry: &Entry, program: &Program, starting: bool) -> Result<(), String> {
    let mut child = launch(program)?;
    let deadline = Instant::now() + WAIT;
    let result = loop {
        let exited = match child.try_wait() {
            Ok(status) => status,
            Err(_) => break Err("Could not read command status.".into()),
        };
        if exited.is_some_and(|s| !s.success()) { break Err("The configured command failed.".into()); }
        let observed = probe(&entry.binding.api_url).await;
        if starting && observed == Probe::Served(entry.binding.model.clone()) || !starting && exited.is_some() && observed == Probe::Down { break Ok(()); }
        if Instant::now() >= deadline { break Err(if starting { "Timed out waiting for the exact model ID." } else { "Timed out verifying that the server stopped." }.into()); }
        sleep(POLL).await;
    };
    // Only terminate a command we launched ourselves if it has failed to settle.
    // Otherwise a timed-out launcher could start or stop a server during another operation.
    if result.is_err() && child.try_wait().ok().flatten().is_none() {
        let _ = child.kill();
    }
    // A successful launcher may remain running as the server. Reap without blocking Iris.
    std::thread::spawn(move || { let _ = child.wait(); });
    result
}

#[tauri::command]
pub async fn local_model_runtime(state: IrisState<'_, AppState>, agent_id: String, request: Request) -> Result<Value, String> {
    // A load or unload holds the write lock for as long as the server takes, which can be minutes.
    // Listing only reads saved settings and probes ports, so it takes no lock: the picker keeps
    // showing status and progress during an operation instead of an error.
    let _write = if matches!(&request, Request::Save { .. } | Request::Apply { .. }) {
        Some(state.local_model_lock.try_write().map_err(|_| "A message is being sent or another local model operation is in progress. Try again shortly.")?)
    } else { None };
    let _read = if matches!(&request, Request::Plan { .. }) {
        Some(state.local_model_lock.try_read().map_err(|_| "A local model is loading or unloading. Wait for it to finish.")?)
    } else { None };
    let cfg = state.snapshot_config()?;
    let path = state.config_path.with_file_name("local-models.json");
    let mut entries = read_entries(&path)?;
    let available = cfg.host_for_agent(&agent_id).is_some_and(|(_, host)| crate::deploy::is_local_base_url(&host.base_url) && loopback_url(&host.base_url).is_ok());
    if let Request::List { probe: check } = request {
        let mut rows: Vec<Value> = vec![];
        if available {
            let (state, cfg, agent_id) = (&state, &cfg, &agent_id);
            rows = join_all(entries.iter().filter(|e| &e.agent_id == agent_id).map(|entry| async move {
                let stale = !checked_entry(cfg, agent_id, entry.binding.clone(), entry.settings.clone()).is_ok_and(|checked| checked == *entry);
                let mut row = serde_json::to_value(entry).map_err(|e| e.to_string())?;
                row["stale"] = json!(stale);
                if check {
                    let status = if !stale && verify_entry(state, cfg, entry).await.is_ok() {
                        match probe(&entry.binding.api_url).await {
                            Probe::Served(model) if model == entry.binding.model => "Ready",
                            Probe::Down => "Stopped",
                            _ => "Unverified",
                        }
                    } else { "Unverified" };
                    row["status"] = json!(status);
                }
                Ok::<Value, String>(row)
            })).await.into_iter().collect::<Result<_, _>>()?;
        }
        return Ok(json!({"available":available,"entries":rows}));
    }
    if !available { return Err("Local model commands require a loopback desktop host.".into()); }
    match request {
        Request::Save { binding, settings } => {
            let entry = if let Some(settings) = settings {
                let entry = checked_entry(&cfg, &agent_id, binding.clone(), settings)?;
                verify_entry(&state, &cfg, &entry).await?;
                Some(entry)
            } else { None };
            entries.retain(|e| e.agent_id != agent_id || e.binding.endpoint_id != binding.endpoint_id);
            entries.extend(entry);
            save_entries(&path, &entries)?;
            Ok(json!({"available":true,"entries":entries.iter().filter(|e| e.agent_id == agent_id).collect::<Vec<_>>()}))
        }
        Request::Plan { ref binding, unload } | Request::Apply { ref binding, unload, .. } => {
            let mut matching = entries.iter().filter(|e| e.agent_id == agent_id && &e.binding == binding);
            let target = matching.next().ok_or("No current local model configuration for this endpoint.")?;
            if matching.next().is_some() { return Err("Ambiguous local model configuration.".into()); }
            let (plan, current) = inspect(&state, &cfg, &entries, target, unload).await?;
            if let Request::Apply { ref token, allow_conflict, allow_active_turns, .. } = request {
                if token != &plan.token || (plan.conflict_port.is_some() && !allow_conflict) { return Err("Local model state changed. Review the action again.".into()); }
                if state.snapshot_config()? != cfg { return Err("Host configuration changed. Review the action again.".into()); }
                if plan.ready && !unload { return Ok(json!({"ready":true})); }
                let group: Vec<&Entry> = entries.iter().filter(|e| e.settings.group == target.settings.group).collect();
                // The plan above was computed inside this call, so its count is current.
                if !unload { require_idle(&state, &cfg, &group).await?; }
                else if plan.active_turns > 0 && !allow_active_turns { return Err("A chat started a turn on this model. Review the action again.".into()); }
                if let Some(ref current) = current {
                    verify_entry(&state, &state.snapshot_config()?, current).await?;
                    if probe(&current.binding.api_url).await != Probe::Served(current.binding.model.clone()) {
                        return Err("The running model changed before unloading. Review the action again.".into());
                    }
                    state.emit_event("iris://local-model-progress", &json!({"agentId":agent_id,"endpointId":binding.endpoint_id,"phase":"Unloading"}));
                    wait_for(current, current.settings.stop.as_ref().ok_or("No stop command.")?, false).await?;
                }
                if !unload {
                    // With nothing running, the plan above already verified every server of the group as stopped.
                    if current.is_some() {
                        let (after, running) = inspect(&state, &state.snapshot_config()?, &entries, target, false).await?;
                        if running.is_some() || (after.conflict_port.is_some() && after.conflict_port != plan.conflict_port) {
                            return Err("Local model conflicts changed during unloading. Review the action again.".into());
                        }
                        require_idle(&state, &state.snapshot_config()?, &group).await?;
                    }
                    state.emit_event("iris://local-model-progress", &json!({"agentId":agent_id,"endpointId":binding.endpoint_id,"phase":"Starting"}));
                    wait_for(target, target.settings.start.as_ref().ok_or("No start command.")?, true).await?;
                    verify_entry(&state, &state.snapshot_config()?, target).await?;
                    if probe(&target.binding.api_url).await != Probe::Served(target.binding.model.clone()) {
                        return Err("The requested model could not be verified after starting.".into());
                    }
                }
                Ok(json!({"ready":!unload}))
            } else { serde_json::to_value(plan).map_err(|e| e.to_string()) }
        }
        Request::List { .. } => unreachable!(),
    }
}
