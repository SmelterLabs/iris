use crate::{config::IrisConfig, gateway::GatewayClient, AppState};
use axum::{
    body::Body,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    routing::get,
    Router,
};
use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    sync::{Arc, Mutex, RwLock},
    time::{Duration, Instant},
};
use tokio::sync::OnceCell;

const LIFETIME: Duration = Duration::from_secs(3600);
const MAX_GRANTS: usize = 256;
const MAX_HTML_PREVIEWS: usize = 16;
const MAX_HTML_PREVIEW_BYTES: usize = 26 * 1024 * 1024;
const MAX_HTML_PREVIEW_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const HTML_PREVIEW_CSP: &str = "sandbox allow-scripts; frame-ancestors http://tauri.localhost https://tauri.localhost tauri://localhost http://localhost:* http://127.0.0.1:*";

/// What a link out of an HTML preview shows. The preview holds one page, not its folder.
const LINKED_PAGE: &str = "<!doctype html><meta charset=utf-8><style>body{font:14px system-ui,sans-serif;margin:3rem auto;max-width:28rem;color:#555;text-align:center}</style><p>Links to other files do not open in this preview.</p><p>Press Reload to go back to the page.</p>";

type Entries = Arc<Mutex<HashMap<String, Arc<Grant>>>>;
type HtmlPreviews = Arc<Mutex<HashMap<String, Arc<HtmlPreview>>>>;

struct HtmlPreview {
    bytes: Vec<u8>,
    expires: Instant,
}

#[derive(Default)]
pub(crate) struct Registry {
    entries: Entries,
    html_previews: HtmlPreviews,
    port: OnceCell<u16>,
}

pub(crate) enum Source {
    Local(Mutex<File>),
    /// A route of the bridge plugin that answers byte ranges, and what it is asked for.
    Remote { route: &'static str, query: Vec<(&'static str, String)> },
}

struct Grant {
    source: Source,
    size: u64,
    mime: &'static str,
    /// `Content-Disposition` value: names the file when it is saved.
    disposition: String,
    agent: String,
    host: String,
    base: String,
    secret_ref: String,
    config: Arc<RwLock<IrisConfig>>,
    gateway: Arc<GatewayClient>,
    expires: Instant,
}

impl Registry {
    pub fn router<S: Clone + Send + Sync + 'static>(&self, route: &str) -> Router<S> {
        Router::new()
            .route(route, get(serve))
            .with_state(self.entries.clone())
    }

    pub fn html_preview_router<S: Clone + Send + Sync + 'static>(&self, route: &str) -> Router<S> {
        Router::new()
            .route(route, get(serve_html_preview))
            .with_state(self.html_previews.clone())
    }

    async fn listen(&self) -> std::io::Result<u16> {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        let router = self
            .router("/media/{token}")
            .merge(self.html_preview_router("/html-preview/{token}"))
            // A link from a page in the preview to another file of its folder ends here.
            .fallback(no_linked_page);
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        Ok(port)
    }

    /// Store an HTML artifact in memory behind a random loopback URL so the desktop webview's
    /// CSP does not block the artifact's own scripts, while the response itself enforces
    /// `sandbox allow-scripts` and restricts framing to Iris.
    #[cfg_attr(not(feature = "desktop"), allow(dead_code))]
    pub async fn register_html_preview(&self, html: String) -> Result<String, String> {
        let bytes = html.into_bytes();
        if bytes.len() > MAX_HTML_PREVIEW_BYTES {
            return Err("HTML preview is too large to render.".to_string());
        }
        let port = self
            .port
            .get_or_try_init(|| self.listen())
            .await
            .map_err(|_| "Cannot start local preview server")?;
        let token = uuid::Uuid::new_v4().simple().to_string();
        let mut entries = self.html_previews.lock().unwrap();
        let now = Instant::now();
        if entries.is_empty() {
            let weak = Arc::downgrade(&self.html_previews);
            tokio::spawn(async move {
                let mut delay = LIFETIME;
                loop {
                    tokio::time::sleep(delay).await;
                    let Some(entries) = weak.upgrade() else { break };
                    let mut entries = entries.lock().unwrap();
                    let now = Instant::now();
                    entries.retain(|_, p| p.expires > now);
                    let Some(next) = entries.values().map(|p| p.expires).min() else {
                        break;
                    };
                    delay = next.saturating_duration_since(now);
                }
            });
        }
        entries.retain(|_, p| p.expires > now);
        while entries.len() >= MAX_HTML_PREVIEWS
            || (entries.values().map(|p| p.bytes.len()).sum::<usize>() + bytes.len()
                > MAX_HTML_PREVIEW_TOTAL_BYTES
                && !entries.is_empty())
        {
            let oldest = entries
                .iter()
                .min_by_key(|(_, p)| p.expires)
                .unwrap()
                .0
                .clone();
            entries.remove(&oldest);
        }
        entries.insert(
            token.clone(),
            Arc::new(HtmlPreview {
                bytes,
                expires: now + LIFETIME,
            }),
        );
        Ok(format!("http://127.0.0.1:{port}/html-preview/{token}"))
    }

    pub async fn register(
        &self,
        state: &AppState,
        cfg: &IrisConfig,
        agent: &str,
        web: bool,
        source: Source,
        size: u64,
        mime: &'static str,
        disposition: String,
    ) -> Result<String, String> {
        let (_, host) = cfg.host_for_agent(agent).ok_or("Unknown agent")?;
        let base = cfg.agent_base_url(agent).ok_or("Unknown agent")?;
        let prefix = if web {
            "/api".to_owned()
        } else {
            let port = self
                .port
                .get_or_try_init(|| self.listen())
                .await
                .map_err(|_| "Cannot start media playback")?;
            format!("http://127.0.0.1:{port}")
        };
        let token = uuid::Uuid::new_v4().simple().to_string();
        let mut entries = self.entries.lock().unwrap();
        let now = Instant::now();
        // One cleanup task per active registry, even during rapid cache churn.
        if entries.is_empty() {
            let weak = Arc::downgrade(&self.entries);
            tokio::spawn(async move {
                let mut delay = LIFETIME;
                loop {
                    tokio::time::sleep(delay).await;
                    let Some(entries) = weak.upgrade() else { break };
                    let mut entries = entries.lock().unwrap();
                    let now = Instant::now();
                    entries.retain(|_, g| g.expires > now);
                    let Some(next) = entries.values().map(|g| g.expires).min() else {
                        break;
                    };
                    delay = next.saturating_duration_since(now);
                }
            });
        }
        if entries.len() >= MAX_GRANTS {
            let oldest = entries
                .iter()
                .min_by_key(|(_, g)| g.expires)
                .unwrap()
                .0
                .clone();
            entries.remove(&oldest);
        }
        entries.insert(
            token.clone(),
            Arc::new(Grant {
                source,
                size,
                mime,
                disposition,
                agent: agent.into(),
                host: host.id.clone(),
                base,
                secret_ref: host.secret_ref.clone(),
                config: state.config.clone(),
                gateway: state.gateway.clone(),
                expires: now + LIFETIME,
            }),
        );
        Ok(format!("{prefix}/media/{token}"))
    }
}

/// `inline` keeps a player playing and `attachment` makes the address a download; the name is
/// what the stream is saved as instead of the random token in the address. Plain ASCII
/// `filename` for old readers and RFC 5987 `filename*` for the exact name.
pub(crate) fn content_disposition(kind: &str, name: &str) -> String {
    let name = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    if name.is_empty() {
        return kind.into();
    }
    let ascii: String = name
        .chars()
        .map(|c| match c {
            ' '..='~' if c != '"' && c != '\\' => c,
            _ => '_',
        })
        .collect();
    let mut encoded = String::with_capacity(name.len() * 3);
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&byte) {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    format!("{kind}; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
}

fn range(headers: &HeaderMap, size: u64) -> Option<(u64, u64)> {
    let last = size.checked_sub(1)?;
    let mut values = headers.get_all("range").iter();
    let Some(value) = values.next() else {
        return Some((0, last));
    };
    if values.next().is_some() {
        return None;
    }
    let (unit, spec) = value.to_str().ok()?.split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (a, b) = spec.split_once('-')?;
    let number = |s: &str| {
        s.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| s.parse::<u64>().ok())
            .flatten()
    };
    let (start, end) = if a.is_empty() {
        (size.saturating_sub(number(b)?), last)
    } else {
        (
            number(a)?,
            if b.is_empty() {
                last
            } else {
                number(b)?.min(last)
            },
        )
    };
    (start <= end).then_some((start, end))
}

// Share the validated open handle. Lock only during each seek/read so simultaneous
// browser probes and seeks cannot move each other's cursor or block on a slow client.
fn local_body(grant: Arc<Grant>, start: u64, end: u64) -> Body {
    Body::from_stream(futures_util::stream::try_unfold(
        (grant, start),
        move |(grant, pos)| async move {
            if pos > end {
                return Ok::<_, std::io::Error>(None);
            }
            tokio::task::spawn_blocking(move || {
                let Source::Local(file) = &grant.source else {
                    unreachable!()
                };
                let mut buf = vec![0; (end - pos + 1).min(65536) as usize];
                let mut handle = file.lock().unwrap();
                handle.seek(SeekFrom::Start(pos))?;
                handle.read_exact(&mut buf)?;
                drop(handle);
                let next = pos + buf.len() as u64;
                Ok(Some((buf, (grant, next))))
            })
            .await?
        },
    ))
}

async fn serve(
    State(entries): State<Entries>,
    Path(token): Path<String>,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    let grant = entries
        .lock()
        .unwrap()
        .get(&token)
        .cloned()
        .ok_or(StatusCode::NOT_FOUND)?;
    let host = {
        let cfg = grant.config.read().unwrap();
        cfg.host_for_agent(&grant.agent)
            .map(|(_, h)| h)
            .filter(|h| {
                grant.expires > Instant::now()
                    && h.id == grant.host
                    && h.secret_ref == grant.secret_ref
                    && cfg.agent_base_url(&grant.agent).as_ref() == Some(&grant.base)
            })
            .cloned()
    };
    let Some(host) = host else {
        entries.lock().unwrap().remove(&token);
        return Err(StatusCode::NOT_FOUND);
    };
    let size = grant.size;
    let mut response = Response::builder()
        .header("Accept-Ranges", "bytes")
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "private, no-store");
    let Some((start, end)) = range(&headers, size) else {
        return Ok(response
            .status(416)
            .header("Content-Range", format!("bytes */{size}"))
            .header("Content-Length", "0")
            .body(Body::empty())
            .unwrap());
    };
    let content_range = format!("bytes {start}-{end}/{size}");
    let len = end - start + 1;
    if headers.contains_key("range") {
        response = response.status(206).header("Content-Range", &content_range);
    }
    let body = match &grant.source {
        Source::Local(_) => local_body(grant.clone(), start, end),
        Source::Remote { route, query } => {
            let upstream = grant
                .gateway
                .host_range(
                    &host,
                    &grant.base,
                    route,
                    query,
                    format!("bytes={start}-{end}"),
                )
                .await
                .map_err(|_| StatusCode::BAD_GATEWAY)?;
            let h = upstream.headers();
            if upstream.status() != 206
                || upstream.content_length() != Some(len)
                || h.get("content-range")
                    .is_none_or(|v| v != content_range.as_str())
                || h.get("content-type").is_none_or(|v| v != grant.mime)
                || h.contains_key("content-encoding")
            {
                return Err(StatusCode::BAD_GATEWAY);
            }
            Body::from_stream(upstream.bytes_stream())
        }
    };
    Ok(response
        .header("Content-Length", len)
        .header("Content-Type", grant.mime)
        .header("Content-Disposition", &grant.disposition)
        .body(body)
        .unwrap())
}

async fn no_linked_page() -> Response {
    html_page(StatusCode::NOT_FOUND, LINKED_PAGE)
}

async fn serve_html_preview(
    State(entries): State<HtmlPreviews>,
    Path(token): Path<String>,
) -> Result<Response, StatusCode> {
    let found = entries.lock().unwrap().get(&token).cloned();
    let Some(preview) = found else {
        return Ok(html_page(StatusCode::NOT_FOUND, LINKED_PAGE));
    };
    if preview.expires <= Instant::now() {
        entries.lock().unwrap().remove(&token);
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(html_page(StatusCode::OK, preview.bytes.clone()))
}

fn html_page(status: StatusCode, body: impl Into<Body>) -> Response {
    Response::builder()
        .status(status)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "private, no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("Content-Security-Policy", HTML_PREVIEW_CSP)
        .body(body.into())
        .unwrap()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::resolve_playback;

    /// Iris with one agent, `alpha`, on a host at `base`.
    pub(crate) fn fixture(dir: &tempfile::TempDir, base: &str) -> AppState {
        let state = AppState::load_headless(Some(dir.path().join("config.json"))).unwrap();
        *state.config.write().unwrap() = serde_json::from_value(serde_json::json!({
            "version":1,"projects":[],
            "hosts":[{"id":"host-a","name":"Demo","baseUrl":base,"secretRef":"demo"}],
            "agents":[{"id":"alpha","hostId":"host-a","name":"Alpha","color":"blue"}]
        }))
        .unwrap();
        state
            .gateway
            .secret_store()
            .set_secret("demo", "test-only")
            .unwrap();
        state
    }

    #[test]
    fn disposition_names_the_file_and_keeps_the_header_valid() {
        assert_eq!(content_disposition("inline", ""), "inline");
        assert_eq!(content_disposition("attachment", "/workspace/demo-app/"), "attachment");
        assert_eq!(
            content_disposition("attachment", "report.html"),
            "attachment; filename=\"report.html\"; filename*=UTF-8''report.html"
        );
        assert_eq!(
            content_disposition("inline", "voice note.mp3"),
            "inline; filename=\"voice note.mp3\"; filename*=UTF-8''voice%20note.mp3"
        );
        assert_eq!(
            content_disposition("inline", "r\u{e9}sum\u{e9} \"v2\".ogg"),
            "inline; filename=\"r_sum_ _v2_.ogg\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22v2%22.ogg"
        );
        assert_eq!(
            content_disposition("inline", "/workspace/demo-app/clip.mp4"),
            "inline; filename=\"clip.mp4\"; filename*=UTF-8''clip.mp4"
        );
        for name in ["a\r\nb.mp3", "tab\there.wav", "naïve.mp4"] {
            assert!(axum::http::HeaderValue::from_str(&content_disposition("inline", name)).is_ok());
        }
    }

    #[tokio::test]
    async fn local_range_expiry_and_revocation() {
        let dir = tempfile::tempdir().unwrap();
        let state = fixture(&dir, "http://127.0.0.1:8642");
        let path = dir.path().join("sample.mp4");
        std::fs::write(&path, b"abcdefghij").unwrap();
        let size = 30 * 1024 * 1024;
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(size)
            .unwrap();
        let resolve = |web| {
            resolve_playback(
                &state,
                "alpha".into(),
                path.to_str().unwrap().into(),
                None,
                web,
            )
        };
        let web_url = resolve(true).await.unwrap().stream_url.unwrap();
        assert!(web_url.starts_with("/api/media/"));
        assert!(state.media.port.get().is_none());
        let result = resolve(false).await.unwrap();
        assert!(result.data_url.is_none());
        let url = result.stream_url.unwrap();
        assert!(url.starts_with("http://127.0.0.1:") && !url.contains("sample"));
        let client = reqwest::Client::new();
        let get = |spec: &str| client.get(&url).header("Range", spec).send();
        let response = get("bytes=2-5").await.unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(
            response.headers()["content-range"],
            format!("bytes 2-5/{size}")
        );
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        // A download of the stream is saved under the file's name, not the token.
        assert_eq!(
            response.headers()["content-disposition"],
            "inline; filename=\"sample.mp4\"; filename*=UTF-8''sample.mp4"
        );
        assert_eq!(response.content_length(), Some(4));
        assert_eq!(response.text().await.unwrap(), "cdef");
        for spec in ["bytes=31457280-", "bytes=0-1,3-4", "bytes=9-5", "bytes=-0"] {
            let response = get(spec).await.unwrap();
            assert_eq!(response.status(), 416);
            assert_eq!(
                response.headers()["content-range"],
                format!("bytes */{size}")
            );
        }
        assert_eq!(get("bytes=-4").await.unwrap().content_length(), Some(4));
        let expired = resolve(false).await.unwrap().stream_url.unwrap();
        let key = expired.rsplit('/').next().unwrap();
        Arc::get_mut(state.media.entries.lock().unwrap().get_mut(key).unwrap())
            .unwrap()
            .expires = Instant::now();
        assert_eq!(client.get(expired).send().await.unwrap().status(), 404);
        let fresh = resolve(false).await.unwrap().stream_url.unwrap();
        state.config.write().unwrap().agents.clear();
        assert_eq!(client.get(fresh).send().await.unwrap().status(), 404);
    }

    #[tokio::test]
    async fn remote_proxy_checks_range_and_refuses_full_responses() {
        use axum::extract::Query;
        async fn bridge(headers: HeaderMap, Query(q): Query<HashMap<String, String>>) -> Response {
            assert_eq!(headers["authorization"], "Bearer test-only");
            if q.contains_key("meta") {
                let mut meta = serde_json::json!({"name":"clip.mp4","mime":"video/mp4","size":10});
                if q["path"] != "/demo/legacy.mp4" {
                    meta["rangeVersion"] = "v1".into();
                }
                if q["path"] == "/demo/mismatch.mp4" {
                    meta["mime"] = "image/svg+xml".into();
                }
                return Response::new(Body::from(meta.to_string()));
            }
            assert_eq!(q["path"], "/demo/clip.mp4");
            assert_eq!(q["version"], "v1");
            let content_range = match headers["range"].to_str().unwrap() {
                "bytes=2-4" => "bytes 2-4/10",
                "bytes=5-7" => "bytes 0-2/10",
                _ => return Response::new(Body::from("0123456789")),
            };
            Response::builder()
                .status(206)
                .header("Content-Type", "video/mp4")
                .header("Content-Range", content_range)
                .body(Body::from("abc"))
                .unwrap()
        }
        let app = Router::new().route("/api/iris/media", get(bridge));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        // Numeric loopback alias exercises remote dispatch without leaving the machine.
        let base = format!("http://127.1:{}", listener.local_addr().unwrap().port());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let state = fixture(&dir, &base);
        let result = resolve_playback(&state, "alpha".into(), "/demo/clip.mp4".into(), None, false)
            .await
            .unwrap();
        let url = result.stream_url.unwrap();
        let client = reqwest::Client::new();
        let get = |r: &str| client.get(&url).header("Range", r).send();
        let response = get("bytes=2-4").await.unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.text().await.unwrap(), "abc");
        assert_eq!(get("bytes=5-7").await.unwrap().status(), 502);
        assert_eq!(get("bytes=8-").await.unwrap().status(), 502);
        for path in [
            "/demo/legacy.mp4",
            "/demo/mismatch.mp4",
            "/demo/.ssh/key.mp4",
        ] {
            let result = resolve_playback(&state, "alpha".into(), path.into(), None, false)
                .await
                .unwrap();
            assert_eq!(result.status, "unavailable");
            assert!(result.stream_url.is_none());
        }
        server.abort();
    }

    #[tokio::test]
    async fn html_preview_serves_isolated_headers_and_respects_expiry_and_size_cap() {
        let registry = Registry::default();
        let page = "<!doctype html><h1>Hi</h1><script>window.__ok = true;</script>";
        let url = registry.register_html_preview(page.to_string()).await.unwrap();
        assert!(url.starts_with("http://127.0.0.1:"));
        assert!(url.contains("/html-preview/"));

        let client = reqwest::Client::new();
        let resp = client.get(&url).send().await.unwrap();
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.headers()["content-type"], "text/html; charset=utf-8");
        assert_eq!(resp.headers()["x-content-type-options"], "nosniff");
        assert_eq!(resp.headers()["cache-control"], "private, no-store");
        assert_eq!(resp.headers()["referrer-policy"], "no-referrer");
        let csp = resp.headers()["content-security-policy"].to_str().unwrap();
        assert!(csp.contains("sandbox allow-scripts"));
        assert!(csp.contains("frame-ancestors"));
        assert!(!csp.contains("script-src"));
        assert_eq!(resp.text().await.unwrap(), page);

        // A relative link of the page ends on a page that says so, not on a blank one.
        for link in ["recipes/chili.md", "about.html", "../other/x.html"] {
            let target = reqwest::Url::parse(&url).unwrap().join(link).unwrap();
            let resp = client.get(target).send().await.unwrap();
            assert_eq!(resp.status(), 404);
            assert!(resp.headers()["content-security-policy"].to_str().unwrap().contains("sandbox"));
            assert!(resp.text().await.unwrap().contains("do not open in this preview"));
        }

        // Expire entry and confirm 404.
        let token = url.rsplit('/').next().unwrap();
        Arc::get_mut(registry.html_previews.lock().unwrap().get_mut(token).unwrap())
            .unwrap()
            .expires = Instant::now();
        assert_eq!(client.get(&url).send().await.unwrap().status(), 404);

        // Reject oversized payloads.
        let huge = "a".repeat(MAX_HTML_PREVIEW_BYTES + 1);
        assert!(registry.register_html_preview(huge).await.is_err());
    }
}
