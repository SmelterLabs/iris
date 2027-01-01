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

use axum::Router;
use serde::Serialize;
use std::net::{IpAddr, Ipv4Addr};
use std::ops::RangeInclusive;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{watch, Mutex};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::web_connections::listen;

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
/// The longest turning off waits for the private address to be taken away.
#[cfg(feature = "desktop")]
const PROVIDER_WAIT: Duration = Duration::from_secs(10);
/// The longest a stop is waited for.
const STOP_WAIT: Duration = Duration::from_secs(5);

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

    /// Serve on the first free one of `ports` of the address `ip` of this computer, or with
    /// the listener `held` for it. `router` is asked for once the port is known and before
    /// anything is answered there. Does nothing when already on.
    pub async fn start(
        &self,
        ip: IpAddr,
        ports: RangeInclusive<u16>,
        held: Option<TcpListener>,
        router: impl FnOnce(u16) -> Router,
    ) -> WebAccessStatus {
        let mut server = self.server.lock().await;
        if server.is_some() {
            return self.status();
        }
        self.status.send_replace(WebAccessStatus::Starting);

        let mut listener = held.and_then(|held| Some((held.local_addr().ok()?.port(), held)));
        for candidate in ports.clone() {
            if listener.is_none() {
                listener = hold(ip, candidate).await.map(|held| (candidate, held));
            }
        }
        let Some((port, listener)) = listener else {
            let (first, last) = ports.into_inner();
            let reason = if first == last {
                format!(
                    "Port {first} is in use by another app on this computer. Iris does not move to \
                     another port by itself, because your paired devices look for it there. Close \
                     that app, then turn this on again, or choose a different port number."
                )
            } else {
                format!(
                    "Iris could not use any port from {first} to {last} on this computer. \
                     Another app is probably using them. Close that app or choose a different \
                     port number, then turn this on again."
                )
            };
            self.status.send_replace(WebAccessStatus::Failed { reason });
            return self.status();
        };
        let router = router(port);

        let stop = CancellationToken::new();
        let task = tokio::spawn(crate::web_connections::serve(listener, router, true, stop.clone()));
        *server = Some(Server { stop, task });
        self.status.send_replace(WebAccessStatus::On { port });
        self.status()
    }

    /// Stop serving: close the port and every connection. No request begins after that, and
    /// one that was running is finished or dropped before the status says off. Does nothing
    /// when already off.
    pub async fn stop(&self) {
        let mut server = self.server.lock().await;
        if let Some(Server { stop, task }) = server.take() {
            stop.cancel();
            // Bounded by the server itself. The limit is for a step that does not give way,
            // such as a write to a slow disk: its connection can run nothing after it.
            let _ = tokio::time::timeout(STOP_WAIT, task).await;
        }
        self.status.send_replace(WebAccessStatus::Off);
    }
}

/// Loopback `X-Forwarded-For` headers are honored only while a local private-address forwarder
/// is confirmed active and pointing at this server.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
fn should_trust_proxy(private_address: Option<&crate::private_address::PrivateAddress>) -> bool {
    matches!(private_address, Some(crate::private_address::PrivateAddress::Ready { .. }))
}

/// The ports to try, starting with the one a private address `leads_to`, else the `saved` one.
/// When someone `stays` with that port, no other one will do: a device would look for Iris
/// where another program answers.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
fn ports_to_try(saved: u16, leads_to: Option<u16>, stays: bool) -> RangeInclusive<u16> {
    let first = leads_to.unwrap_or(saved);
    first..=if stays { first } else { first.saturating_add(PORT_ATTEMPTS - 1) }
}

/// Take `port` of `ip`, when it is free.
async fn hold(ip: IpAddr, port: u16) -> Option<TcpListener> {
    // Some systems let "every address" be taken on a port another app already holds on this
    // computer's own address, so that one is tried first.
    drop(listen((Ipv4Addr::LOCALHOST, port).into()).await.ok()?);
    listen((ip, port).into()).await.ok()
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
    use crate::private_address::{self, Asked, Kept, PrivateAddress, Run};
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
                let _ = window.emit_to(crate::MAIN_LABEL, CHANGED_EVENT, ());
            })
        }))
    }

    /// What the last look at this computer found for a private address. Looked at only when
    /// the Settings section asks (it is open, or a button in it was pressed), never on a timer.
    #[derive(Default)]
    pub struct PrivateAddressSeen(Mutex<Option<PrivateAddress>>);

    fn seen(app: &AppHandle, answer: Option<PrivateAddress>) {
        let active = should_trust_proxy(answer.as_ref());
        *app.state::<PrivateAddressSeen>().0.lock().unwrap_or_else(|e| e.into_inner()) = answer;
        if let Some(paired) = app.state::<PairedDevices>().0.get() {
            paired.set_trust_proxy(active);
        }
    }

    fn save_port(app: &AppHandle, port: u16) -> Result<(), String> {
        let state = app.state::<AppState>();
        apply_and_save(&state.config_path, &state.config, |cfg| {
            cfg.web_access.port = port;
            Ok(())
        })
        .map(|_| ())
        .map_err(|e| e.message)
    }

    /// Run `ask` with the provider's tool, off the async threads: the tool may take its time.
    async fn ask_provider<T: Send + 'static>(ask: impl FnOnce(Run) -> T + Send + 'static) -> Result<T, String> {
        tauri::async_runtime::spawn_blocking(move || ask(&private_address::run_tool)).await.map_err(|e| e.to_string())
    }

    fn save_kept(app: &AppHandle, kept: Kept) -> Result<(), String> {
        let state = app.state::<AppState>();
        apply_and_save(&state.config_path, &state.config, |cfg| {
            cfg.web_access.private_only = kept.only;
            cfg.web_access.private_port = kept.port;
            Ok(())
        })
        .map(|_| ())
        .map_err(|e| e.message)
    }

    /// Ask the private-address provider something for the running server and remember the
    /// answer. With the server off there is nothing to ask about. Answers with something to
    /// tell the person when the home network opened without them asking for it.
    async fn look(
        app: &AppHandle,
        asked: Asked,
        ask: fn(Run, u16) -> Result<PrivateAddress, String>,
    ) -> Result<Option<String>, String> {
        let WebAccessStatus::On { port } = app.state::<WebAccess>().status() else {
            seen(app, None);
            return Ok(None);
        };
        let saved = app.state::<AppState>().snapshot_config()?.web_access;
        let before = Kept { only: saved.private_only, port: saved.private_port };
        let (answer, kept) = tauri::async_runtime::spawn_blocking(move || {
            let answer = ask(&private_address::run_tool, port)?;
            let kept = private_address::keep(&private_address::run_tool, before, port, asked, &answer);
            Ok::<_, String>((answer, kept))
        })
        .await
        .map_err(|e| e.to_string())??;
        seen(app, Some(answer));

        if kept != before {
            save_kept(app, kept)?;
        }
        // The server keeps to this computer or answers on the home network as well, so the
        // listener is replaced when that changed.
        if kept.only != before.only {
            app.state::<WebAccess>().stop().await;
            apply_saved(app).await?;
        }
        let reopened = before.only && !kept.only && asked != Asked::ToGiveUp;
        Ok(reopened.then(|| {
            format!(
                "{} no longer has the private address of this Iris, so Iris answers on your home \
                 network again.",
                private_address::PROVIDER
            )
        }))
    }

    /// Look once, at launch, at whether a private address serves this Iris, so the server
    /// starts out answering where it should even if Settings is never opened. An address set
    /// up while Iris was closed is followed; one that is not found is not taken for gone,
    /// since the provider may still be starting.
    pub async fn follow_private_address(app: &AppHandle) -> Result<(), String> {
        look(app, Asked::AtLaunch, |run, port| Ok(private_address::detect(run, port))).await.map(|_| ())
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
        /// This computer's address on its own network: while on, on one, and answering there.
        pub home_address: Option<String>,
        /// The server answers only through a private address, not on the home network. Stays
        /// so while that address cannot be found.
        pub private_only: bool,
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
        let WebAccessConfig { enabled, port, start_at_login, private_only, .. } =
            app.state::<AppState>().snapshot_config()?.web_access;
        let status = app.state::<WebAccess>().status();
        let paired = devices(app);
        let home_address = match status {
            WebAccessStatus::On { port } if local_only() => Some(format!("http://127.0.0.1:{port}")),
            WebAccessStatus::On { .. } if private_only => None,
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
            private_only,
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

    /// The address of this computer the server listens on.
    fn listens_on(private_only: bool) -> IpAddr {
        if local_only() || private_only { Ipv4Addr::LOCALHOST } else { Ipv4Addr::UNSPECIFIED }.into()
    }

    /// Bring the server in line with the saved setting: at launch and after each change.
    pub async fn apply_saved(app: &AppHandle) -> Result<(), String> {
        apply(app, None).await
    }

    /// `apply_saved`, with the port already taken when `held` is given.
    async fn apply(app: &AppHandle, held: Option<TcpListener>) -> Result<(), String> {
        let WebAccessConfig { enabled, port: saved, private_only, private_port, .. } =
            app.state::<AppState>().snapshot_config()?.web_access;
        let access = app.state::<WebAccess>();
        if enabled {
            let files = app.clone();
            let frontend = Frontend::Lookup(Arc::new(move |path| {
                let asset = files.asset_resolver().get(path.to_string())?;
                Some(FrontendFile { bytes: asset.bytes, mime_type: asset.mime_type })
            }));
            let devices = devices(app);
            let proxy_active = should_trust_proxy(
                app.state::<PrivateAddressSeen>()
                    .0
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .as_ref(),
            );
            devices.set_trust_proxy(proxy_active);
            let ports = ports_to_try(
                saved,
                private_port.filter(|_| private_only),
                private_only || devices.a_device_needs_this_port(),
            );
            let status = access
                .start(listens_on(private_only), ports, held, |port| {
                    devices.serve_at(port, !private_only);
                    // Always behind the guard: being on means pairing is enforced.
                    build_router(WebContext::from_app(app.clone()), Some(frontend), Some(devices), Vec::new())
                })
                .await;
            // The port stays the same from now on: the devices that pair here come back to it.
            if let WebAccessStatus::On { port } = status {
                if port != saved {
                    save_port(app, port)?;
                }
            }
        } else {
            access.stop().await;
            seen(app, None);
        }
        // On means Iris stays in the tray when its window is closed; off means no tray.
        crate::keep_running::sync_tray(app, enabled);
        Ok(())
    }

    /// Read the state for the Settings section. This is also the one place that looks at
    /// what this computer has for a private address: the section asks when it is opened.
    #[tauri::command]
    pub async fn get_web_access(app: AppHandle) -> Result<WebAccessInfo, String> {
        let notice = look(&app, Asked::InSettings, |run, port| Ok(private_address::detect(run, port))).await?;
        Ok(WebAccessInfo { notice, ..info(&app)? })
    }

    /// Give the running server a private https address, through the provider.
    #[tauri::command]
    pub async fn web_access_set_up_private_address(app: AppHandle) -> Result<WebAccessInfo, String> {
        look(&app, Asked::InSettings, private_address::set_up).await?;
        info(&app)
    }

    /// Do without the private address: take it away when there is one, and answer on the home
    /// network again. Nothing else the provider serves is touched.
    #[tauri::command]
    pub async fn web_access_remove_private_address(app: AppHandle) -> Result<WebAccessInfo, String> {
        look(&app, Asked::ToGiveUp, private_address::remove).await?;
        info(&app)
    }

    /// Turn access on or off, optionally on another port: from Settings, or from the tray.
    /// The choice is saved before the server follows it, so it survives a restart, and takes
    /// effect before this returns. The paired devices are kept either way. Turning it off also
    /// stops Iris from starting at sign-in, which exists only for access.
    ///
    /// A private address never leads to a port Iris has given up: it is moved, or taken away,
    /// while Iris still has the port. If the provider refuses, a port change does not happen,
    /// and turning off goes ahead with something to tell the person, which is the answer.
    pub async fn switch(app: &AppHandle, enabled: bool, port: Option<u16>) -> Result<Option<String>, String> {
        let state = app.state::<AppState>();
        let saved = state.snapshot_config()?.web_access;
        if !enabled && saved.start_at_login {
            crate::keep_running::start_at_login(false)?;
        }
        let access = app.state::<WebAccess>();
        let running = match access.status() {
            WebAccessStatus::On { port } => Some(port),
            _ => None,
        };
        let to = port.unwrap_or(saved.port);
        let moves = to != saved.port;
        let needed_here = devices(app).a_device_needs_this_port();
        let mut notice = None;

        // Taken before anything else changes, so a port that is in use changes nothing.
        let mut held = None;
        if moves && enabled && (saved.private_only || needed_here) {
            held = hold(listens_on(saved.private_only), to).await;
            if held.is_none() {
                return Err(format!(
                    "Port {to} is in use by another app on this computer, so Iris stays with port {}. \
                     Choose a different number.",
                    saved.port
                ));
            }
        }
        let mut private_port = saved.private_port;
        if let Some(from) = running.or(saved.private_port).filter(|_| saved.private_only) {
            if moves && from != to {
                ask_provider(move |run| {
                    if enabled {
                        private_address::move_port(run, from, to).map(|_| ())
                    } else {
                        private_address::withdraw(run, from)
                    }
                })
                .await?
                .map_err(|why| private_address::not_moved(saved.port, to, &why))?;
                private_port = Some(to);
            } else if !enabled && running.is_some() {
                let asked = ask_provider(move |run| private_address::withdraw(run, from));
                // Turning off does not wait long for a tool that does not answer.
                let withdrawn = tokio::time::timeout(PROVIDER_WAIT, asked)
                    .await
                    .unwrap_or_else(|_| Err(format!("{} did not answer in time.", private_address::PROVIDER)))
                    .and_then(|withdrawn| withdrawn);
                notice = withdrawn.err().map(|why| private_address::still_leads(from, &why));
            }
        }

        apply_and_save(&state.config_path, &state.config, |cfg| {
            cfg.web_access.enabled = enabled;
            cfg.web_access.port = to;
            cfg.web_access.private_port = private_port;
            cfg.web_access.start_at_login &= enabled;
            Ok(())
        })
        .map_err(|e| e.message)?;
        // A new port means a new listener.
        if moves {
            access.stop().await;
        }
        apply(app, held).await?;

        if matches!(access.status(), WebAccessStatus::On { .. }) {
            if saved.private_only && running.is_none() {
                // Turning off took the address away.
                notice = look(app, Asked::InSettings, private_address::set_up).await.unwrap_or_else(Some);
            } else if moves && needed_here && !saved.private_only {
                notice = Some(format!(
                    "The port is now {to}. Devices that open Iris on your home network open the new \
                     address and pair once more."
                ));
            }
        }
        Ok(notice)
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
        let opened = look(&app, Asked::InSettings, |run, port| Ok(private_address::detect(run, port))).await?;
        Ok(WebAccessInfo { notice: notice.or(opened), ..info(&app)? })
    }

    /// Start Iris, hidden in the tray, when the person signs in to this computer, or stop
    /// doing so. Offered only while access is on.
    #[tauri::command]
    pub fn web_access_set_start_at_login(app: AppHandle, enabled: bool) -> Result<WebAccessInfo, String> {
        let state = app.state::<AppState>();
        if enabled && !state.snapshot_config()?.web_access.enabled {
            return Err("Turn on Phone & web first.".to_string());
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
            return Err("Turn on Phone & web first.".to_string());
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
    use axum::body::Body;
    use axum::extract::Request;
    use axum::middleware::Next;
    use axum::routing::{get, post};
    use axum::Json;
    use futures_util::StreamExt;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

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

    /// The ports tried for a saved `port` that no device depends on.
    fn from(port: u16) -> RangeInclusive<u16> {
        ports_to_try(port, None, false)
    }

    async fn free_port() -> u16 {
        hold_ports(1).await[0].local_addr().unwrap().port()
    }

    async fn start_near(access: &WebAccess, asked: u16, router: impl FnOnce(u16) -> Router) -> u16 {
        match access.start(LOCAL, from(asked), None, router).await {
            WebAccessStatus::On { port } => port,
            other => panic!("expected WebAccess to start near port {asked}, got {other:?}"),
        }
    }

    async fn start_on(access: &WebAccess, router: impl FnOnce(u16) -> Router) -> u16 {
        start_near(access, free_port().await, router).await
    }

    async fn ping(port: u16) -> Result<String, reqwest::Error> {
        reqwest::get(format!("http://127.0.0.1:{port}/ping")).await?.text().await
    }

    #[test]
    fn proxy_trust_is_enabled_only_when_private_address_forwarder_is_ready() {
        use crate::private_address::PrivateAddress;

        assert!(!should_trust_proxy(None));
        for inactive in [
            PrivateAddress::Missing,
            PrivateAddress::SignedOut,
            PrivateAddress::NotPermitted,
            PrivateAddress::Available,
            PrivateAddress::NeedsAdmin { command: "tailscale serve ...".into() },
            PrivateAddress::Unreadable { detail: "unexpected".into() },
        ] {
            assert!(!should_trust_proxy(Some(&inactive)), "{inactive:?}");
        }
        assert!(should_trust_proxy(Some(&PrivateAddress::Ready {
            address: "https://host.example.ts.net".into(),
        })));
    }

    #[tokio::test]
    async fn start_helper_uses_reported_port_when_initial_candidate_is_taken() {
        let held = hold_ports(1).await;
        let taken = held[0].local_addr().unwrap().port();
        let access = WebAccess::default();
        let port = start_near(&access, taken, |_| router()).await;
        assert_ne!(port, taken);
        assert_eq!(access.status(), WebAccessStatus::On { port });
        assert_eq!(ping(port).await.unwrap(), "pong");
        access.stop().await;
    }

    #[tokio::test]
    async fn starts_serves_and_stops_closing_the_port() {
        let access = WebAccess::default();
        assert_eq!(access.status(), WebAccessStatus::Off);
        let port = start_on(&access, |_| router()).await;
        assert_eq!(access.status(), WebAccessStatus::On { port });
        assert_eq!(ping(port).await.unwrap(), "pong");

        access.stop().await;
        assert_eq!(access.status(), WebAccessStatus::Off);
        assert!(ping(port).await.is_err());
        // The port is free for anyone again, this app included.
        assert_eq!(access.start(LOCAL, from(port), None, |_| router()).await, WebAccessStatus::On { port });
        access.stop().await;
    }

    #[tokio::test]
    async fn starting_twice_and_stopping_twice_change_nothing() {
        let access = WebAccess::default();
        access.stop().await;
        assert_eq!(access.status(), WebAccessStatus::Off);

        let port = start_on(&access, |_| router()).await;
        let on = WebAccessStatus::On { port };
        assert_eq!(access.status(), on);
        // Neither the same port again nor another one moves a server that is on.
        assert_eq!(access.start(LOCAL, from(port), None, |_| router()).await, on);
        assert_eq!(access.start(LOCAL, from(free_port().await), None, |_| router()).await, on);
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
            access.start(LOCAL, from(asked), None, |_| router()).await,
            WebAccessStatus::On { port: asked + 2 }
        );
        assert_eq!(ping(asked + 2).await.unwrap(), "pong");
        access.stop().await;
    }

    #[tokio::test]
    async fn a_port_that_devices_look_for_is_never_left_for_the_next_one() {
        assert_eq!(ports_to_try(8760, None, false), 8760..=8769);
        assert_eq!(ports_to_try(8760, None, true), 8760..=8760);
        // The port a private address leads to comes before the saved one.
        assert_eq!(ports_to_try(8760, Some(8761), true), 8761..=8761);

        let mut held = hold_ports(2).await;
        let port = held[0].local_addr().unwrap().port();
        held.pop(); // the next one is free
        let access = WebAccess::default();
        let asked_for_a_router = AtomicUsize::new(0);
        let start = || {
            access.start(LOCAL, ports_to_try(port, None, true), None, |_| {
                asked_for_a_router.fetch_add(1, SeqCst);
                router()
            })
        };
        let WebAccessStatus::Failed { reason } = start().await else {
            panic!("expected a failure, got {:?}", access.status());
        };
        assert!(reason.contains(&format!("Port {port} is in use")), "{reason}");
        assert!(reason.contains("choose a different port number"), "{reason}");
        assert_eq!(asked_for_a_router.load(SeqCst), 0);

        drop(held);
        assert_eq!(start().await, WebAccessStatus::On { port });
        access.stop().await;
    }

    #[tokio::test]
    async fn a_port_taken_beforehand_is_the_one_served_on() {
        let port = free_port().await;
        let held = hold(LOCAL, port).await.unwrap();
        assert!(hold(LOCAL, port).await.is_none());
        let access = WebAccess::default();
        let on = access.start(LOCAL, ports_to_try(port, None, true), Some(held), |_| router()).await;
        assert_eq!(on, WebAccessStatus::On { port });
        assert_eq!(ping(port).await.unwrap(), "pong");
        access.stop().await;
    }

    /// While Iris answers on every address of the computer, no other program can take its
    /// port on one of them and be sent the connections instead.
    /// (macOS has no such protection to ask for.)
    ///
    /// This is the only test that listens beyond this computer. Windows Firewall asks about
    /// that once for every newly built test program, so there it runs only when asked for:
    /// `cargo test --manifest-path src-tauri/Cargo.toml no_other_program_can_take_the_port -- --ignored`
    #[cfg(any(windows, target_os = "linux"))]
    #[cfg_attr(windows, ignore = "makes Windows Firewall ask; run it when changing how Iris listens")]
    #[tokio::test]
    async fn no_other_program_can_take_the_port_on_one_address() {
        let port = free_port().await;
        let _everywhere = listen((Ipv4Addr::UNSPECIFIED, port).into()).await.unwrap();
        for ip in [Some(LOCAL), network_address()].into_iter().flatten() {
            assert!(std::net::TcpListener::bind((ip, port)).is_err(), "{ip} could be taken");
        }
        // And one that has it already is noticed.
        if let Some(ip) = network_address() {
            let port = free_port().await;
            let _other = std::net::TcpListener::bind((ip, port)).unwrap();
            assert!(hold(Ipv4Addr::UNSPECIFIED.into(), port).await.is_none());
        }
    }

    #[tokio::test]
    async fn no_free_port_fails_with_a_reason_and_turning_on_again_recovers() {
        let held = hold_ports(PORT_ATTEMPTS).await;
        let asked = held[0].local_addr().unwrap().port();
        let access = WebAccess::default();

        let WebAccessStatus::Failed { reason } = access.start(LOCAL, from(asked), None, |_| router()).await else {
            panic!("expected a failure, got {:?}", access.status());
        };
        assert!(reason.contains(&format!("from {asked} to {}", asked + PORT_ATTEMPTS - 1)), "{reason}");
        assert!(reason.contains("choose a different port number"), "{reason}");
        for jargon in ["bind", "loopback", "socket", "os error"] {
            assert!(!reason.to_lowercase().contains(jargon), "{reason}");
        }

        drop(held);
        assert_eq!(access.start(LOCAL, from(asked), None, |_| router()).await, WebAccessStatus::On { port: asked });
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
        let port = start_on(&access, |_| endless).await;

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

    const HEAD: &str = "POST /run HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\n";

    /// A server with a `/run` route that takes its arguments as the real command route does.
    /// Its command waits for its turn, as a message to an agent does, and then takes effect.
    struct Commands {
        access: WebAccess,
        port: u16,
        /// Held by a test to keep every command waiting.
        turn: Arc<Mutex<()>>,
        /// One message for each request that reached the router.
        arrivals: tokio::sync::mpsc::UnboundedReceiver<()>,
        waiting: Arc<AtomicUsize>,
        done: Arc<AtomicUsize>,
    }

    impl Commands {
        async fn start() -> Self {
            let (arrived, arrivals) = tokio::sync::mpsc::unbounded_channel();
            let turn = Arc::new(Mutex::new(()));
            let (waiting, done) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
            let (queue, wait, finish) = (Arc::clone(&turn), Arc::clone(&waiting), Arc::clone(&done));
            let router = Router::new()
                .route(
                    "/run",
                    post(move |_args: Option<Json<serde_json::Value>>| async move {
                        wait.fetch_add(1, SeqCst);
                        let _turn = queue.lock().await;
                        finish.fetch_add(1, SeqCst);
                        "done"
                    }),
                )
                .layer(axum::middleware::from_fn(move |request: Request, next: Next| {
                    let _ = arrived.send(());
                    next.run(request)
                }));
            let access = WebAccess::default();
            let port = start_on(&access, |_| router).await;
            Self { access, port, turn, arrivals, waiting, done }
        }

        /// Open a connection and send `text` on it.
        async fn send(&self, text: &str) -> TcpStream {
            let mut connection = TcpStream::connect((LOCAL, self.port)).await.unwrap();
            connection.write_all(text.as_bytes()).await.unwrap();
            connection
        }

        async fn until_waiting(&self, count: usize) {
            let reached = tokio::time::timeout(Duration::from_secs(5), async {
                while self.waiting.load(SeqCst) < count {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await;
            assert!(reached.is_ok(), "the commands did not start");
        }
    }

    /// Send `rest` on a connection the server may already have closed, then wait until it is.
    async fn finish_late(mut connection: TcpStream, rest: &str) {
        let _ = connection.write_all(rest.as_bytes()).await;
        let mut answer = Vec::new();
        let closed = tokio::time::timeout(Duration::from_secs(5), connection.read_to_end(&mut answer)).await;
        assert!(closed.is_ok(), "the connection outlived the switch");
    }

    #[tokio::test]
    async fn a_request_held_back_until_after_stopping_does_not_run_its_command() {
        // What is sent before the switch, and what is withheld until after it.
        for (before, after) in [
            // The whole body is withheld.
            ("content-length: 2\r\n\r\n", "{}"),
            // The arguments are complete; only the end of the body is withheld.
            ("transfer-encoding: chunked\r\n\r\n2\r\n{}\r\n", "0\r\n\r\n"),
        ] {
            let mut commands = Commands::start().await;
            let held = commands.send(&format!("{HEAD}{before}")).await;
            commands.arrivals.recv().await.unwrap();

            commands.access.stop().await;
            assert_eq!(commands.access.status(), WebAccessStatus::Off);
            finish_late(held, after).await;
            assert_eq!(commands.waiting.load(SeqCst), 0, "a command ran after the switch: {before:?}");
        }

        // The same with the headers themselves unfinished.
        let commands = Commands::start().await;
        let held = commands.send(HEAD).await;
        tokio::time::sleep(Duration::from_millis(100)).await; // the server reads them

        commands.access.stop().await;
        finish_late(held, "content-length: 2\r\n\r\n{}").await;
        assert_eq!(commands.waiting.load(SeqCst), 0, "a command ran after the switch");
    }

    #[tokio::test]
    async fn commands_waiting_for_their_turn_do_not_take_effect_once_off() {
        let commands = Commands::start().await;
        let turn = commands.turn.lock().await;
        let mut sent = Vec::new();
        for _ in 0..5 {
            sent.push(commands.send(&format!("{HEAD}content-length: 2\r\n\r\n{{}}")).await);
        }
        commands.until_waiting(5).await;

        commands.access.stop().await;
        assert_eq!(commands.access.status(), WebAccessStatus::Off);
        // Their turn comes only now.
        drop(turn);
        for connection in sent {
            finish_late(connection, "").await;
        }
        assert_eq!(commands.done.load(SeqCst), 0, "a command took effect after the switch");
    }

    #[tokio::test]
    async fn a_command_runs_while_on_and_may_finish_shortly_after_the_switch() {
        let commands = Commands::start().await;
        let run = || {
            reqwest::Client::new()
                .post(format!("http://127.0.0.1:{}/run", commands.port))
                .json(&serde_json::json!({ "text": "x".repeat(100_000) }))
                .send()
        };
        assert_eq!(run().await.unwrap().text().await.unwrap(), "done");

        let turn = Arc::clone(&commands.turn).lock_owned().await;
        let midway = tokio::spawn(run());
        commands.until_waiting(2).await;
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            drop(turn);
        });
        commands.access.stop().await;
        assert_eq!(commands.done.load(SeqCst), 2);
        let _ = midway.await;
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
