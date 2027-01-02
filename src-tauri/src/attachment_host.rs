//! What an agent's host can do with attachments, and getting a file onto a host on another
//! computer.
//!
//! All three calls go to routes of the optional `iris-gateway-bridge` plugin. A gateway without it
//! answers 404, which is reported as "not available", never as an error: pictures and small text
//! files still travel inside the message itself.
//!
//! The bearer token is attached in `GatewayClient` and never returned. A file is streamed from
//! disk with chunked transfer encoding; it is never read whole into memory, and its bytes never
//! pass through the webview.

use crate::attachments::StagedAttachment;
use crate::config::IrisConfig;
use crate::deploy::is_local_base_url;
use crate::gateway::{GatewayClient, GatewayError};
use crate::secret_files::open_attached;
use futures_util::StreamExt;
use reqwest::Method;
use serde::Serialize;
use serde_json::Value;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

const CAPABILITIES_ROUTE: &str = "/api/iris/attachments/capabilities";
const UPLOAD_ROUTE: &str = "/api/iris/attachments/uploads";
const VISION_ROUTE: &str = "/api/iris/models/vision";
const MAX_PATH_CHARS: usize = 4096;
/// Bytes sent between two progress reports, at least.
const PROGRESS_STEP: u64 = 256 * 1024;

/// What the host of one agent can do with attachments.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostCapabilities {
    /// The gateway address is a loopback address: files are opened where they are.
    pub local: bool,
    /// The host answered. False when it is offline or rejected the token.
    pub reachable: bool,
    /// The bridge plugin serves the attachment routes.
    pub bridge: bool,
    /// Files can be uploaded to the host (remote hosts need this for anything but pictures and
    /// small text files).
    pub uploads: bool,
    pub max_upload_bytes: Option<u64>,
    /// The project folder can be searched (always true on this computer).
    pub project_files: bool,
    /// The host can say whether a model accepts pictures.
    pub vision_lookup: bool,
    /// Attachments can go with a steer of a running turn. A steer reaches the agent as text, so
    /// each picture is first put on the host, and the steer names its path there. Over the HTTP
    /// API that needs the bridge's upload route; over the session connection Hermes stores the
    /// picture itself.
    pub steer_attachments: bool,
}

fn no_bridge(local: bool, reachable: bool) -> HostCapabilities {
    HostCapabilities {
        local,
        reachable,
        bridge: false,
        uploads: false,
        max_upload_bytes: None,
        project_files: local,
        vision_lookup: false,
        steer_attachments: false,
    }
}

/// Rebuild the plugin's answer from an allow-list of fields.
pub fn parse_capabilities(body: &Value, local: bool) -> HostCapabilities {
    let uploads = body.pointer("/uploads/enabled").and_then(Value::as_bool).unwrap_or(false);
    HostCapabilities {
        local,
        reachable: true,
        bridge: true,
        uploads,
        max_upload_bytes: body
            .pointer("/uploads/max_bytes")
            .and_then(Value::as_u64)
            .filter(|_| uploads),
        project_files: local || body.get("files").and_then(Value::as_bool).unwrap_or(false),
        vision_lookup: body.get("vision").and_then(Value::as_bool).unwrap_or(false),
        steer_attachments: uploads,
    }
}

pub async fn host_capabilities(gateway: &GatewayClient, cfg: &IrisConfig, agent_id: &str) -> Result<HostCapabilities, String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    let local = is_local_base_url(&host.base_url);
    match gateway.agent_call_raw(cfg, agent_id, Method::GET, CAPABILITIES_ROUTE, &[]).await {
        Ok((status, body)) if (200..300).contains(&status) && body.get("bridge").is_some() => {
            Ok(parse_capabilities(&body, local))
        }
        // Any other answer means the route is not there (or not this plugin's).
        Ok(_) => Ok(no_bridge(local, true)),
        Err(_) => Ok(no_bridge(local, false)),
    }
}

fn is_safe_slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | ':' | '@' | '[' | ']' | '+'))
}

/// Whether a model accepts pictures, as far as the host knows: `Some(true)`, `Some(false)`, or
/// `None` when it cannot tell (including a host without the plugin).
pub async fn model_supports_vision(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    provider: &str,
    model: &str,
) -> Option<bool> {
    let (provider, model) = (provider.trim(), model.trim());
    if !is_safe_slug(provider) || !is_safe_slug(model) {
        return None;
    }
    let query = [("provider", provider), ("model", model)];
    match gateway.agent_call_raw(cfg, agent_id, Method::GET, VISION_ROUTE, &query).await {
        Ok((status, body)) if (200..300).contains(&status) => body.get("supports_vision").and_then(Value::as_bool),
        _ => None,
    }
}

fn error_message(body: &Value) -> Option<String> {
    body.pointer("/error/message")
        .and_then(Value::as_str)
        .map(|m| m.chars().take(300).collect())
}

fn describe_gateway_error(err: &GatewayError) -> String {
    match err {
        GatewayError::MissingSecret { .. } => {
            "No access token is stored for this host. Add one under Settings → Gateways.".to_string()
        }
        GatewayError::Http(_) => "The host did not answer. Check that its gateway is running.".to_string(),
        other => other.to_string(),
    }
}

/// Turn the upload route's answer into the path of the copy on the host, or a message to show.
pub fn classify_upload_response(status: u16, body: &Value, name: &str) -> Result<String, String> {
    if (200..300).contains(&status) {
        return body
            .get("path")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty() && p.chars().count() <= MAX_PATH_CHARS && !p.contains('\0'))
            .map(ToString::to_string)
            .ok_or_else(|| "The host sent an answer Iris could not read.".to_string());
    }
    let from_bridge = body.pointer("/error/type").and_then(Value::as_str) == Some("iris_bridge_error");
    Err(match status {
        413 => format!("\"{name}\" is larger than this host accepts."),
        401 | 403 => "The host rejected the access token.".to_string(),
        404 | 405 | 501 if !from_bridge => {
            "This host cannot receive files yet: its gateway has no Iris bridge plugin, or an older one. Pictures and small text files can still be sent."
                .to_string()
        }
        _ => error_message(body).unwrap_or_else(|| format!("The host answered with HTTP {status}.")),
    })
}

/// Stream a staged file to the agent's host. `on_progress` is called with the bytes sent so far.
/// Resolves with the absolute path of the copy on that host.
pub async fn upload_file<F>(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    staged: &StagedAttachment,
    on_progress: F,
) -> Result<String, String>
where
    F: Fn(u64) + Send + Sync + 'static,
{
    let file = open_attached(Path::new(&staged.path))
        .map(tokio::fs::File::from_std)
        .map_err(|e| format!("\"{}\" could not be read: {e}", staged.name))?;
    let sent = Arc::new(AtomicU64::new(0));
    let reported = Arc::new(AtomicU64::new(0));
    let stream = tokio_util::io::ReaderStream::with_capacity(file, 64 * 1024).map(move |chunk| {
        if let Ok(bytes) = &chunk {
            let total = sent.fetch_add(bytes.len() as u64, Ordering::Relaxed) + bytes.len() as u64;
            if total - reported.load(Ordering::Relaxed) >= PROGRESS_STEP {
                reported.store(total, Ordering::Relaxed);
                on_progress(total);
            }
        }
        chunk
    });
    let query = [("name", staged.name.as_str())];
    let (status, body) = gateway
        .agent_upload(cfg, agent_id, UPLOAD_ROUTE, &query, reqwest::Body::wrap_stream(stream))
        .await
        .map_err(|e| describe_gateway_error(&e))?;
    classify_upload_response(status, &body, &staged.name)
}

/// Put a picture of a steer on the agent's host and answer with its path there.
///
/// `kind=picture` asks the bridge to keep it where Hermes's vision tool may read it, also when the
/// agent's commands run in a sandbox (the media cache of the Hermes home). An older bridge does
/// not know the parameter and keeps it with the other uploads, which a vision tool reads when the
/// agent runs directly on the host.
pub async fn upload_picture(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    name: &str,
    bytes: Vec<u8>,
) -> Result<String, String> {
    let query = [("name", name), ("kind", "picture")];
    // Chunked, like a file, so the gateway's size check on Content-Length is not what decides.
    let stream = futures_util::stream::once(async move { Ok::<_, std::io::Error>(bytes) });
    let (status, body) = gateway
        .agent_upload(cfg, agent_id, UPLOAD_ROUTE, &query, reqwest::Body::wrap_stream(stream))
        .await
        .map_err(|e| describe_gateway_error(&e))?;
    classify_upload_response(status, &body, name)
}

/// Remove an uploaded copy that was never sent. Best effort: the plugin also clears old uploads.
pub async fn delete_upload(gateway: &GatewayClient, cfg: &IrisConfig, agent_id: &str, path: &str) {
    let _ = gateway
        .agent_call_raw(cfg, agent_id, Method::DELETE, UPLOAD_ROUTE, &[("path", path)])
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attachments::AttachmentStore;
    use crate::secrets::MemorySecretStore;
    use std::sync::Mutex;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const TOKEN: &str = "test-secret-123456";

    /// What the scripted gateway saw of the last upload.
    #[derive(Default)]
    struct Seen {
        chunked: bool,
        content_length: bool,
        body: Vec<u8>,
        target: String,
    }

    fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
        haystack.windows(needle.len()).position(|w| w == needle)
    }

    /// Decode a chunked body. Returns `None` until the terminating chunk has arrived.
    fn decode_chunked(mut raw: &[u8]) -> Option<Vec<u8>> {
        let mut out = Vec::new();
        loop {
            let line_end = find(raw, b"\r\n")?;
            let size = usize::from_str_radix(std::str::from_utf8(&raw[..line_end]).ok()?.trim(), 16).ok()?;
            raw = &raw[line_end + 2..];
            if size == 0 {
                return Some(out);
            }
            if raw.len() < size + 2 {
                return None;
            }
            out.extend_from_slice(&raw[..size]);
            raw = &raw[size + 2..];
        }
    }

    /// Minimal gateway. `mode`: `bridge` serves the plugin routes, `plain` has none of them,
    /// `full` refuses uploads as too large.
    async fn spawn_gateway(mode: &'static str, seen: Arc<Mutex<Seen>>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { break };
                let seen = Arc::clone(&seen);
                tokio::spawn(async move {
                    let mut raw = Vec::new();
                    let mut buf = vec![0u8; 65536];
                    let (head, mut body) = loop {
                        let n = socket.read(&mut buf).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        raw.extend_from_slice(&buf[..n]);
                        if let Some(end) = find(&raw, b"\r\n\r\n") {
                            break (String::from_utf8_lossy(&raw[..end]).to_string(), raw[end + 4..].to_vec());
                        }
                    };
                    let lower = head.to_ascii_lowercase();
                    let mut first = head.split_whitespace();
                    let method = first.next().unwrap_or("").to_string();
                    let target = first.next().unwrap_or("/").to_string();
                    let authed = lower.contains(&format!("authorization: bearer {TOKEN}"));
                    let chunked = lower.contains("transfer-encoding: chunked");

                    let mut payload = Vec::new();
                    if method == "PUT" && chunked {
                        loop {
                            if let Some(decoded) = decode_chunked(&body) {
                                payload = decoded;
                                break;
                            }
                            let n = socket.read(&mut buf).await.unwrap_or(0);
                            if n == 0 {
                                break;
                            }
                            body.extend_from_slice(&buf[..n]);
                        }
                    }

                    let bridge_error = |code: &str| {
                        format!(r#"{{"error":{{"message":"detail","type":"iris_bridge_error","code":"{code}"}}}}"#)
                    };
                    let (status, answer) = if !authed {
                        ("401 Unauthorized", r#"{"error":{"message":"Unauthorized"}}"#.to_string())
                    } else if mode == "plain" {
                        ("404 Not Found", r#"{"error":{"message":"Not found"}}"#.to_string())
                    } else if method == "GET" && target.starts_with("/p/research/api/iris/attachments/capabilities") {
                        (
                            "200 OK",
                            r#"{"bridge":{"version":1},"uploads":{"enabled":true,"max_bytes":268435456},"files":true,"vision":true,"separator":"/","extra":"ignored"}"#.to_string(),
                        )
                    } else if method == "GET" && target.starts_with("/p/research/api/iris/models/vision") {
                        let verdict = if target.contains("model=alpha-vision") {
                            "true"
                        } else if target.contains("model=alpha-text") {
                            "false"
                        } else {
                            "null"
                        };
                        ("200 OK", format!(r#"{{"supports_vision":{verdict}}}"#))
                    } else if method == "PUT" && target.starts_with("/p/research/api/iris/attachments/uploads") {
                        if let Ok(mut guard) = seen.lock() {
                            *guard = Seen {
                                chunked,
                                content_length: lower.contains("content-length:"),
                                body: payload,
                                target: target.clone(),
                            };
                        }
                        if mode == "full" {
                            ("413 Payload Too Large", bridge_error("too_large"))
                        } else {
                            (
                                "201 Created",
                                r#"{"path":"/srv/hermes/attachments/iris_0123456789ab_report.pdf","name":"report.pdf","size":1}"#.to_string(),
                            )
                        }
                    } else if method == "DELETE" && target.starts_with("/p/research/api/iris/attachments/uploads") {
                        if let Ok(mut guard) = seen.lock() {
                            guard.target = target.clone();
                        }
                        ("200 OK", r#"{"deleted":true}"#.to_string())
                    } else {
                        ("404 Not Found", r#"{"error":{"message":"Not found"}}"#.to_string())
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                        answer.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        format!("http://{addr}")
    }

    /// A config whose only agent is `agent-alpha`, profile `research`, on a host at `base_url`.
    fn setup(base_url: &str, token: &str) -> (GatewayClient, IrisConfig) {
        let mut cfg = IrisConfig::default();
        cfg.hosts[0].id = "host-remote".to_string();
        cfg.hosts[0].secret_ref = "iris:host:host-remote".to_string();
        cfg.hosts[0].base_url = base_url.to_string();
        cfg.agents[0].id = "agent-alpha".to_string();
        cfg.agents[0].host_id = "host-remote".to_string();
        cfg.agents[0].profile = Some("research".to_string());
        let client = GatewayClient::new(Arc::new(
            MemorySecretStore::new().with_secret("iris:host:host-remote", token),
        ));
        (client, cfg)
    }

    #[test]
    fn capabilities_are_rebuilt_from_allow_listed_fields() {
        let body = serde_json::json!({
            "bridge": {"version": 1},
            "uploads": {"enabled": true, "max_bytes": 1024, "dir": "/srv/hermes/attachments"},
            "files": true,
            "vision": false
        });
        let remote = parse_capabilities(&body, false);
        assert!(remote.bridge && remote.uploads && remote.project_files && !remote.vision_lookup);
        assert_eq!(remote.max_upload_bytes, Some(1024));
        assert!(!serde_json::to_string(&remote).unwrap().contains("/srv/hermes"));

        // An older plugin that only announces itself offers nothing on another computer, but a
        // project on this computer can always be searched.
        let bare = serde_json::json!({"bridge": {"version": 1}});
        assert!(!parse_capabilities(&bare, false).project_files);
        assert!(parse_capabilities(&bare, true).project_files);
        assert_eq!(parse_capabilities(&bare, false).max_upload_bytes, None);
    }

    #[tokio::test]
    async fn capabilities_come_from_the_agents_profile_and_degrade_without_the_plugin() {
        let seen = Arc::new(Mutex::new(Seen::default()));
        let (client, cfg) = setup(&spawn_gateway("bridge", Arc::clone(&seen)).await, TOKEN);
        let caps = host_capabilities(&client, &cfg, "agent-alpha").await.unwrap();
        // The scripted gateway listens on a loopback address, so the host counts as this computer.
        assert!(caps.local && caps.reachable && caps.bridge && caps.uploads && caps.vision_lookup);

        let (client, cfg) = setup(&spawn_gateway("plain", Arc::clone(&seen)).await, TOKEN);
        let plain = host_capabilities(&client, &cfg, "agent-alpha").await.unwrap();
        assert!(plain.reachable && !plain.bridge && !plain.uploads && plain.project_files);

        let closed = crate::loopback::test_support::ClosedLoopbackPort::reserve().await;
        let addr = closed.v4_addr();
        let (client, cfg) = setup(&format!("http://{addr}"), TOKEN);
        let offline = host_capabilities(&client, &cfg, "agent-alpha").await.unwrap();
        assert!(!offline.reachable && !offline.bridge);
        drop(closed);

        assert!(host_capabilities(&client, &cfg, "agent-gone").await.is_err());
    }

    #[tokio::test]
    async fn vision_is_true_false_or_unknown() {
        let seen = Arc::new(Mutex::new(Seen::default()));
        let (client, cfg) = setup(&spawn_gateway("bridge", Arc::clone(&seen)).await, TOKEN);
        assert_eq!(model_supports_vision(&client, &cfg, "agent-alpha", "provider-alpha", "alpha-vision").await, Some(true));
        assert_eq!(model_supports_vision(&client, &cfg, "agent-alpha", "provider-alpha", "alpha-text").await, Some(false));
        assert_eq!(model_supports_vision(&client, &cfg, "agent-alpha", "provider-alpha", "alpha-unknown").await, None);
        assert_eq!(model_supports_vision(&client, &cfg, "agent-alpha", "", "alpha-vision").await, None);
        assert_eq!(model_supports_vision(&client, &cfg, "agent-alpha", "provider alpha", "x y").await, None);

        let (client, cfg) = setup(&spawn_gateway("plain", Arc::clone(&seen)).await, TOKEN);
        assert_eq!(model_supports_vision(&client, &cfg, "agent-alpha", "provider-alpha", "alpha-vision").await, None);
    }

    #[tokio::test]
    async fn a_file_is_streamed_to_the_host_in_chunks_with_progress() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let file = dir.path().join("report.pdf");
        // Larger than one progress step, with content that would show any reordering.
        let content: Vec<u8> = (0..700_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&file, &content).unwrap();
        let staged = store.stage_path(&file.display().to_string(), "upload").unwrap().unwrap();

        let seen = Arc::new(Mutex::new(Seen::default()));
        let (client, cfg) = setup(&spawn_gateway("bridge", Arc::clone(&seen)).await, TOKEN);
        let progress = Arc::new(Mutex::new(Vec::<u64>::new()));
        let sink = Arc::clone(&progress);
        let path = upload_file(&client, &cfg, "agent-alpha", &staged, move |sent| sink.lock().unwrap().push(sent))
            .await
            .expect("uploaded");
        assert_eq!(path, "/srv/hermes/attachments/iris_0123456789ab_report.pdf");

        let seen = seen.lock().unwrap();
        assert!(seen.chunked, "the body must be chunked so the gateway's size check on Content-Length is not hit");
        assert!(!seen.content_length);
        assert_eq!(seen.body.len(), content.len());
        assert!(seen.body == content, "the bytes arrive unchanged");
        assert!(seen.target.contains("name=report.pdf"), "{}", seen.target);

        let reports = progress.lock().unwrap();
        assert!(!reports.is_empty());
        assert!(reports.windows(2).all(|w| w[0] < w[1]));
        assert!(*reports.last().unwrap() <= content.len() as u64);
    }

    #[tokio::test]
    async fn a_steers_picture_is_uploaded_as_a_picture() {
        let seen = Arc::new(Mutex::new(Seen::default()));
        let (client, cfg) = setup(&spawn_gateway("bridge", Arc::clone(&seen)).await, TOKEN);
        let path = upload_picture(&client, &cfg, "agent-alpha", "shot.png", vec![9, 8, 7]).await.expect("uploaded");
        assert_eq!(path, "/srv/hermes/attachments/iris_0123456789ab_report.pdf");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.body, vec![9, 8, 7]);
        assert!(seen.target.contains("name=shot.png") && seen.target.contains("kind=picture"), "{}", seen.target);

        let (client, cfg) = setup(&spawn_gateway("plain", Arc::new(Mutex::new(Seen::default()))).await, TOKEN);
        let refused = upload_picture(&client, &cfg, "agent-alpha", "shot.png", vec![1]).await.unwrap_err();
        assert!(refused.contains("no Iris bridge plugin"), "{refused}");
    }

    #[test]
    fn a_steer_takes_attachments_only_where_the_bridge_takes_uploads() {
        let with = serde_json::json!({"bridge": {"version": 1}, "uploads": {"enabled": true}});
        let without = serde_json::json!({"bridge": {"version": 1}, "uploads": {"enabled": false}});
        assert!(parse_capabilities(&with, false).steer_attachments);
        assert!(!parse_capabilities(&without, true).steer_attachments);
        assert!(!no_bridge(true, true).steer_attachments);
    }

    #[tokio::test]
    async fn upload_failures_are_worded_for_the_user() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let staged = store.stage_bytes("report.pdf", b"%PDF-1.7 demo", "upload").unwrap();
        let seen = Arc::new(Mutex::new(Seen::default()));

        let (client, cfg) = setup(&spawn_gateway("plain", Arc::clone(&seen)).await, TOKEN);
        let absent = upload_file(&client, &cfg, "agent-alpha", &staged, |_| {}).await.unwrap_err();
        assert!(absent.contains("bridge plugin"), "{absent}");

        let (client, cfg) = setup(&spawn_gateway("full", Arc::clone(&seen)).await, TOKEN);
        let too_large = upload_file(&client, &cfg, "agent-alpha", &staged, |_| {}).await.unwrap_err();
        assert!(too_large.contains("larger than this host accepts"), "{too_large}");

        let (client, cfg) = setup(&spawn_gateway("bridge", Arc::clone(&seen)).await, "wrong-token");
        let rejected = upload_file(&client, &cfg, "agent-alpha", &staged, |_| {}).await.unwrap_err();
        assert!(rejected.contains("rejected the access token"), "{rejected}");

        let mut gone = staged.clone();
        gone.path = dir.path().join("gone.pdf").display().to_string();
        let (client, cfg) = setup(&spawn_gateway("bridge", Arc::clone(&seen)).await, TOKEN);
        assert!(upload_file(&client, &cfg, "agent-alpha", &gone, |_| {}).await.unwrap_err().contains("could not be read"));

        assert_eq!(
            classify_upload_response(200, &serde_json::json!({"name": "x"}), "report.pdf").unwrap_err(),
            "The host sent an answer Iris could not read."
        );
    }

    #[tokio::test]
    async fn secret_and_network_files_are_refused_before_uploading() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let template = store.stage_bytes("notes.txt", b"hello", "upload").unwrap();
        let seen = Arc::new(Mutex::new(Seen::default()));
        let (client, cfg) = setup(&spawn_gateway("bridge", Arc::clone(&seen)).await, TOKEN);

        for (rel, content) in [
            (".env", "TOKEN=demo"),
            (".ssh/id_rsa", "invented-ssh-key"),
            (".aws/credentials", "[default]\naws_secret_access_key=demo"),
            (".codex/auth.json", r#"{"token":"demo"}"#),
        ] {
            let file = dir.path().join(rel);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, content).unwrap();
            let mut staged = template.clone();
            staged.name = file.file_name().unwrap().to_string_lossy().into_owned();
            staged.path = file.display().to_string();
            let err = upload_file(&client, &cfg, "agent-alpha", &staged, |_| {}).await.unwrap_err();
            assert!(err.contains("could not be read"), "{rel}: {err}");
        }

        let mut unc = template.clone();
        unc.path = r"\\fileserver\share\notes.txt".to_string();
        let err = upload_file(&client, &cfg, "agent-alpha", &unc, |_| {}).await.unwrap_err();
        assert!(err.contains("could not be read"), "{err}");

        // None of the refused uploads contacted the gateway.
        assert!(seen.lock().unwrap().target.is_empty());

        // Normal non-secret files still upload cleanly.
        let path = upload_file(&client, &cfg, "agent-alpha", &template, |_| {}).await.unwrap();
        assert_eq!(path, "/srv/hermes/attachments/iris_0123456789ab_report.pdf");
    }

    #[tokio::test]
    async fn parallel_uploads_above_bridge_limit_queue_cleanly_and_all_succeed() {
        use std::sync::atomic::AtomicUsize;

        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let staged: Vec<_> = (0..8)
            .map(|i| {
                store
                    .stage_bytes(&format!("doc-{i}.pdf"), format!("%PDF-1.7 file {i}").as_bytes(), "drop")
                    .unwrap()
            })
            .collect();

        // Mock bridge enforcing MAX_CONCURRENT = 4 (rejecting >4 simultaneous uploads with 429).
        let in_flight = Arc::new(AtomicUsize::new(0));
        let max_in_flight = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let in_flight_srv = Arc::clone(&in_flight);
        let max_srv = Arc::clone(&max_in_flight);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { break };
                let in_flight = Arc::clone(&in_flight_srv);
                let max_seen = Arc::clone(&max_srv);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    loop {
                        let Ok(n) = socket.read(&mut chunk).await else { return };
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(end) = find(&buf, b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&buf[..end]).into_owned();
                            if head.to_ascii_lowercase().contains("transfer-encoding: chunked")
                                && decode_chunked(&buf[end + 4..]).is_none()
                            {
                                continue;
                            }
                            break;
                        }
                    }
                    let current = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                    max_seen.fetch_max(current, Ordering::SeqCst);
                    // Hold briefly so concurrent callers overlap.
                    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                    let (status, body) = if current > 4 {
                        ("429 Too Many Requests", r#"{"error":{"code":"rate_limited","message":"Too many uploads"}}"#)
                    } else {
                        ("201 Created", r#"{"path":"/srv/hermes/attachments/iris_ok_doc.pdf","name":"doc.pdf","size":16}"#)
                    };
                    in_flight.fetch_sub(1, Ordering::SeqCst);
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });

        let (client, cfg) = setup(&base_url, TOKEN);
        let client = Arc::new(client);
        let cfg = Arc::new(cfg);

        // Launch 8 parallel file uploads + 2 parallel steer pictures (10 total > bridge limit 4).
        let mut tasks = Vec::new();
        for item in staged {
            let (c, cfg) = (Arc::clone(&client), Arc::clone(&cfg));
            tasks.push(tokio::spawn(async move {
                upload_file(&c, &cfg, "agent-alpha", &item, |_| {}).await
            }));
        }
        for i in 0..2 {
            let (c, cfg) = (Arc::clone(&client), Arc::clone(&cfg));
            tasks.push(tokio::spawn(async move {
                upload_picture(&c, &cfg, "agent-alpha", &format!("shot-{i}.png"), vec![1, 2, 3]).await
            }));
        }

        for task in tasks {
            let res = task.await.unwrap();
            assert!(res.is_ok(), "all parallel uploads should queue and succeed: {res:?}");
        }
        assert!(
            max_in_flight.load(Ordering::SeqCst) <= 3,
            "client semaphore should keep concurrent uploads <= 3 (saw {})",
            max_in_flight.load(Ordering::SeqCst)
        );
        server.abort();
    }

    #[tokio::test]
    async fn an_unsent_upload_is_removed_from_the_host() {
        let seen = Arc::new(Mutex::new(Seen::default()));
        let (client, cfg) = setup(&spawn_gateway("bridge", Arc::clone(&seen)).await, TOKEN);
        delete_upload(&client, &cfg, "agent-alpha", "/srv/hermes/attachments/iris_0123456789ab_report.pdf").await;
        let target = seen.lock().unwrap().target.clone();
        assert!(target.starts_with("/p/research/api/iris/attachments/uploads?path="), "{target}");
        assert!(target.contains("iris_0123456789ab_report.pdf"));
    }
}
