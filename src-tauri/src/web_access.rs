//! Web and mobile access: the desktop app serving its own interface to a browser.
//!
//! `WebAccess` owns the life of that server: off, starting, on with its port, or failed
//! with a reason a person can act on. The desktop commands at the end save the choice in
//! the `webAccess` section of the config file, start or stop the server at once, hand out
//! pairing codes and manage the paired devices. The server they start is reachable from
//! other devices and is always behind `web_auth::guard`: there is no way to run it without
//! pairing. The commands are registered with the desktop window and are deliberately absent
//! from `web_server::dispatch_command`: a browser client, paired or not, can neither switch
//! access nor pair or remove a device.

use axum::body::Body;
use axum::response::Response;
use axum::Router;
use futures_util::StreamExt;
use serde::Serialize;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{watch, Mutex};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// The commands of this module. None of them may ever be answered by the web dispatcher.
pub const DESKTOP_COMMANDS: [&str; 8] = [
    "get_web_access",
    "set_web_access",
    "web_access_new_code",
    "web_access_rename_device",
    "web_access_remove_devices",
    "web_access_set_up_private_address",
    "web_access_remove_private_address",
    "web_access_set_start_at_login",
];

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

    /// Serve `router` on `port` of the address `ip` of this computer, or on the first free
    /// port of the next few. Does nothing when already on.
    pub async fn start(&self, ip: IpAddr, port: u16, router: Router) -> WebAccessStatus {
        let mut server = self.server.lock().await;
        if server.is_some() {
            return self.status();
        }
        self.status.send_replace(WebAccessStatus::Starting);

        let last = port.saturating_add(PORT_ATTEMPTS - 1);
        let mut listener = None;
        for candidate in port..=last {
            // Some systems let "every address" be taken on a port another app already holds
            // on this computer's own address, so that one is tried first.
            if TcpListener::bind((Ipv4Addr::LOCALHOST, candidate)).await.is_err() {
                continue;
            }
            if let Ok(bound) = TcpListener::bind((ip, candidate)).await {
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
            let _ = axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>())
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

/// The address this computer has on its network, if it is on one: the address it would
/// send from. Nothing is sent; connecting a UDP socket only picks the route.
pub fn network_address() -> Option<IpAddr> {
    std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .and_then(|socket| {
            socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9))?;
            socket.local_addr()
        })
        .ok()
        .map(|local| local.ip())
        .filter(|ip| !ip.is_loopback() && !ip.is_unspecified())
}

#[cfg(feature = "desktop")]
pub use desktop::*;

#[cfg(feature = "desktop")]
mod desktop {
    use super::*;
    use crate::config::WebAccessConfig;
    use crate::private_address::{self, PrivateAddress, Run};
    use crate::web_auth::{now_secs, Device, DeviceAuth};
    use crate::web_server::{build_router, Frontend, FrontendFile, WebContext};
    use crate::workspace_settings::apply_and_save;
    use crate::AppState;
    use std::sync::{Arc, Mutex, OnceLock};
    use tauri::{AppHandle, Emitter, Manager};

    /// Sent to the desktop window when a device pairs or a pairing code is used up, so an
    /// open Settings section shows it without asking on a timer.
    pub const CHANGED_EVENT: &str = "iris://web-access-changed";
    /// For development and tests: when set, the server keeps to this computer
    /// (`127.0.0.1`), so no other device can reach it and no firewall asks about it.
    pub const LOCAL_ONLY_ENV: &str = "IRIS_WEB_ACCESS_LOCAL_ONLY";

    /// The devices paired with this Iris, read from disk the first time they are needed.
    #[derive(Default)]
    pub struct PairedDevices(OnceLock<Arc<DeviceAuth>>);

    fn devices(app: &AppHandle) -> Arc<DeviceAuth> {
        Arc::clone(app.state::<PairedDevices>().0.get_or_init(|| {
            let window = app.clone();
            DeviceAuth::beside_config(&app.state::<AppState>().config_path, move || {
                let _ = window.emit_to(crate::browser::MAIN_LABEL, CHANGED_EVENT, ());
            })
        }))
    }

    /// What the last look at this computer found for a private address. Looked at only when
    /// the Settings section asks (it is open, or a button in it was pressed), never on a timer.
    #[derive(Default)]
    pub struct PrivateAddressSeen(Mutex<Option<PrivateAddress>>);

    /// Ask the private-address provider something for the running server and remember the
    /// answer. With the server off there is nothing to ask about.
    async fn look(
        app: &AppHandle,
        ask: fn(Run, u16) -> Result<PrivateAddress, String>,
    ) -> Result<(), String> {
        let answer = match app.state::<WebAccess>().status() {
            WebAccessStatus::On { port } => Some(
                tauri::async_runtime::spawn_blocking(move || ask(&private_address::run_tool, port))
                    .await
                    .map_err(|e| e.to_string())??,
            ),
            _ => None,
        };
        let ready = matches!(answer, Some(PrivateAddress::Ready { .. }));
        let on = answer.is_some();
        *app.state::<PrivateAddressSeen>().0.lock().unwrap_or_else(|e| e.into_inner()) = answer;

        // With a private address in use the server keeps to this computer: it is reached
        // through that address alone and no longer answers on the home network, where
        // nothing is encrypted. Without one it answers on the network again. The listener
        // is replaced only when that changed.
        let state = app.state::<AppState>();
        if on && state.snapshot_config()?.web_access.private_only != ready {
            apply_and_save(&state.config_path, &state.config, |cfg| {
                cfg.web_access.private_only = ready;
                Ok(())
            })
            .map_err(|e| e.message)?;
            app.state::<WebAccess>().stop().await;
            apply_saved(app).await?;
        }
        Ok(())
    }

    /// Look once, at launch, at whether a private address serves this Iris, so the server
    /// starts out answering where it should even if Settings is never opened: an address
    /// set up or removed while Iris was closed is followed.
    pub async fn follow_private_address(app: &AppHandle) -> Result<(), String> {
        look(app, |run, port| Ok(private_address::detect(run, port))).await
    }

    fn local_only() -> bool {
        std::env::var_os(LOCAL_ONLY_ENV).is_some()
    }

    /// The code a browser can pair with right now, and the same code as a picture.
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Pairing {
        pub code: String,
        pub expires_at_secs: u64,
        /// The QR code of the pairing address, one string of `1` (dark) and `0` per row.
        /// Absent when there is no address another device could open.
        pub qr: Option<Vec<String>>,
    }

    /// What the Settings section shows: the saved choice, what the server is doing, how to
    /// reach it and who is paired.
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct WebAccessInfo {
        pub enabled: bool,
        pub port: u16,
        /// Whether Iris starts, hidden in the tray, when the person signs in to the computer.
        pub start_at_login: bool,
        pub status: WebAccessStatus,
        /// The best address another device can open Iris at right now: the private one when
        /// it is set up, otherwise the home-network one. The pairing code leads here.
        pub address: Option<String>,
        /// This computer's address on its own network: while on, and while it is on one.
        pub home_address: Option<String>,
        /// What the last look found; `None` before the first look and while off.
        pub private_address: Option<PrivateAddress>,
        /// Who provides private addresses, for labels.
        pub provider: &'static str,
        /// Where the person turns on https addresses for their account with the provider.
        pub provider_settings_url: &'static str,
        /// The written guide to getting a private address.
        pub guide_url: String,
        pub pairing: Option<Pairing>,
        pub devices: Vec<Device>,
        /// Something to tell the person about the change just made, although it worked.
        pub notice: Option<String>,
    }

    fn info(app: &AppHandle) -> Result<WebAccessInfo, String> {
        let WebAccessConfig { enabled, port, start_at_login, .. } =
            app.state::<AppState>().snapshot_config()?.web_access;
        let status = app.state::<WebAccess>().status();
        let paired = devices(app);
        let home_address = match status {
            WebAccessStatus::On { port } if local_only() => Some(format!("http://127.0.0.1:{port}")),
            WebAccessStatus::On { port } => network_address().map(|ip| format!("http://{ip}:{port}")),
            _ => None,
        };
        let private_address = app
            .state::<PrivateAddressSeen>()
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let address = match &private_address {
            Some(PrivateAddress::Ready { address }) => Some(address.clone()),
            _ => home_address.clone(),
        };
        let pairing = paired
            .current_code(now_secs())
            .filter(|_| matches!(status, WebAccessStatus::On { .. }))
            .map(|code| Pairing {
                qr: address
                    .as_ref()
                    .and_then(|address| qrcode::QrCode::new(format!("{address}/#pair={}", code.code)).ok())
                    .map(|qr| {
                        qr.to_colors()
                            .chunks(qr.width())
                            .map(|row| {
                                row.iter()
                                    .map(|cell| if *cell == qrcode::Color::Dark { '1' } else { '0' })
                                    .collect()
                            })
                            .collect()
                    }),
                code: code.code,
                expires_at_secs: code.expires_at_secs,
            });
        Ok(WebAccessInfo {
            enabled,
            port,
            start_at_login,
            status,
            address,
            home_address,
            private_address,
            provider: private_address::PROVIDER,
            provider_settings_url: private_address::PROVIDER_SETTINGS_URL,
            guide_url: format!(
                "https://github.com/{}/blob/main/USER-GUIDE.md#set-up-a-private-address",
                crate::updater::GITHUB_REPO
            ),
            pairing,
            devices: paired.devices(),
            notice: None,
        })
    }

    /// Bring the server in line with the saved setting: at launch and after each change.
    pub async fn apply_saved(app: &AppHandle) -> Result<(), String> {
        let WebAccessConfig { enabled, port, private_only, .. } =
            app.state::<AppState>().snapshot_config()?.web_access;
        let access = app.state::<WebAccess>();
        if enabled {
            let files = app.clone();
            let frontend = Frontend::Lookup(Arc::new(move |path| {
                let asset = files.asset_resolver().get(path.to_string())?;
                Some(FrontendFile { bytes: asset.bytes, mime_type: asset.mime_type })
            }));
            // Always behind the guard: being on means pairing is enforced.
            let router = build_router(WebContext::from_app(app.clone()), Some(frontend), Some(devices(app)), Vec::new());
            let ip = if local_only() || private_only { Ipv4Addr::LOCALHOST } else { Ipv4Addr::UNSPECIFIED };
            access.start(ip.into(), port, router).await;
        } else {
            access.stop().await;
        }
        // On means Iris stays in the tray when its window is closed; off means no tray.
        crate::keep_running::sync_tray(app, enabled);
        Ok(())
    }

    /// Read the state for the Settings section. This is also the one place that looks at
    /// what this computer has for a private address: the section asks when it is opened.
    #[tauri::command]
    pub async fn get_web_access(app: AppHandle) -> Result<WebAccessInfo, String> {
        look(&app, |run, port| Ok(private_address::detect(run, port))).await?;
        info(&app)
    }

    /// Give the running server a private https address, through the provider.
    #[tauri::command]
    pub async fn web_access_set_up_private_address(app: AppHandle) -> Result<WebAccessInfo, String> {
        look(&app, private_address::set_up).await?;
        info(&app)
    }

    /// Take the private address away again. Nothing else the provider serves is touched.
    #[tauri::command]
    pub async fn web_access_remove_private_address(app: AppHandle) -> Result<WebAccessInfo, String> {
        look(&app, private_address::remove).await?;
        info(&app)
    }

    /// Turn access on or off, optionally on another port: from Settings, or from the tray.
    /// The choice is saved first, so it survives a restart, and takes effect before this
    /// returns. The paired devices are kept either way. Turning it off also stops Iris from
    /// starting at sign-in, which exists only for access.
    ///
    /// Answers with something to tell the person when the change itself worked but its
    /// follow-up did not: the private address could not be moved to the new port.
    pub async fn switch(app: &AppHandle, enabled: bool, port: Option<u16>) -> Result<Option<String>, String> {
        let state = app.state::<AppState>();
        if !enabled && state.snapshot_config()?.web_access.start_at_login {
            crate::keep_running::start_at_login(false)?;
        }
        let (moved, _) = apply_and_save(&state.config_path, &state.config, |cfg| {
            let port = port.unwrap_or(cfg.web_access.port);
            let moved = port != cfg.web_access.port;
            cfg.web_access.enabled = enabled;
            cfg.web_access.port = port;
            cfg.web_access.start_at_login &= enabled;
            Ok(moved)
        })
        .map_err(|e| e.message)?;
        // A new port means a new listener.
        let access = app.state::<WebAccess>();
        let before = access.status();
        if moved {
            access.stop().await;
        }
        apply_saved(app).await?;
        // A private address goes where the server went, instead of being left pointing at a
        // port nothing answers on. Only when one was seen: otherwise there is nothing to ask
        // the provider. If the provider refuses, the port change stands, the person is told
        // why, and the next look shows what is really there.
        let had_private = matches!(
            *app.state::<PrivateAddressSeen>().0.lock().unwrap_or_else(|e| e.into_inner()),
            Some(PrivateAddress::Ready { .. })
        );
        if let (true, WebAccessStatus::On { port: from }, WebAccessStatus::On { port: to }) =
            (had_private, before, access.status())
        {
            if from != to {
                let moved = tauri::async_runtime::spawn_blocking(move || {
                    private_address::move_port(&private_address::run_tool, from, to)
                })
                .await
                .map_err(|e| e.to_string())
                .and_then(|moved| moved);
                if let Err(why) = moved {
                    return Ok(Some(private_address::not_moved(from, to, &why)));
                }
            }
        }
        Ok(None)
    }

    #[tauri::command]
    pub async fn set_web_access(
        app: AppHandle,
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
        let notice = switch(&app, enabled, port).await?;
        look(&app, |run, port| Ok(private_address::detect(run, port))).await?;
        Ok(WebAccessInfo { notice, ..info(&app)? })
    }

    /// Start Iris, hidden in the tray, when the person signs in to this computer, or stop
    /// doing so. Offered only while access is on.
    #[tauri::command]
    pub fn web_access_set_start_at_login(app: AppHandle, enabled: bool) -> Result<WebAccessInfo, String> {
        let state = app.state::<AppState>();
        if enabled && !state.snapshot_config()?.web_access.enabled {
            return Err("Turn on Web and mobile access first.".to_string());
        }
        crate::keep_running::start_at_login(enabled)?;
        apply_and_save(&state.config_path, &state.config, |cfg| {
            cfg.web_access.start_at_login = enabled;
            Ok(())
        })
        .map_err(|e| e.message)?;
        info(&app)
    }

    /// Show a new pairing code. The one shown before stops working.
    #[tauri::command]
    pub fn web_access_new_code(app: AppHandle) -> Result<WebAccessInfo, String> {
        if !matches!(app.state::<WebAccess>().status(), WebAccessStatus::On { .. }) {
            return Err("Turn on Web and mobile access first.".to_string());
        }
        devices(&app).new_code(now_secs())?;
        info(&app)
    }

    #[tauri::command]
    pub fn web_access_rename_device(
        app: AppHandle,
        device_id: String,
        name: String,
    ) -> Result<WebAccessInfo, String> {
        devices(&app).rename(&device_id, &name)?;
        info(&app)
    }

    /// Remove one paired device, or all of them when no device is named. Access ends at once.
    #[tauri::command]
    pub fn web_access_remove_devices(
        app: AppHandle,
        device_id: Option<String>,
    ) -> Result<WebAccessInfo, String> {
        devices(&app).remove(device_id.as_deref())?;
        info(&app)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;

    const LOCAL: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);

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

        assert_eq!(access.start(LOCAL, port, router()).await, WebAccessStatus::On { port });
        assert_eq!(ping(port).await.unwrap(), "pong");

        access.stop().await;
        assert_eq!(access.status(), WebAccessStatus::Off);
        assert!(ping(port).await.is_err());
        // The port is free for anyone again, this app included.
        assert_eq!(access.start(LOCAL, port, router()).await, WebAccessStatus::On { port });
        access.stop().await;
    }

    #[tokio::test]
    async fn starting_twice_and_stopping_twice_change_nothing() {
        let access = WebAccess::default();
        access.stop().await;
        assert_eq!(access.status(), WebAccessStatus::Off);

        let port = free_port().await;
        let on = WebAccessStatus::On { port };
        assert_eq!(access.start(LOCAL, port, router()).await, on);
        // Neither the same port again nor another one moves a server that is on.
        assert_eq!(access.start(LOCAL, port, router()).await, on);
        assert_eq!(access.start(LOCAL, free_port().await, router()).await, on);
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
            access.start(LOCAL, asked, router()).await,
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

        let WebAccessStatus::Failed { reason } = access.start(LOCAL, asked, router()).await else {
            panic!("expected a failure, got {:?}", access.status());
        };
        assert!(reason.contains(&format!("from {asked} to {}", asked + PORT_ATTEMPTS - 1)), "{reason}");
        assert!(reason.contains("choose a different port number"), "{reason}");
        for jargon in ["bind", "loopback", "socket", "os error"] {
            assert!(!reason.to_lowercase().contains(jargon), "{reason}");
        }

        drop(held);
        assert_eq!(access.start(LOCAL, asked, router()).await, WebAccessStatus::On { port: asked });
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
        access.start(LOCAL, port, endless).await;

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
    fn the_network_address_is_one_another_device_could_open_or_none() {
        // Depends on the machine: on a network it is that network's address, otherwise none.
        if let Some(ip) = network_address() {
            println!("network address: {ip}");
            assert!(ip.is_ipv4() && !ip.is_loopback() && !ip.is_unspecified());
        }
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
