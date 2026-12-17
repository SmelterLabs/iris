//! Web and mobile access: the desktop app serving its own interface to a browser.
//!
//! `WebAccess` owns the life of that server: off, starting, on with its port, or failed
//! with a reason a person can act on. It listens on this computer only (`127.0.0.1`).
//! The desktop commands at the end save the choice in the `webAccess` section of the config
//! file and start or stop the server at once. They are registered with the desktop window
//! and are deliberately absent from `web_server::dispatch_command`: a browser client can
//! neither read nor change this setting.

use axum::body::Body;
use axum::response::Response;
use axum::Router;
use futures_util::StreamExt;
use serde::Serialize;
use std::net::Ipv4Addr;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{watch, Mutex};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// The commands of this module. None of them may ever be answered by the web dispatcher.
pub const DESKTOP_COMMANDS: [&str; 2] = ["get_web_access", "set_web_access"];

/// How many ports are tried, counting up from the chosen one, before giving up.
const PORT_ATTEMPTS: u16 = 10;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum WebAccessStatus {
    Off,
    Starting,
    /// Serving on this port, which is a later one than was asked for when that was taken.
    On { port: u16 },
    /// Not serving. `reason` is shown to the person as it is.
    Failed { reason: String },
}

struct Server {
    stop: CancellationToken,
    task: JoinHandle<()>,
}

pub struct WebAccess {
    status: watch::Sender<WebAccessStatus>,
    /// Held across a whole start or stop, so the two never overlap.
    server: Mutex<Option<Server>>,
}

impl Default for WebAccess {
    fn default() -> Self {
        Self {
            status: watch::Sender::new(WebAccessStatus::Off),
            server: Mutex::new(None),
        }
    }
}

impl WebAccess {
    pub fn status(&self) -> WebAccessStatus {
        self.status.borrow().clone()
    }

    /// Serve `router` on `port` of this computer, or on the first free port of the next
    /// few. Does nothing when already on.
    pub async fn start(&self, port: u16, router: Router) -> WebAccessStatus {
        let mut server = self.server.lock().await;
        if server.is_some() {
            return self.status();
        }
        self.status.send_replace(WebAccessStatus::Starting);

        let last = port.saturating_add(PORT_ATTEMPTS - 1);
        let mut listener = None;
        for candidate in port..=last {
            if let Ok(bound) = TcpListener::bind((Ipv4Addr::LOCALHOST, candidate)).await {
                listener = Some((bound, candidate));
                break;
            }
        }
        let Some((listener, port)) = listener else {
            self.status.send_replace(WebAccessStatus::Failed {
                reason: format!(
                    "Iris could not use any port from {port} to {last} on this computer. \
                     Another app is probably using them. Close that app or choose a different \
                     port number, then turn this on again."
                ),
            });
            return self.status();
        };

        // Stopping ends every answer still being sent, the event stream among them, so no
        // open connection outlives the switch.
        let stop = CancellationToken::new();
        let cut = stop.clone();
        let router = router.layer(axum::middleware::map_response(move |response: Response| {
            let cut = cut.clone();
            async move {
                let (parts, body) = response.into_parts();
                let body = body.into_data_stream().take_until(cut.cancelled_owned());
                Response::from_parts(parts, Body::from_stream(body))
            }
        }));
        let stopped = stop.clone();
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(stopped.cancelled_owned())
                .await;
        });
        *server = Some(Server { stop, task });
        self.status.send_replace(WebAccessStatus::On { port });
        self.status()
    }

    /// Stop serving and close the port. Does nothing when already off.
    pub async fn stop(&self) {
        let mut server = self.server.lock().await;
        if let Some(Server { stop, task }) = server.take() {
            stop.cancel();
            // The port closes as soon as the server sees the signal. A command still running
            // for a browser may take longer to return; it is not waited for.
            let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
        }
        self.status.send_replace(WebAccessStatus::Off);
    }
}

#[cfg(feature = "desktop")]
pub use desktop::*;

#[cfg(feature = "desktop")]
mod desktop {
    use super::*;
    use crate::config::WebAccessConfig;
    use crate::web_server::{build_router, Frontend, FrontendFile, WebContext};
    use crate::workspace_settings::apply_and_save;
    use crate::AppState;
    use std::sync::Arc;
    use tauri::{AppHandle, Manager, State};

    /// What the Settings section shows: the saved choice and what the server is doing.
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct WebAccessInfo {
        pub enabled: bool,
        pub port: u16,
        pub status: WebAccessStatus,
    }

    /// Bring the server in line with the saved setting: at launch and after each change.
    pub async fn apply_saved(app: &AppHandle) -> Result<WebAccessInfo, String> {
        let WebAccessConfig { enabled, port } = app.state::<AppState>().snapshot_config()?.web_access;
        let access = app.state::<WebAccess>();
        if enabled {
            let files = app.clone();
            let frontend = Frontend::Lookup(Arc::new(move |path| {
                let asset = files.asset_resolver().get(path.to_string())?;
                Some(FrontendFile { bytes: asset.bytes, mime_type: asset.mime_type })
            }));
            let router = build_router(WebContext::from_app(app.clone()), Some(frontend));
            access.start(port, router).await;
        } else {
            access.stop().await;
        }
        Ok(WebAccessInfo { enabled, port, status: access.status() })
    }

    #[tauri::command]
    pub fn get_web_access(
        state: State<'_, AppState>,
        access: State<'_, WebAccess>,
    ) -> Result<WebAccessInfo, String> {
        let WebAccessConfig { enabled, port } = state.snapshot_config()?.web_access;
        Ok(WebAccessInfo { enabled, port, status: access.status() })
    }

    /// Turn access on or off, optionally on another port. The choice is saved first, so it
    /// survives a restart, and takes effect before this returns.
    #[tauri::command]
    pub async fn set_web_access(
        app: AppHandle,
        state: State<'_, AppState>,
        access: State<'_, WebAccess>,
        enabled: bool,
        port: Option<u16>,
    ) -> Result<WebAccessInfo, String> {
        if port.is_some_and(|port| !WebAccessConfig::PORTS.contains(&port)) {
            return Err(format!(
                "Choose a port number from {} to {}.",
                WebAccessConfig::PORTS.start(),
                WebAccessConfig::PORTS.end()
            ));
        }
        let (moved, _) = apply_and_save(&state.config_path, &state.config, |cfg| {
            let port = port.unwrap_or(cfg.web_access.port);
            let moved = port != cfg.web_access.port;
            cfg.web_access = WebAccessConfig { enabled, port };
            Ok(moved)
        })
        .map_err(|e| e.message)?;
        // A new port means a new listener.
        if moved {
            access.stop().await;
        }
        apply_saved(&app).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;

    fn router() -> Router {
        Router::new().route("/ping", get(|| async { "pong" }))
    }

    /// `count` ports in a row, all held open, so a test decides which ones are taken.
    ///
    /// Each call takes a block of its own below the range an operating system hands out to
    /// `port 0` binds, so neither another test of this module nor any other test's listener
    /// can land on a port a test here expects to be free.
    async fn hold_ports(count: u16) -> Vec<TcpListener> {
        static NEXT_BLOCK: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(23_000);
        'search: loop {
            let base = NEXT_BLOCK.fetch_add(16, std::sync::atomic::Ordering::Relaxed);
            let mut held = Vec::new();
            for port in base..base + count {
                match TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await {
                    Ok(listener) => held.push(listener),
                    Err(_) => continue 'search,
                }
            }
            return held;
        }
    }

    async fn free_port() -> u16 {
        hold_ports(1).await[0].local_addr().unwrap().port()
    }

    async fn ping(port: u16) -> Result<String, reqwest::Error> {
        reqwest::get(format!("http://127.0.0.1:{port}/ping")).await?.text().await
    }

    #[tokio::test]
    async fn starts_serves_and_stops_closing_the_port() {
        let access = WebAccess::default();
        assert_eq!(access.status(), WebAccessStatus::Off);
        let port = free_port().await;

        assert_eq!(access.start(port, router()).await, WebAccessStatus::On { port });
        assert_eq!(ping(port).await.unwrap(), "pong");

        access.stop().await;
        assert_eq!(access.status(), WebAccessStatus::Off);
        assert!(ping(port).await.is_err());
        // The port is free for anyone again, this app included.
        assert_eq!(access.start(port, router()).await, WebAccessStatus::On { port });
        access.stop().await;
    }

    #[tokio::test]
    async fn starting_twice_and_stopping_twice_change_nothing() {
        let access = WebAccess::default();
        access.stop().await;
        assert_eq!(access.status(), WebAccessStatus::Off);

        let port = free_port().await;
        let on = WebAccessStatus::On { port };
        assert_eq!(access.start(port, router()).await, on);
        // Neither the same port again nor another one moves a server that is on.
        assert_eq!(access.start(port, router()).await, on);
        assert_eq!(access.start(free_port().await, router()).await, on);
        assert_eq!(ping(port).await.unwrap(), "pong");

        access.stop().await;
        access.stop().await;
        assert_eq!(access.status(), WebAccessStatus::Off);
    }

    #[tokio::test]
    async fn a_taken_port_moves_to_the_next_free_one() {
        let mut held = hold_ports(3).await;
        let asked = held[0].local_addr().unwrap().port();
        held.pop(); // asked and asked + 1 stay taken; asked + 2 is free

        let access = WebAccess::default();
        assert_eq!(
            access.start(asked, router()).await,
            WebAccessStatus::On { port: asked + 2 }
        );
        assert_eq!(ping(asked + 2).await.unwrap(), "pong");
        access.stop().await;
    }

    #[tokio::test]
    async fn no_free_port_fails_with_a_reason_and_turning_on_again_recovers() {
        let held = hold_ports(PORT_ATTEMPTS).await;
        let asked = held[0].local_addr().unwrap().port();
        let access = WebAccess::default();

        let WebAccessStatus::Failed { reason } = access.start(asked, router()).await else {
            panic!("expected a failure, got {:?}", access.status());
        };
        assert!(reason.contains(&format!("from {asked} to {}", asked + PORT_ATTEMPTS - 1)), "{reason}");
        assert!(reason.contains("choose a different port number"), "{reason}");
        for jargon in ["bind", "loopback", "socket", "os error"] {
            assert!(!reason.to_lowercase().contains(jargon), "{reason}");
        }

        drop(held);
        assert_eq!(access.start(asked, router()).await, WebAccessStatus::On { port: asked });
        access.stop().await;
    }

    #[tokio::test]
    async fn stopping_ends_a_stream_that_is_still_open() {
        let endless = Router::new().route(
            "/stream",
            get(|| async {
                Body::from_stream(futures_util::stream::unfold((), |()| async {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    Some((Ok::<_, std::convert::Infallible>("tick\n"), ()))
                }))
            }),
        );
        let access = WebAccess::default();
        let port = free_port().await;
        access.start(port, endless).await;

        let mut stream = reqwest::get(format!("http://127.0.0.1:{port}/stream"))
            .await
            .unwrap()
            .bytes_stream();
        assert_eq!(&stream.next().await.unwrap().unwrap()[..], b"tick\n");

        access.stop().await;
        let drained = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(Ok(_)) = stream.next().await {}
        })
        .await;
        assert!(drained.is_ok(), "the stream outlived the switch");
    }

    #[test]
    fn status_is_reported_in_the_shape_the_settings_section_reads() {
        let json = |status| serde_json::to_value::<WebAccessStatus>(status).unwrap();
        assert_eq!(json(WebAccessStatus::Off), serde_json::json!({ "state": "off" }));
        assert_eq!(json(WebAccessStatus::Starting), serde_json::json!({ "state": "starting" }));
        assert_eq!(
            json(WebAccessStatus::On { port: 8760 }),
            serde_json::json!({ "state": "on", "port": 8760 })
        );
        assert_eq!(
            json(WebAccessStatus::Failed { reason: "why".into() }),
            serde_json::json!({ "state": "failed", "reason": "why" })
        );
    }
}
