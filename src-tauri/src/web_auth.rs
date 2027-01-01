//! Device sign-in for the web server: nothing is reachable without a paired device.
//!
//! A browser becomes a paired device by sending a one-time six-digit code, shown on the
//! computer, to `POST /api/pair`. It gets back a random 256-bit device key in a cookie. Only
//! the SHA-256 of the key is kept, in `web-devices.json` beside the config file. The cookie
//! says which device this is and opens the interface's own files, nothing more; for everything
//! else the page signs in (`sign_in`). `guard` is the one middleware in front of every route:
//! without a valid key only the pairing page, the pairing exchange and `/api/health` answer. A
//! server without pairing has `open_guard` there instead: it signs nobody in, but keeps
//! websites out.
//!
//! The pending code lives in `web-pairing-code.json` beside the config file, so a code can
//! be issued by another process (`iris-web pair`) for a server that is already running.
//!
//! `web-devices.json` is shared too: the desktop app and an `iris-web` with the same config
//! file use the same one. So it is read again before a key is accepted, and changed only
//! under a lock and on top of what it holds at that moment. A device removed in one process
//! is then out in all of them, and none writes it back.

use crate::private_files::lock_for_change;
use crate::web_connections::Visitor;
use axum::body::{Body, HttpBody};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::Engine;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio_util::sync::CancellationToken;

mod sign_in;
pub use sign_in::{SESSION_HEADER, SIGN_IN_HEADER};

/// Where a browser exchanges a pairing code for a device key.
pub const PAIR_ROUTE: &str = "/api/pair";
/// The pairing page, whoever asks: where a page goes whose browser is known but has no key
/// that is good here.
const PAIR_PAGE_ROUTE: &str = "/pair";
/// Answers 200 to a page that is signed in and 401 to any other; a page asks it whether it
/// still is.
pub const DEVICE_ROUTE: &str = "/api/device";
const EVENTS_ROUTE: &str = "/api/events";
pub const COOKIE_NAME: &str = "iris_device";

/// A code is good for this long, and for one use.
pub const CODE_LIFETIME_SECS: u64 = 5 * 60;
/// A code is thrown away after this many wrong tries, whoever made them.
const CODE_TRIES: u32 = 5;
/// Wrong tries one address may make before it is locked out.
const ADDRESS_FREE_TRIES: u32 = 3;
/// Wrong tries all addresses together may make before pairing is locked for everyone.
const OVERALL_FREE_TRIES: u32 = 10;
/// The first lockout. Each further wrong try doubles it, up to `LOCKOUT_MAX_SECS`.
const LOCKOUT_BASE_SECS: u64 = 30;
const LOCKOUT_MAX_SECS: u64 = 60 * 60;
/// Wrong tries are forgotten after this long without another.
const STRIKES_FORGOTTEN_SECS: u64 = 60 * 60;
/// How often a device's "last seen" is written and its cookie renewed.
const SEEN_INTERVAL_SECS: u64 = 60 * 60;
/// How often the devices file is looked at while a request is worked on or an answer is still
/// being sent, so both end when another process removes their device.
const REMOVED_CHECK_INTERVAL: Duration = Duration::from_secs(5);
/// How long a browser may take to send the body of the exchange, which is one short line.
const PAIR_BODY_TIMEOUT: Duration = Duration::from_secs(10);
/// The longest life a browser gives a cookie. Renewed while the device is in use, so a
/// device that stays away for less than this never has to pair again.
const COOKIE_MAX_AGE_SECS: u64 = 400 * 24 * 60 * 60;
/// Length of a device key in the cookie: 32 random bytes in URL-safe base64.
const KEY_LEN: usize = 43;
const NAME_MAX_CHARS: usize = 60;

const PAIR_PAGE: &str = include_str!("web_pair_page.html");
/// The pairing page is one fixed file with nothing of the visitor's in it.
const PAIR_PAGE_POLICY: &str = "default-src 'none'; script-src 'unsafe-inline'; \
     style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; \
     frame-ancestors 'none'";

pub fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("the operating system's random source");
    bytes
}

fn key_hash(key: &str) -> String {
    Sha256::digest(key.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Which of the `stored` hashes is that of `secret`. For every secret a browser presents:
/// each hash is compared in constant time, and all of them whether or not one matched.
fn position_of_secret<'a>(stored: impl IntoIterator<Item = &'a str>, secret: &str) -> Option<usize> {
    let hash = key_hash(secret);
    let mut found = None;
    for (index, stored) in stored.into_iter().enumerate() {
        if bool::from(stored.as_bytes().ct_eq(hash.as_bytes())) {
            found = Some(index);
        }
    }
    found
}

/// A name as it is stored: one line, single spaces, no control characters, at most
/// `NAME_MAX_CHARS`.
fn clean_name(name: &str) -> String {
    name.split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(NAME_MAX_CHARS)
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct StoredDevice {
    id: String,
    name: String,
    /// SHA-256 of the device key, in hex. The key itself is never stored.
    key_hash: String,
    paired_at_secs: u64,
    last_seen_secs: u64,
    /// The addresses it signs in at. Empty for a device that paired before there were keys and
    /// has not come back since.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    doors: Vec<sign_in::Door>,
}

#[derive(Default, Serialize, Deserialize)]
struct DevicesFile {
    #[serde(default)]
    devices: Vec<StoredDevice>,
}

/// A paired device as Settings shows it. Holds nothing that grants access.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub paired_at_secs: u64,
    pub last_seen_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairingCode {
    /// Six digits.
    pub code: String,
    pub expires_at_secs: u64,
    /// Wrong tries this code still survives.
    tries_left: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PairError {
    /// Too many wrong tries; nothing is checked until the lockout ends.
    Locked { retry_after_secs: u64 },
    /// There is no code to check against: none was asked for, or it expired or was used up.
    NoCode,
    Wrong,
}

/// Wrong tries of one address, or of everyone together.
#[derive(Default)]
struct Strikes {
    count: u32,
    last_secs: u64,
    locked_until_secs: u64,
}

impl Strikes {
    fn locked_for(&self, now: u64) -> u64 {
        self.locked_until_secs.saturating_sub(now)
    }

    fn add(&mut self, free: u32, now: u64) {
        if now.saturating_sub(self.last_secs) > STRIKES_FORGOTTEN_SECS {
            self.count = 0;
        }
        self.count += 1;
        self.last_secs = now;
        if self.count > free {
            let doublings = (self.count - free - 1).min(16);
            self.locked_until_secs = now + (LOCKOUT_BASE_SECS << doublings).min(LOCKOUT_MAX_SECS);
        }
    }
}

#[derive(Default)]
struct Inner {
    devices: Vec<StoredDevice>,
    /// The devices file as this process last read or wrote it; `None` when there was none.
    file: Option<Vec<u8>>,
    /// Ids of the devices removed by this process. They stay out whatever the file says: the
    /// removal may not have been saved, or an older Iris may have written its own list back.
    removed: HashSet<String>,
    /// Cancelled when the device is removed, which drops every request of it still being
    /// worked on and ends every answer still being sent to it.
    revoked: HashMap<String, CancellationToken>,
    by_address: HashMap<IpAddr, Strikes>,
    overall: Strikes,
    sign_ins: sign_in::SignIns,
}

impl Inner {
    /// End everything still going on for a device that is not in the list any more.
    fn cut_off_removed(&mut self) {
        let devices = &self.devices;
        self.revoked.retain(|id, revoked| {
            let paired = devices.iter().any(|d| d.id == *id);
            if !paired {
                revoked.cancel();
            }
            paired
        });
    }
}

/// Carried by every command `guard` let through for a paired device that is signed in. One
/// without it comes from a server without pairing.
#[derive(Clone, Debug)]
pub struct PairedDevice {
    pub id: String,
}

/// The device a valid key belongs to.
pub struct Access {
    id: String,
    revoked: CancellationToken,
    /// True about once an hour: the moment to send the cookie again with a fresh lifetime.
    renew: bool,
}

pub struct DeviceAuth {
    devices_path: PathBuf,
    code_path: PathBuf,
    state: Mutex<Inner>,
    /// Whether `X-Forwarded-For` on loopback connections is honored for per-IP pairing lockouts
    /// and rate limits. Disabled by default; toggled on only behind an explicit trusted local
    /// reverse proxy (`iris-web --trust-proxy`) or an active desktop private-address forwarder.
    trust_proxy: Arc<AtomicBool>,
    /// Called after the list of devices or the pending code changed.
    changed: Box<dyn Fn() + Send + Sync>,
}

impl DeviceAuth {
    /// The devices paired with the Iris whose config file is `config_path`. A missing
    /// devices file, or one that is not a list of devices, is no devices: everyone pairs again.
    pub fn beside_config(config_path: &Path, changed: impl Fn() + Send + Sync + 'static) -> Arc<Self> {
        let auth = Self {
            devices_path: config_path.with_file_name("web-devices.json"),
            code_path: config_path.with_file_name("web-pairing-code.json"),
            state: Mutex::default(),
            trust_proxy: Arc::new(AtomicBool::new(false)),
            changed: Box::new(changed),
        };
        let _ = auth.refresh(&mut auth.state());
        Arc::new(auth)
    }

    /// Enable or disable trusting `X-Forwarded-For` headers received over loopback connections.
    pub fn set_trust_proxy(&self, trusted: bool) {
        self.trust_proxy.store(trusted, Ordering::Release);
    }

    /// Whether `X-Forwarded-For` headers on loopback connections are currently trusted.
    pub fn trust_proxy(&self) -> bool {
        self.trust_proxy.load(Ordering::Acquire)
    }

    pub(crate) fn trust_proxy_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.trust_proxy)
    }

    fn state(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Replace `path` through a temporary file and a rename. The temporary file is always a
    /// new one, and on Unix only this user can open it from the moment it exists: whoever
    /// opens a file before its mode is changed can go on reading it afterwards. Answers with
    /// what the file now holds.
    fn write(path: &Path, body: &impl Serialize) -> Result<Vec<u8>, String> {
        let bytes = serde_json::to_vec_pretty(body).expect("serializes");
        let tmp = path.with_extension(format!("json.{}.tmp", uuid::Uuid::new_v4()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options
            .open(&tmp)
            .and_then(|mut file| file.write_all(&bytes))
            .and_then(|()| std::fs::rename(&tmp, path))
            .map(|()| bytes)
            .map_err(|e| {
                // The name is never used again, so nothing else would clear the file away.
                let _ = std::fs::remove_file(&tmp);
                format!("Iris could not save {}: {e}", path.display())
            })
    }

    /// Take over the devices file when it is not what this process last read or wrote:
    /// another process changed it. A missing file, or one that is not a list of devices, is
    /// no devices. When it cannot be read the list stays as it was, and that is an error.
    fn refresh(&self, state: &mut Inner) -> Result<(), String> {
        let mut tries = 0;
        let file = loop {
            match std::fs::read(&self.devices_path) {
                Ok(bytes) => break Some(bytes),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => break None,
                // Some systems refuse to open a file at the moment it is replaced.
                Err(_) if tries < 3 => {
                    tries += 1;
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) => return Err(format!("Iris could not read {}: {e}", self.devices_path.display())),
            }
        };
        if file == state.file {
            return Ok(());
        }
        state.devices = file
            .as_deref()
            .and_then(|bytes| serde_json::from_slice::<DevicesFile>(bytes).ok())
            .unwrap_or_default()
            .devices;
        state.file = file;
        let Inner { devices, removed, .. } = &mut *state;
        devices.retain(|d| !removed.contains(&d.id));
        state.cut_off_removed();
        Ok(())
    }

    /// Change the list of devices and save it, on top of what other processes saved. The
    /// change holds in this process even when it could not be saved, which is an error.
    fn update(&self, state: &mut Inner, change: impl FnOnce(&mut Vec<StoredDevice>)) -> Result<(), String> {
        let locked = lock_for_change(&self.devices_path)
            .map_err(|e| format!("Iris could not change {}: {e}", self.devices_path.display()))
            .and_then(|lock| self.refresh(state).map(|()| lock));
        change(&mut state.devices);
        state.cut_off_removed();
        let _lock = locked?;
        let saved = Self::write(&self.devices_path, &DevicesFile { devices: state.devices.clone() })?;
        state.file = Some(saved);
        Ok(())
    }

    /// The code a browser may pair with right now, if there is one. A code that has run
    /// out is taken off the disk the first time it is looked at.
    pub fn current_code(&self, now: u64) -> Option<PairingCode> {
        let raw = std::fs::read_to_string(&self.code_path).ok()?;
        let code = serde_json::from_str::<PairingCode>(&raw)
            .ok()
            .filter(|code| now < code.expires_at_secs && code.tries_left > 0);
        if code.is_none() {
            let _ = std::fs::remove_file(&self.code_path);
        }
        code
    }

    /// Replace the pending code with a new one.
    pub fn new_code(&self, now: u64) -> Result<PairingCode, String> {
        // Six digits with every value equally likely: numbers past the last whole million
        // that fits in 32 bits are drawn again.
        let digits = loop {
            let draw = u32::from_le_bytes(random_bytes());
            if draw < 4_294_000_000 {
                break draw % 1_000_000;
            }
        };
        let code = PairingCode {
            code: format!("{digits:06}"),
            expires_at_secs: now + CODE_LIFETIME_SECS,
            tries_left: CODE_TRIES,
        };
        let _state = self.state();
        Self::write(&self.code_path, &code)?;
        Ok(code)
    }

    /// Exchange a pairing code for a device's key. The key is returned once and never stored.
    /// Every failure counts against `peer` and against everyone together.
    #[cfg(test)]
    pub fn pair(&self, peer: IpAddr, code: &str, name: &str, now: u64) -> Result<String, PairError> {
        self.pair_page(peer, code, name, &HeaderMap::new(), now)
    }

    /// `pair` for the page that sent `headers`. A browser that shows the key of a device Iris
    /// still knows stays that device: it gets a new key, and signs in anew at this address.
    fn pair_page(
        &self,
        peer: IpAddr,
        code: &str,
        name: &str,
        headers: &HeaderMap,
        now: u64,
    ) -> Result<String, PairError> {
        let known = cookies(headers, COOKIE_NAME).find_map(|key| self.verify(key, now)).map(|access| access.id);
        let mut state = self.state();
        let locked = state
            .overall
            .locked_for(now)
            .max(state.by_address.get(&peer).map_or(0, |s| s.locked_for(now)));
        if locked > 0 {
            return Err(PairError::Locked { retry_after_secs: locked });
        }

        let pending = self.current_code(now);
        let matches = pending
            .as_ref()
            .is_some_and(|p| bool::from(p.code.as_bytes().ct_eq(code.as_bytes())));
        if !matches {
            state.overall.add(OVERALL_FREE_TRIES, now);
            state.by_address.retain(|_, s| now.saturating_sub(s.last_secs) <= STRIKES_FORGOTTEN_SECS);
            state.by_address.entry(peer).or_default().add(ADDRESS_FREE_TRIES, now);
            let Some(mut pending) = pending else {
                return Err(PairError::NoCode);
            };
            pending.tries_left -= 1;
            if pending.tries_left == 0 {
                let _ = std::fs::remove_file(&self.code_path);
                drop(state);
                (self.changed)();
            } else {
                let _ = Self::write(&self.code_path, &pending);
            }
            return Err(PairError::Wrong);
        }

        let _ = std::fs::remove_file(&self.code_path);
        state.by_address.remove(&peer);
        let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<32>());
        let name = clean_name(name);
        let mut device = StoredDevice {
            id: uuid::Uuid::new_v4().to_string(),
            name: if name.is_empty() { "Browser".to_string() } else { name },
            key_hash: key_hash(&key),
            paired_at_secs: now,
            last_seen_secs: now,
            doors: Vec::new(),
        };
        let address = state.sign_ins.address(headers);
        let before = state.devices.clone();
        let saved = self.update(&mut state, |devices| {
            if let Some(index) = devices.iter().position(|d| Some(&d.id) == known.as_ref()) {
                let known = devices.remove(index);
                device = StoredDevice { key_hash: device.key_hash, paired_at_secs: now, last_seen_secs: now, ..known };
            }
            if let Some(address) = address {
                device.pair_again_at(address, now);
            }
            devices.push(device);
        });
        // A device that could not be written down would be forgotten at the next start, so
        // it is not let in now either.
        if saved.is_err() {
            state.devices = before;
            return Err(PairError::NoCode);
        }
        drop(state);
        (self.changed)();
        Ok(key)
    }

    /// The device a key belongs to, or `None` when that is no paired device.
    pub fn verify(&self, key: &str, now: u64) -> Option<Access> {
        if key.len() != KEY_LEN {
            return None;
        }
        let mut state = self.state();
        // Another process may have removed the device. A list that cannot be read lets
        // nobody in.
        self.refresh(&mut state).ok()?;
        let index = position_of_secret(state.devices.iter().map(|d| d.key_hash.as_str()), key)?;
        let renew = now.saturating_sub(state.devices[index].last_seen_secs) >= SEEN_INTERVAL_SECS;
        let id = state.devices[index].id.clone();
        if renew {
            let mut paired = false;
            let _ = self.update(&mut state, |devices| {
                if let Some(device) = devices.iter_mut().find(|d| d.id == id) {
                    device.last_seen_secs = now;
                    paired = true;
                }
            });
            // Removed by another process since the list was read above.
            if !paired {
                return None;
            }
        }
        let revoked = state.revoked.entry(id.clone()).or_default().clone();
        Some(Access { id, revoked, renew })
    }

    /// Whether the device `revoked` belongs to is out by now, in this process or another.
    fn is_removed(&self, revoked: &CancellationToken) -> bool {
        // Cancels the token when the device is gone from the file.
        let _ = self.refresh(&mut self.state());
        revoked.is_cancelled()
    }

    /// Ends when the device `revoked` belongs to is removed, by this process or another.
    async fn until_removed(self: Arc<Self>, revoked: CancellationToken) {
        while tokio::time::timeout(REMOVED_CHECK_INTERVAL, revoked.cancelled()).await.is_err() {
            self.is_removed(&revoked);
        }
    }

    /// The body of a request of the device `revoked` belongs to. The device is looked up once
    /// more when all of it is there, before the command that waits for it can begin: the body
    /// may end long after the head, whose key was good.
    fn while_paired(self: Arc<Self>, body: Body, revoked: CancellationToken) -> Body {
        if body.is_end_stream() {
            return body;
        }
        let last_look = futures_util::stream::once(async move {
            self.is_removed(&revoked)
                .then(|| Err(axum::Error::new("this device is not paired any more")))
        });
        Body::from_stream(body.into_data_stream().chain(last_look.filter_map(std::future::ready)))
    }

    pub fn devices(&self) -> Vec<Device> {
        let mut state = self.state();
        let _ = self.refresh(&mut state);
        state
            .devices
            .iter()
            .map(|d| Device {
                id: d.id.clone(),
                name: d.name.clone(),
                paired_at_secs: d.paired_at_secs,
                last_seen_secs: d.last_seen_secs,
            })
            .collect()
    }

    pub fn rename(&self, id: &str, name: &str) -> Result<(), String> {
        let name = clean_name(name);
        if name.is_empty() {
            return Err("Type a name for the device.".to_string());
        }
        let mut paired = false;
        let saved = self.update(&mut self.state(), |devices| {
            if let Some(device) = devices.iter_mut().find(|d| d.id == id) {
                device.name = name;
                paired = true;
            }
        });
        if !paired {
            return Err("That device is no longer paired.".to_string());
        }
        saved
    }

    /// Remove one device, or every device with `None`. Its access ends at once: the key
    /// stops working, every request of it still being worked on is dropped where it waits,
    /// and every answer still being sent to it, an event stream included, is cut. Another
    /// process with the same devices file refuses the key from then on too, and cuts what is
    /// still going on there within `REMOVED_CHECK_INTERVAL`.
    pub fn remove(&self, id: Option<&str>) -> Result<(), String> {
        let mut state = self.state();
        let mut removed = Vec::new();
        let saved = self.update(&mut state, |devices| {
            devices.retain(|d| {
                let goes = id.is_none_or(|id| d.id == id);
                if goes {
                    removed.push(d.id.clone());
                }
                !goes
            });
        });
        state.removed.extend(removed);
        saved
    }
}

fn answer(status: StatusCode, body: serde_json::Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

fn refuse(status: StatusCode, message: &str) -> Response {
    answer(status, json!({ "error": message }))
}

fn not_paired() -> Response {
    answer(
        StatusCode::UNAUTHORIZED,
        json!({ "error": "This device is not paired with Iris.", "pairing": "required" }),
    )
}

/// Whether a request that changes something was made by a page of this server itself. A
/// browser names the page's address in `Origin` on every such request; it has to be the
/// address this server was reached on. A request without `Origin` is not from a page of
/// another site unless the browser says so in `Sec-Fetch-Site`.
fn from_this_address(headers: &HeaderMap) -> bool {
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    match text("origin") {
        Some(origin) => {
            let address = origin
                .strip_prefix("http://")
                .or_else(|| origin.strip_prefix("https://"));
            address.is_some_and(|address| {
                [text("host"), text("x-forwarded-host")]
                    .into_iter()
                    .flatten()
                    .any(|reached| reached.eq_ignore_ascii_case(address))
            })
        }
        None => text("sec-fetch-site").is_none_or(|site| site == "same-origin" || site == "none"),
    }
}

/// How the page that made a request relates to the address it asked. Only the browser can set
/// it (no script may set a `Sec-` header), and it does so only when it asks an https address
/// or this computer itself (`localhost`, `127.0.0.1`).
const FETCH_SITE: &str = "sec-fetch-site";

/// The host in an address such as `iris.example:8765` or `[::1]:8765`, in lower case.
pub fn host_of(address: &str) -> Option<String> {
    let address = address.trim().parse::<axum::http::uri::Authority>().ok()?;
    let host = address.host().trim_matches(['[', ']']).trim_end_matches('.');
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

/// Whether the address a request was sent to can be told from one that a website pointed at
/// this server (DNS rebinding). Such a website is opened over plain http, by its own name:
///
/// - It has no certificate for a server it does not run, so over https it never gets here.
///   `Sec-Fetch-Site` on a request for a name therefore means that a forwarder in front of
///   this server answers https. `X-Forwarded-Proto` does not: a page can write it itself.
/// - Otherwise every name the request gives must be an IP address, `localhost`, or one the
///   operator listed. A website can point none of those here.
fn at_known_address(headers: &HeaderMap, own_names: &[String]) -> bool {
    let known = |address: &str| {
        host_of(address).is_some_and(|host| {
            host == "localhost" || host.parse::<IpAddr>().is_ok() || own_names.contains(&host)
        })
    };
    headers.contains_key(FETCH_SITE)
        || ["host", "x-forwarded-host"]
            .into_iter()
            .flat_map(|name| headers.get_all(name))
            .all(|value| value.to_str().is_ok_and(|names| names.split(',').all(known)))
}

/// `from_this_address` for a server without pairing, where a forwarder may replace `Host` and
/// not say so. The browser's own word counts first; without it, a page at a name the operator
/// listed is a page of this server too.
fn from_own_page(headers: &HeaderMap, own_names: &[String]) -> bool {
    if let Some(site) = headers.get(FETCH_SITE) {
        return site == "same-origin" || site == "none";
    }
    from_this_address(headers)
        || headers
            .get(header::ORIGIN)
            .and_then(|origin| origin.to_str().ok()?.split_once("://"))
            .and_then(|(_, address)| host_of(address))
            .is_some_and(|host| own_names.contains(&host))
}

/// The middleware in front of every route of a server without pairing. Whoever can reach the
/// server may use it, but a website open in their browser may not. `own_names` are the names
/// the operator listed, as `host_of` gives them.
pub async fn open_guard(State(own_names): State<Arc<[String]>>, request: Request, next: Next) -> Response {
    let headers = request.headers();
    let path = request.uri().path();
    let reads = request.method() == Method::GET || request.method() == Method::HEAD;
    // A browser names the page in `Origin` on every request that is not a `GET` or `HEAD`.
    // One with neither header comes from a program, which no website can speak through.
    let program = !reads && !headers.contains_key(header::ORIGIN) && !headers.contains_key(FETCH_SITE);
    // What tells a website nothing: the interface's own files, the health answer, and media,
    // whose address holds a random token that only a command gives out.
    let harmless = reads
        && (!path.starts_with("/api/") || path == "/api/health" || path.starts_with("/api/media/"));

    if !program && !harmless && !at_known_address(headers, &own_names) {
        return refuse(
            StatusCode::FORBIDDEN,
            "This Iris server does not know the name in its address. Open it by its IP address \
             or over https, or start iris-web with --allow-host and the name.",
        );
    }
    if !reads {
        if !from_own_page(headers, &own_names) {
            return refuse(StatusCode::FORBIDDEN, "This request did not come from Iris.");
        }
        // JSON is a body type a page of another site cannot send without asking first; the
        // upload route checks for its own. A program may leave the type out of a command
        // without arguments (`curl -X POST`): the check is there for browsers.
        let allowed = match headers.get(header::CONTENT_TYPE) {
            None => program,
            Some(kind) => kind.to_str().is_ok_and(|kind| {
                let kind = kind.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
                kind == "application/json" || (kind.starts_with("application/") && kind.ends_with("+json"))
            }),
        };
        if !allowed && path != crate::web_server::UPLOAD_ROUTE {
            return refuse(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Send the request as application/json.");
        }
    }
    next.run(request).await
}

/// Whether the page that sent a request is at an https address.
fn is_https(headers: &HeaderMap) -> bool {
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("");
    text("origin").starts_with("https://")
        || text("referer").starts_with("https://")
        || text("x-forwarded-proto").eq_ignore_ascii_case("https")
}

fn set_cookie(name: &str, value: &str, path: &str, headers: &HeaderMap) -> HeaderValue {
    let secure = if is_https(headers) { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{name}={value}; Path={path}; Max-Age={COOKIE_MAX_AGE_SECS}; HttpOnly; SameSite=Strict{secure}"
    ))
    .expect("keys and paths are plain ASCII")
}

/// The values a request gives for the cookie `name`.
fn cookies<'a>(headers: &'a HeaderMap, name: &'a str) -> impl Iterator<Item = &'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(move |pair| pair.trim().strip_prefix(name)?.strip_prefix('='))
}

/// The other end of the connection a request came on.
fn connected_from(request: &Request) -> IpAddr {
    request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED), |info| info.0.ip())
}

/// The client address for pairing lockouts and rate limiting.
///
/// `X-Forwarded-For` is ignored by default so local callers cannot spoof another IP to bypass
/// lockouts or rate limits. Only when `trust_proxy` is explicitly enabled and the connection
/// comes from loopback (a trusted local reverse proxy or private-address forwarder) is the
/// rightmost valid address in the last `X-Forwarded-For` header used.
pub(crate) fn client_ip(peer: IpAddr, headers: &HeaderMap, trust_proxy: bool) -> IpAddr {
    if !trust_proxy || !peer.to_canonical().is_loopback() {
        return peer;
    }
    headers
        .get_all("x-forwarded-for")
        .iter()
        .next_back()
        .and_then(|v| v.to_str().ok())
        .and_then(|named| named.rsplit(',').next())
        .and_then(|addr| addr.trim().parse().ok())
        .unwrap_or(peer)
}

/// The address a request comes from, honoring `X-Forwarded-For` on loopback only when
/// `trust_proxy` is enabled.
fn peer_of(request: &Request, trust_proxy: bool) -> IpAddr {
    client_ip(connected_from(request), request.headers(), trust_proxy)
}

/// The body of a request of the exchange or the sign-in: one short line that arrives at once.
async fn small_body(body: Body) -> Option<axum::body::Bytes> {
    tokio::time::timeout(PAIR_BODY_TIMEOUT, axum::body::to_bytes(body, 4096)).await.ok()?.ok()
}

fn pairing_page(status: StatusCode) -> Response {
    (
        status,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::CONTENT_SECURITY_POLICY, PAIR_PAGE_POLICY),
            (header::X_FRAME_OPTIONS, "DENY"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
        PAIR_PAGE,
    )
        .into_response()
}

#[derive(Deserialize)]
struct PairRequest {
    code: String,
    #[serde(default)]
    name: String,
}

/// The one middleware in front of every route of a server with pairing on.
pub async fn guard(State(auth): State<Arc<DeviceAuth>>, mut request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    let reads = request.method() == Method::GET || request.method() == Method::HEAD;
    let headers = request.headers().clone();

    // A request that changes something has to come from a page of this server, in a form
    // a page of another site cannot send without asking first.
    if !reads {
        if !from_this_address(&headers) {
            return refuse(StatusCode::FORBIDDEN, "This request did not come from Iris.");
        }
        let json = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"));
        // The upload route checks for its own body type.
        if !json && path != crate::web_server::UPLOAD_ROUTE {
            return refuse(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Send the request as application/json.");
        }
    }

    if reads && path == "/api/health" {
        let mut response = next.run(request).await;
        // So a page signs in before its first command instead of after a refused one.
        response.headers_mut().insert(SIGN_IN_HEADER, HeaderValue::from_static("required"));
        return response;
    }
    if reads && path == PAIR_PAGE_ROUTE {
        return pairing_page(StatusCode::OK);
    }

    if path == PAIR_ROUTE && request.method() == Method::POST {
        // Counting wrong codes against the real device behind an explicitly trusted local
        // forwarder keeps one device's mistakes from locking out others, while direct loopback
        // connections ignore spoofable X-Forwarded-For headers by default.
        let peer = peer_of(&request, auth.trust_proxy());
        let Some(asked) = small_body(request.into_body())
            .await
            .and_then(|body| serde_json::from_slice::<PairRequest>(&body).ok())
        else {
            return refuse(StatusCode::BAD_REQUEST, "Type the six digits shown on your computer.");
        };
        // The time is taken only now: the code has to be good when it is checked, not when
        // the request began.
        return match auth.pair_page(peer, &asked.code, &asked.name, &headers, now_secs()) {
            Ok(key) => {
                let mut response = answer(StatusCode::OK, json!({}));
                response
                    .headers_mut()
                    .insert(header::SET_COOKIE, set_cookie(COOKIE_NAME, &key, "/", &headers));
                response
            }
            Err(PairError::Locked { retry_after_secs }) => {
                let wait = match retry_after_secs {
                    1 => "a second".to_string(),
                    2..=90 => format!("{retry_after_secs} seconds"),
                    _ => format!("{} minutes", retry_after_secs.div_ceil(60)),
                };
                let mut response = refuse(
                    StatusCode::TOO_MANY_REQUESTS,
                    &format!("Too many wrong codes. Wait {wait}, then try again."),
                );
                response
                    .headers_mut()
                    .insert(header::RETRY_AFTER, HeaderValue::from(retry_after_secs));
                response
            }
            Err(PairError::NoCode) => refuse(
                StatusCode::FORBIDDEN,
                "That code is no longer good. Get a new one: on your computer, open Settings → Web \
                 and mobile access and choose Pair a device, or run iris-web pair on a server.",
            ),
            Err(PairError::Wrong) => refuse(
                StatusCode::FORBIDDEN,
                "That code is not right. Check the six digits and try again.",
            ),
        };
    }

    let key = cookies(&headers, COOKIE_NAME).next();
    let Some((key, access)) = key.and_then(|key| Some((key, auth.verify(key, now_secs())?))) else {
        // A person opening the address gets the pairing page; anything else gets an answer
        // a program can read.
        if reads && !path.starts_with("/api/") {
            return pairing_page(StatusCode::UNAUTHORIZED);
        }
        return not_paired();
    };
    if let Some(visitor) = request.extensions().get::<Visitor>() {
        visitor.mark_paired();
    }
    if !reads && sign_in::is_step(&path) {
        let peer = connected_from(&request);
        return sign_in::answer_step(&auth, &access.id, key, peer, request).await;
    }
    // The cookie alone opens the interface's own files, which are the same for everyone, and
    // media, whose address holds a random token that only a command gives out. Neither can
    // carry the session: the browser asks for them by itself.
    let cookie_is_enough = reads && (!path.starts_with("/api/") || path.starts_with("/api/media/"));
    if !cookie_is_enough {
        if !auth.has_session(&access.id, &request) {
            return sign_in::not_signed_in();
        }
        request.extensions_mut().insert(PairedDevice { id: access.id.clone() });
    }

    let response = if path == DEVICE_ROUTE {
        answer(StatusCode::OK, json!({}))
    } else {
        // The key was good when the headers arrived. The body may come much later, and the
        // command may wait its turn behind others, so a removal has to end the request here
        // too. It is looked at first: a command that could go on at that moment does not.
        // What is dropped stops where it waits, as when the browser closes the connection.
        let revoked = access.revoked.clone();
        let request = request.map(|body| Arc::clone(&auth).while_paired(body, revoked));
        tokio::select! {
            biased;
            () = Arc::clone(&auth).until_removed(access.revoked.clone()) => return not_paired(),
            response = next.run(request) => response,
        }
    };
    let (mut parts, body) = response.into_parts();
    if access.renew {
        parts.headers.append(header::SET_COOKIE, set_cookie(COOKIE_NAME, key, "/", &headers));
    }
    let body = body.into_data_stream().take_until(auth.until_removed(access.revoked));
    Response::from_parts(parts, Body::from_stream(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::{get, post};
    use axum::Router;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    const PEER: IpAddr = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 10));
    const OTHER: IpAddr = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 11));
    const T0: u64 = 1_800_000_000;

    fn auth_in(dir: &Path) -> Arc<DeviceAuth> {
        DeviceAuth::beside_config(&dir.join("config.json"), || {})
    }

    /// A code that is certainly not `code`.
    fn wrong(code: &str) -> String {
        if code == "000000" { "000001".into() } else { "000000".into() }
    }

    #[test]
    fn a_code_is_six_digits_pairs_once_and_is_replaced_by_the_next() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        assert_eq!(auth.current_code(T0), None);
        assert_eq!(auth.pair(PEER, "123456", "Phone", T0), Err(PairError::NoCode));

        let first = auth.new_code(T0).unwrap();
        assert!(first.code.len() == 6 && first.code.bytes().all(|b| b.is_ascii_digit()));
        assert_eq!(first.expires_at_secs, T0 + CODE_LIFETIME_SECS);
        assert_eq!(auth.current_code(T0 + 10), Some(first.clone()));

        // Asking again replaces the code: the earlier one no longer pairs.
        let second = loop {
            let next = auth.new_code(T0 + 20).unwrap();
            if next.code != first.code {
                break next;
            }
        };
        assert_eq!(auth.pair(PEER, &first.code, "Phone", T0 + 21), Err(PairError::Wrong));

        let key = auth.pair(PEER, &second.code, "Phone", T0 + 30).unwrap();
        assert_eq!(key.len(), KEY_LEN);
        // Single use.
        assert_eq!(auth.current_code(T0 + 31), None);
        assert_eq!(auth.pair(OTHER, &second.code, "Tablet", T0 + 31), Err(PairError::NoCode));
        assert_eq!(auth.devices().len(), 1);
    }

    #[test]
    fn a_code_expires() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let code = auth.new_code(T0).unwrap();
        let late = T0 + CODE_LIFETIME_SECS;
        assert_eq!(auth.current_code(late - 1), Some(code.clone()));
        assert!(dir.path().join("web-pairing-code.json").exists());
        assert_eq!(auth.current_code(late), None);
        // An expired code does not stay on disk.
        assert!(!dir.path().join("web-pairing-code.json").exists());
        assert_eq!(auth.pair(PEER, &code.code, "Phone", late), Err(PairError::NoCode));
        assert!(auth.devices().is_empty());
    }

    #[test]
    fn a_code_is_thrown_away_after_five_wrong_tries_from_anywhere() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let code = auth.new_code(T0).unwrap();
        // Five different addresses, so no address is locked out; the code still dies.
        for n in 0..CODE_TRIES {
            let peer = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 100 + n as u8));
            assert_eq!(auth.pair(peer, &wrong(&code.code), "x", T0 + 1), Err(PairError::Wrong));
        }
        assert_eq!(auth.current_code(T0 + 2), None);
        assert_eq!(auth.pair(PEER, &code.code, "Phone", T0 + 2), Err(PairError::NoCode));
    }

    #[test]
    fn wrong_tries_lock_an_address_out_for_longer_each_time() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let mut now = T0;
        for _ in 0..ADDRESS_FREE_TRIES {
            assert_eq!(auth.pair(PEER, "000000", "x", now), Err(PairError::NoCode));
        }
        // The next wrong try starts the first lockout, and each one after doubles it.
        let mut expected = LOCKOUT_BASE_SECS;
        for _ in 0..4 {
            assert_eq!(auth.pair(PEER, "000000", "x", now), Err(PairError::NoCode));
            assert_eq!(
                auth.pair(PEER, "000000", "x", now + 1),
                Err(PairError::Locked { retry_after_secs: expected - 1 })
            );
            now += expected;
            expected *= 2;
        }
        // While one address is locked out, another can still pair, and so can the first
        // once its lockout has passed.
        let code = auth.new_code(now).unwrap();
        assert!(auth.pair(OTHER, &code.code, "Tablet", now).is_ok());
        let code = auth.new_code(now).unwrap();
        assert!(auth.pair(PEER, &code.code, "Phone", now).is_ok());
    }

    #[test]
    fn a_lockout_never_grows_past_an_hour_and_is_forgotten_after_a_quiet_hour() {
        let mut strikes = Strikes::default();
        let mut now = T0;
        for _ in 0..40 {
            strikes.add(0, now);
            assert!(strikes.locked_for(now) <= LOCKOUT_MAX_SECS);
            now += strikes.locked_for(now);
        }
        assert_eq!(strikes.locked_for(now - 1), 1);
        strikes.add(0, now);
        assert_eq!(strikes.locked_for(now), LOCKOUT_MAX_SECS);
        now += STRIKES_FORGOTTEN_SECS + 1;
        strikes.add(0, now);
        assert_eq!(strikes.locked_for(now), LOCKOUT_BASE_SECS);
    }

    #[test]
    fn many_addresses_together_lock_pairing_for_everyone() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        for n in 0..=OVERALL_FREE_TRIES {
            let peer = IpAddr::V4(Ipv4Addr::new(198, 51, 100, n as u8));
            assert_eq!(auth.pair(peer, "000000", "x", T0), Err(PairError::NoCode));
        }
        // An address that never tried is locked out too, even with the right code.
        let code = auth.new_code(T0).unwrap();
        assert_eq!(
            auth.pair(PEER, &code.code, "Phone", T0),
            Err(PairError::Locked { retry_after_secs: LOCKOUT_BASE_SECS })
        );
        assert!(auth.pair(PEER, &code.code, "Phone", T0 + LOCKOUT_BASE_SECS).is_ok());
    }

    /// The most guesses anyone can make at one code: the code's own limit, whatever the
    /// lockouts allow. Five in a million.
    #[test]
    fn a_code_cannot_be_guessed_within_its_lifetime() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let code = auth.new_code(T0).unwrap();
        let mut checked = 0;
        for second in 0..CODE_LIFETIME_SECS {
            for n in 0..50u32 {
                let peer = IpAddr::V4(Ipv4Addr::from(0xC633_6400 + (second as u32 * 50 + n) % 250));
                if auth.pair(peer, &wrong(&code.code), "x", T0 + second) == Err(PairError::Wrong) {
                    checked += 1;
                }
            }
        }
        assert_eq!(checked, CODE_TRIES);
    }

    #[test]
    fn a_pending_code_is_only_ever_written_to_a_new_file_of_its_own() {
        use std::io::Read;

        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        // Someone already holds a file under the predictable temporary name open.
        let predictable = dir.path().join("web-pairing-code.json.tmp");
        std::fs::write(&predictable, "").unwrap();
        let mut held = std::fs::File::open(&predictable).unwrap();

        let code = auth.new_code(T0).unwrap();
        // A wrong try writes the pending code again.
        assert_eq!(auth.pair(PEER, &wrong(&code.code), "x", T0), Err(PairError::Wrong));

        let mut seen = String::new();
        held.read_to_string(&mut seen).unwrap();
        assert_eq!(seen, "");
        assert_eq!(auth.current_code(T0).unwrap().code, code.code);
        // Nothing sets the mode after the file is created, so this is the mode it began with.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let written = std::fs::metadata(dir.path().join("web-pairing-code.json")).unwrap();
            assert_eq!(written.permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn no_temporary_file_stays_behind_whether_or_not_the_write_worked() {
        let names = |dir: &Path| -> Vec<String> {
            std::fs::read_dir(dir)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect()
        };
        let dir = tempfile::tempdir().unwrap();
        auth_in(dir.path()).new_code(T0).unwrap();
        assert_eq!(names(dir.path()), ["web-pairing-code.json"]);

        // A folder in the file's place makes the rename fail.
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("web-pairing-code.json")).unwrap();
        assert!(auth_in(dir.path()).new_code(T0).is_err());
        assert_eq!(names(dir.path()), ["web-pairing-code.json"]);
    }

    #[test]
    fn only_a_hash_of_the_key_is_written_and_it_survives_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let code = auth.new_code(T0).unwrap();
        let key = auth.pair(PEER, &code.code, "  Kitchen\ttablet\n ", T0).unwrap();

        let written = std::fs::read_to_string(dir.path().join("web-devices.json")).unwrap();
        assert!(!written.contains(&key));
        assert!(written.contains(&key_hash(&key)));
        assert!(!dir.path().join("web-pairing-code.json").exists());
        for entry in std::fs::read_dir(dir.path()).unwrap() {
            let body = std::fs::read(entry.unwrap().path()).unwrap();
            assert!(!String::from_utf8_lossy(&body).contains(&key));
        }

        // A new process reads the file and knows the device by its key.
        let restarted = auth_in(dir.path());
        assert!(restarted.verify(&key, T0 + 5).is_some());
        assert_eq!(
            restarted.devices(),
            vec![Device {
                id: auth.devices()[0].id.clone(),
                name: "Kitchen tablet".into(),
                paired_at_secs: T0,
                last_seen_secs: T0,
            }]
        );
    }

    #[test]
    fn a_key_is_checked_against_every_device_and_anything_else_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let keys: Vec<String> = (0..3)
            .map(|n| {
                let code = auth.new_code(T0).unwrap();
                auth.pair(PEER, &code.code, &format!("Device {n}"), T0).unwrap()
            })
            .collect();
        for key in &keys {
            assert!(auth.verify(key, T0).is_some());
        }
        let hash_of_first = auth.state().devices[0].key_hash.clone();
        let mut one_off = keys[0].clone().into_bytes();
        one_off[KEY_LEN - 1] ^= 1;
        for bad in [
            "",
            "short",
            &hash_of_first,                              // the stored hash is not a key
            &hash_of_first[..KEY_LEN],
            std::str::from_utf8(&one_off).unwrap(),      // one bit away from a real key
            &"A".repeat(KEY_LEN),
            &format!("{} ", &keys[0][..KEY_LEN - 1]),
        ] {
            assert!(auth.verify(bad, T0).is_none(), "{bad}");
        }
    }

    #[test]
    fn last_seen_is_written_about_once_an_hour_and_renews_the_cookie_then() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let code = auth.new_code(T0).unwrap();
        let key = auth.pair(PEER, &code.code, "Phone", T0).unwrap();
        assert!(!auth.verify(&key, T0 + SEEN_INTERVAL_SECS - 1).unwrap().renew);
        assert_eq!(auth.devices()[0].last_seen_secs, T0);
        let later = T0 + 200 * 24 * 60 * 60; // half a year in a drawer
        assert!(auth.verify(&key, later).unwrap().renew);
        assert_eq!(auth_in(dir.path()).devices()[0].last_seen_secs, later);
        assert!(!auth.verify(&key, later + 1).unwrap().renew);
    }

    #[test]
    fn devices_are_renamed_and_removed_one_by_one_or_all_at_once() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let keys: Vec<String> = ["Phone", "Tablet", "Laptop"]
            .iter()
            .map(|name| {
                let code = auth.new_code(T0).unwrap();
                auth.pair(PEER, &code.code, name, T0).unwrap()
            })
            .collect();
        let ids: Vec<String> = auth.devices().into_iter().map(|d| d.id).collect();

        auth.rename(&ids[0], "  Hallway phone ").unwrap();
        assert_eq!(auth.rename(&ids[0], " \n "), Err("Type a name for the device.".into()));
        assert_eq!(auth.rename("gone", "x"), Err("That device is no longer paired.".into()));
        assert_eq!(auth.rename(&ids[1], &"n".repeat(200)), Ok(()));
        let names: Vec<String> = auth_in(dir.path()).devices().into_iter().map(|d| d.name).collect();
        assert_eq!(names, ["Hallway phone".to_string(), "n".repeat(NAME_MAX_CHARS), "Laptop".into()]);

        auth.remove(Some(&ids[1])).unwrap();
        assert!(auth.verify(&keys[1], T0).is_none());
        assert!(auth.verify(&keys[0], T0).is_some() && auth.verify(&keys[2], T0).is_some());
        assert_eq!(auth_in(dir.path()).devices().len(), 2);

        auth.remove(None).unwrap();
        assert!(keys.iter().all(|key| auth.verify(key, T0).is_none()));
        assert!(auth_in(dir.path()).devices().is_empty());
    }

    fn pair_one(auth: &DeviceAuth, name: &str) -> String {
        let code = auth.new_code(T0).unwrap();
        auth.pair(PEER, &code.code, name, T0).unwrap()
    }

    fn id_of(auth: &DeviceAuth, name: &str) -> String {
        auth.devices().into_iter().find(|d| d.name == name).unwrap().id
    }

    #[test]
    fn a_device_removed_by_another_process_is_refused_and_never_written_back() {
        let dir = tempfile::tempdir().unwrap();
        let desktop = auth_in(dir.path());
        let phone = pair_one(&desktop, "Phone");
        // Started with the phone in its list, and told of the tablet by the file alone.
        let web = auth_in(dir.path());
        let tablet = pair_one(&desktop, "Tablet");
        let access = web.verify(&phone, T0).unwrap();
        assert!(web.verify(&tablet, T0).is_some());

        desktop.remove(Some(&id_of(&desktop, "Phone"))).unwrap();
        let later = T0 + SEEN_INTERVAL_SECS;
        assert!(web.verify(&phone, later).is_none());
        assert!(access.revoked.is_cancelled());

        // The hourly save of the device that stayed does not bring the other one back.
        assert!(web.verify(&tablet, later).unwrap().renew);
        let saved = auth_in(dir.path());
        assert!(saved.verify(&phone, later).is_none());
        assert_eq!(saved.devices(), web.devices());
        assert_eq!(saved.devices().len(), 1);
        assert_eq!((saved.devices()[0].name.as_str(), saved.devices()[0].last_seen_secs), ("Tablet", later));

        // Nor do a new pairing and a new name in the other process.
        pair_one(&web, "Laptop");
        web.rename(&id_of(&web, "Tablet"), "Kitchen").unwrap();
        let names: Vec<String> = desktop.devices().into_iter().map(|d| d.name).collect();
        assert_eq!(names, ["Kitchen", "Laptop"]);
        desktop.remove(None).unwrap();
        assert!(web.verify(&tablet, later).is_none() && web.devices().is_empty());
    }

    #[test]
    fn two_processes_changing_the_devices_at_once_lose_and_restore_nothing() {
        const HOURS: u64 = 100;
        let dir = tempfile::tempdir().unwrap();
        let desktop = auth_in(dir.path());
        let web = auth_in(dir.path());
        let tablet = pair_one(&desktop, "Tablet");
        std::thread::scope(|threads| {
            threads.spawn(|| {
                for hour in 1..=HOURS {
                    assert!(web.verify(&tablet, T0 + hour * SEEN_INTERVAL_SECS).unwrap().renew);
                }
            });
            for _ in 0..HOURS / 2 {
                let phone = pair_one(&desktop, "Phone");
                desktop.remove(Some(&id_of(&desktop, "Phone"))).unwrap();
                assert!(web.verify(&phone, T0).is_none());
            }
        });
        let left = auth_in(dir.path()).devices();
        assert_eq!(left.len(), 1);
        assert_eq!((left[0].name.as_str(), left[0].last_seen_secs), ("Tablet", T0 + HOURS * SEEN_INTERVAL_SECS));
    }

    #[test]
    fn a_removed_device_stays_out_when_an_older_iris_writes_its_own_list_back() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("web-devices.json");
        let auth = auth_in(dir.path());
        let (phone, tablet) = (pair_one(&auth, "Phone"), pair_one(&auth, "Tablet"));
        let before = std::fs::read(&file).unwrap();
        auth.remove(Some(&id_of(&auth, "Phone"))).unwrap();
        std::fs::write(&file, before).unwrap();
        assert!(auth.verify(&phone, T0).is_none());
        // The next save takes it out of the file again.
        assert!(auth.verify(&tablet, T0 + SEEN_INTERVAL_SECS).unwrap().renew);
        assert_eq!(auth_in(dir.path()).devices().len(), 1);
    }

    #[test]
    fn a_devices_file_that_cannot_be_read_lets_nobody_in_and_is_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("web-devices.json");
        let auth = auth_in(dir.path());
        let (phone, tablet) = (pair_one(&auth, "Phone"), pair_one(&auth, "Tablet"));
        let id = id_of(&auth, "Phone");
        let aside = dir.path().join("aside.json");
        std::fs::rename(&file, &aside).unwrap();
        std::fs::create_dir(&file).unwrap(); // reading a folder as a file is an error

        assert!(auth.verify(&phone, T0).is_none() && auth.verify(&tablet, T0).is_none());
        let code = auth.new_code(T0).unwrap();
        assert_eq!(auth.pair(PEER, &code.code, "Laptop", T0), Err(PairError::NoCode));
        assert!(auth.remove(Some(&id)).unwrap_err().contains("web-devices.json"));

        // Readable again: everyone is back but the device that was removed meanwhile.
        std::fs::remove_dir(&file).unwrap();
        std::fs::rename(&aside, &file).unwrap();
        assert!(auth.verify(&phone, T0).is_none() && auth.verify(&tablet, T0).is_some());
        assert_eq!(auth.devices().len(), 1);

        // No file at all is no devices.
        std::fs::remove_file(&file).unwrap();
        assert!(auth.verify(&tablet, T0).is_none() && auth.devices().is_empty());
    }

    #[test]
    fn the_desktop_is_told_when_a_device_pairs_and_when_a_code_is_used_up() {
        let dir = tempfile::tempdir().unwrap();
        let told = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&told);
        let auth = DeviceAuth::beside_config(&dir.path().join("config.json"), move || {
            counter.fetch_add(1, Ordering::SeqCst);
        });
        let code = auth.new_code(T0).unwrap();
        auth.pair(PEER, &code.code, "Phone", T0).unwrap();
        assert_eq!(told.load(Ordering::SeqCst), 1);
        let code = auth.new_code(T0).unwrap();
        for n in 0..CODE_TRIES {
            let peer = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 100 + n as u8));
            let _ = auth.pair(peer, &wrong(&code.code), "x", T0);
        }
        assert_eq!(told.load(Ordering::SeqCst), 2);
    }

    // --- The guard, over HTTP ----------------------------------------------------------

    /// The routes of the real server, each answering with its own name.
    fn routes() -> Router {
        Router::new()
            .route("/api/health", get(|| async { "health" }))
            .route("/api/cmd/{name}", post(|| async { "cmd" }))
            .route("/api/media/{token}", get(|| async { "media" }))
            .route(crate::web_server::UPLOAD_ROUTE, post(|| async { "upload" }))
            .route(
                "/api/events",
                get(|| async {
                    Body::from_stream(futures_util::stream::unfold((), |()| async {
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                        Some((Ok::<_, std::convert::Infallible>("tick\n"), ()))
                    }))
                }),
            )
            .fallback(|| async { "page" })
    }

    fn guarded(auth: &Arc<DeviceAuth>) -> Router {
        routes().layer(axum::middleware::from_fn_with_state(Arc::clone(auth), guard))
    }

    /// The routes of a server without pairing, whose operator listed `own_names`.
    fn open(own_names: &[&str]) -> Router {
        let own_names: Arc<[String]> = own_names.iter().map(|name| name.to_string()).collect();
        routes().layer(axum::middleware::from_fn_with_state(own_names, open_guard))
    }

    async fn serve(router: Router) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).await;
        });
        base
    }

    /// Pair over HTTP as a browser does and return the cookie it was given.
    async fn pair_over_http(auth: &DeviceAuth, base: &str) -> String {
        let code = auth.new_code(now_secs()).unwrap().code;
        let answer = reqwest::Client::new()
            .post(format!("{base}{PAIR_ROUTE}"))
            .header("origin", base)
            .json(&json!({ "code": code, "name": "Phone" }))
            .send()
            .await
            .unwrap();
        assert_eq!(answer.status(), 200);
        let cookie = answer.headers()["set-cookie"].to_str().unwrap().to_string();
        assert!(cookie.starts_with("iris_device="), "{cookie}");
        for part in ["Path=/", "Max-Age=34560000", "HttpOnly", "SameSite=Strict"] {
            assert!(cookie.split("; ").any(|p| p == part), "{cookie} lacks {part}");
        }
        assert!(!cookie.contains("Secure"), "{cookie}");
        assert!(!cookie.contains("Expires"), "{cookie}");
        cookie.split(';').next().unwrap().to_string()
    }

    /// The session of a page of the device whose cookie this is, as after a sign-in, and the
    /// address of its event stream.
    fn signed_in(auth: &DeviceAuth, cookie: &str) -> (String, String) {
        auth.session_of(cookie.strip_prefix("iris_device=").unwrap())
    }

    #[tokio::test]
    async fn every_route_refuses_without_a_key_and_answers_with_one() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let base = serve(guarded(&auth)).await;
        let client = reqwest::Client::new();
        let upload = crate::web_server::UPLOAD_ROUTE;
        let routes = [
            ("POST", "/api/cmd/get_app_bootstrap", "cmd"),
            ("GET", "/api/events", "tick\n"),
            ("POST", upload, "upload"),
            ("GET", "/api/media/some-token", "media"),
            ("GET", DEVICE_ROUTE, "{}"),
            ("GET", "/api/anything-else", "page"),
            ("GET", "/", "page"),
            ("GET", "/assets/app.js", "page"),
            ("GET", "/sw.js", "page"),
        ];
        let ask = |method: &str, path: &str, cookie: Option<&str>, session: Option<&str>| {
            let mut request = client.request(method.parse().unwrap(), format!("{base}{path}"));
            if method == "POST" {
                let kind = if path == upload { "application/octet-stream" } else { "application/json" };
                request = request.header("content-type", kind).header("origin", &base).body("{}");
            }
            if let Some(cookie) = cookie {
                request = request.header("cookie", cookie);
            }
            if let Some(session) = session {
                request = request.header(SESSION_HEADER, session);
            }
            request.send()
        };

        for (method, path, _) in routes {
            for cookie in [None, Some("iris_device=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), Some("other=1")] {
                let refused = ask(method, path, cookie, None).await.unwrap();
                assert_eq!(refused.status(), 401, "{method} {path} {cookie:?}");
                assert_eq!(refused.headers()["cache-control"], "no-store");
                let body = refused.text().await.unwrap();
                if method == "GET" && !path.starts_with("/api/") {
                    assert!(body.contains("Pair this device with Iris"), "{path}");
                } else {
                    assert!(body.contains("not paired"), "{path}: {body}");
                }
            }
        }

        let cookie = pair_over_http(&auth, &base).await;
        // The cookie alone opens the interface's files and media, and nothing that acts or tells.
        let alone = format!("theme=dark; {cookie}; x=y");
        for (method, path, _) in routes {
            let answered = ask(method, path, Some(&alone), None).await.unwrap();
            let harmless = method == "GET" && (!path.starts_with("/api/") || path.starts_with("/api/media/"));
            assert_eq!(answered.status(), if harmless { 200 } else { 401 }, "{method} {path}");
            if !harmless {
                let answer: serde_json::Value = answered.json().await.unwrap();
                assert_eq!((&answer["pairing"], &answer["session"]), (&json!("required"), &json!("required")));
            }
        }

        let (session, events) = signed_in(&auth, &cookie);
        for (method, path, answer) in routes {
            // Among other cookies too, as a browser sends them.
            let (path, session) = if path == EVENTS_ROUTE { (&events[..], None) } else { (path, Some(&session[..])) };
            let mut accepted = ask(method, path, Some(&alone), session).await.unwrap();
            assert_eq!(accepted.status(), 200, "{method} {path}");
            let first = accepted.chunk().await.unwrap().unwrap();
            assert_eq!(&first[..], answer.as_bytes(), "{method} {path}");
        }
    }

    #[tokio::test]
    async fn health_and_pairing_stay_open_to_a_browser_that_is_not_paired() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let base = serve(guarded(&auth)).await;
        let client = reqwest::Client::new();

        let health = client.get(format!("{base}/api/health")).send().await.unwrap();
        assert_eq!(health.status(), 200);
        assert_eq!(health.headers()[SIGN_IN_HEADER], "required");
        assert_eq!(health.text().await.unwrap(), "health");
        let asked_for = client.get(format!("{base}{PAIR_PAGE_ROUTE}")).send().await.unwrap();
        assert_eq!(asked_for.status(), 200);
        assert!(asked_for.text().await.unwrap().contains("Pair this device with Iris"));

        let page = client.get(format!("{base}/")).send().await.unwrap();
        assert!(page.headers()["content-type"].to_str().unwrap().starts_with("text/html"));
        let policy = page.headers()["content-security-policy"].to_str().unwrap();
        assert!(policy.contains("default-src 'none'") && policy.contains("frame-ancestors 'none'"));
        assert_eq!(page.headers()["x-frame-options"], "DENY");
        // The page is complete in itself: it asks this server for nothing but the exchange.
        let html = page.text().await.unwrap();
        assert!(!html.contains("src=") && !html.contains("href="));
        assert!(html.contains("fetch('/api/pair'"));
        assert!(html.contains("iris.openLatestAfterPair"));
        assert!(html.contains("safeReturnDestination"));
        assert!(html.contains("rawPath.startsWith('//')"));
        assert!(html.contains("parsed.origin !== loc.origin"));
        // It speaks to a new device and to one that was removed alike.
        assert!(html.contains("This device is not paired with the Iris on your computer."));
        assert!(html.contains("Was this device paired before?"));

        // The exchange answers a wrong code in plain words, and the right one with a key.
        auth.new_code(now_secs()).unwrap();
        let pair = |code: String| {
            client
                .post(format!("{base}{PAIR_ROUTE}"))
                .header("origin", &base)
                .json(&json!({ "code": code, "name": "Phone" }))
                .send()
        };
        let code = auth.current_code(now_secs()).unwrap().code;
        let refused = pair(wrong(&code)).await.unwrap();
        assert_eq!(refused.status(), 403);
        assert!(refused.headers().get("set-cookie").is_none());
        assert!(refused.text().await.unwrap().contains("That code is not right"));
        assert_eq!(pair(code).await.unwrap().status(), 200);
        let stale = pair("123456".into()).await.unwrap();
        assert_eq!(stale.status(), 403);
        assert!(stale.text().await.unwrap().contains("no longer good"));
        for body in ["", "{}", "[1]", r#"{"code":123456}"#] {
            let malformed = client
                .post(format!("{base}{PAIR_ROUTE}"))
                .header("origin", &base)
                .header("content-type", "application/json")
                .body(body)
                .send()
                .await
                .unwrap();
            assert_eq!(malformed.status(), 400, "{body}");
        }
    }

    #[tokio::test]
    async fn an_exchange_whose_body_never_arrives_is_given_up() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let code = auth.new_code(now_secs()).unwrap();
        let base = serve(guarded(&auth)).await;
        let mut raw = tokio::net::TcpStream::connect(base.strip_prefix("http://").unwrap()).await.unwrap();
        raw.write_all(
            format!(
                "POST {PAIR_ROUTE} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{{"
            )
            .as_bytes(),
        )
        .await
        .unwrap();

        // Answered, and the connection closed, though the browser keeps its side open.
        let mut answer = String::new();
        tokio::time::timeout(PAIR_BODY_TIMEOUT * 2, raw.read_to_string(&mut answer))
            .await
            .expect("the connection is not held open")
            .unwrap();
        assert!(answer.starts_with("HTTP/1.1 400"), "{answer}");
        assert_eq!(auth.current_code(now_secs()), Some(code));
    }

    #[tokio::test]
    async fn too_many_wrong_codes_over_http_are_told_how_long_to_wait() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let base = serve(guarded(&auth)).await;
        let client = reqwest::Client::new();
        let code = auth.new_code(now_secs()).unwrap().code;
        let mut last = None;
        for _ in 0..=ADDRESS_FREE_TRIES + 1 {
            last = Some(
                client
                    .post(format!("{base}{PAIR_ROUTE}"))
                    .header("origin", &base)
                    .json(&json!({ "code": wrong(&code) }))
                    .send()
                    .await
                    .unwrap(),
            );
        }
        let locked = last.unwrap();
        assert_eq!(locked.status(), 429);
        let wait: u64 = locked.headers()["retry-after"].to_str().unwrap().parse().unwrap();
        assert!((1..=LOCKOUT_BASE_SECS).contains(&wait));
        let message = locked.text().await.unwrap();
        assert!(message.contains("Too many wrong codes. Wait") && message.contains("seconds"), "{message}");
        // The right code is not even looked at while the address is locked out.
        let right = client
            .post(format!("{base}{PAIR_ROUTE}"))
            .header("origin", &base)
            .json(&json!({ "code": code }))
            .send()
            .await
            .unwrap();
        assert_eq!(right.status(), 429);
        assert!(auth.devices().is_empty());
    }

    #[test]
    fn peer_of_ignores_x_forwarded_for_unless_proxy_trust_is_explicitly_enabled() {
        let req_with_xff = |peer: SocketAddr, values: &[&str]| {
            let mut req = Request::builder().uri(PAIR_ROUTE).body(Body::empty()).unwrap();
            req.extensions_mut().insert(ConnectInfo(peer));
            for value in values {
                req.headers_mut()
                    .append("x-forwarded-for", HeaderValue::from_str(value).unwrap());
            }
            req
        };

        let ipv4_loopback: SocketAddr = "127.0.0.1:41234".parse().unwrap();
        let ipv6_loopback: SocketAddr = "[::1]:41234".parse().unwrap();
        let lan_peer: SocketAddr = "192.0.2.50:41234".parse().unwrap();
        let spoofed: IpAddr = "100.64.0.7".parse().unwrap();

        // With trust_proxy = false (default), X-Forwarded-For is ignored on IPv4 and IPv6 loopback.
        assert_eq!(
            peer_of(&req_with_xff(ipv4_loopback, &["100.64.0.7"]), false),
            ipv4_loopback.ip()
        );
        assert_eq!(
            peer_of(&req_with_xff(ipv6_loopback, &["100.64.0.7"]), false),
            ipv6_loopback.ip()
        );

        // With trust_proxy = true, loopback honors the rightmost valid entry of the last header,
        // while non-loopback peers never trust X-Forwarded-For.
        assert_eq!(
            peer_of(&req_with_xff(ipv4_loopback, &["203.0.113.9, 100.64.0.7"]), true),
            spoofed
        );
        assert_eq!(
            peer_of(&req_with_xff(ipv6_loopback, &["203.0.113.9", "100.64.0.7"]), true),
            spoofed
        );
        assert_eq!(
            peer_of(&req_with_xff(lan_peer, &["100.64.0.7"]), true),
            lan_peer.ip()
        );
    }

    #[tokio::test]
    async fn spoofed_x_forwarded_for_from_loopback_cannot_bypass_lockout_without_proxy_trust() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        assert!(!auth.trust_proxy(), "proxy trust must default to false");
        let base = serve(guarded(&auth)).await;
        let client = reqwest::Client::new();
        let code = auth.new_code(now_secs()).unwrap().code;
        let try_from = |device: String, code: String| {
            client
                .post(format!("{base}{PAIR_ROUTE}"))
                .header("origin", &base)
                .header("x-forwarded-for", device)
                .json(&json!({ "code": code }))
                .send()
        };

        // Rotating spoofed X-Forwarded-For headers from 127.0.0.1 still lock out 127.0.0.1.
        for n in 0..=ADDRESS_FREE_TRIES {
            let status = try_from(format!("100.64.0.{}", 10 + n), wrong(&code))
                .await
                .unwrap()
                .status();
            assert_eq!(status, 403);
        }
        let fresh = auth.new_code(now_secs()).unwrap().code;
        assert_eq!(
            try_from("100.64.0.99".into(), fresh).await.unwrap().status(),
            429,
            "a fresh spoofed X-Forwarded-For must not bypass loopback lockout when trust_proxy is false"
        );
        assert!(auth.devices().is_empty());
    }

    #[tokio::test]
    async fn behind_a_forwarder_on_this_computer_wrong_codes_count_against_the_real_device() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        auth.set_trust_proxy(true);
        let base = serve(guarded(&auth)).await;
        let client = reqwest::Client::new();
        let code = auth.new_code(now_secs()).unwrap().code;
        let try_from = |device: &'static str, code: String| {
            client
                .post(format!("{base}{PAIR_ROUTE}"))
                .header("origin", &base)
                .header("x-forwarded-for", device)
                .json(&json!({ "code": code }))
                .send()
        };
        // One device types wrong codes until it is locked out...
        for _ in 0..=ADDRESS_FREE_TRIES {
            try_from("203.0.113.9, 100.64.0.7", wrong(&code)).await.unwrap();
        }
        assert_eq!(try_from("100.64.0.7", wrong(&code)).await.unwrap().status(), 429);
        // ...and another device, arriving through the same trusted forwarder, still pairs.
        let fresh = auth.new_code(now_secs()).unwrap().code;
        assert_eq!(try_from("100.64.0.8", fresh).await.unwrap().status(), 200);
        assert_eq!(auth.devices().len(), 1);

        // Turning proxy trust back off dynamically immediately stops honoring X-Forwarded-For.
        auth.set_trust_proxy(false);
        let next_code = auth.new_code(now_secs()).unwrap().code;
        for _ in 0..=ADDRESS_FREE_TRIES {
            try_from("100.64.0.20", wrong(&next_code)).await.unwrap();
        }
        assert_eq!(try_from("100.64.0.21", wrong(&next_code)).await.unwrap().status(), 429);
    }

    #[tokio::test]
    async fn requests_from_another_site_or_in_a_form_another_site_can_send_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let base = serve(guarded(&auth)).await;
        let cookie = pair_over_http(&auth, &base).await;
        let (session, _) = signed_in(&auth, &cookie);
        let client = reqwest::Client::new();
        let host = base.strip_prefix("http://").unwrap().to_string();
        let post = |path: &str, headers: Vec<(&'static str, String)>| {
            let mut request = client
                .post(format!("{base}{path}"))
                .header("cookie", &cookie)
                .header(SESSION_HEADER, &session)
                .body("{}");
            for (name, value) in headers {
                request = request.header(name, value);
            }
            request.send()
        };
        let json = || ("content-type", "application/json".to_string());

        // The page's own address, whichever name the server was reached by.
        for origin in [base.clone(), format!("https://{host}"), base.to_uppercase().replace("HTTP", "http")] {
            assert_eq!(post("/api/cmd/x", vec![json(), ("origin", origin)]).await.unwrap().status(), 200);
        }
        let proxied = vec![json(), ("origin", "https://iris.example".to_string()), ("x-forwarded-host", "iris.example".to_string())];
        assert_eq!(post("/api/cmd/x", proxied).await.unwrap().status(), 200);
        // A program that is not a browser sends no Origin.
        assert_eq!(post("/api/cmd/x", vec![json()]).await.unwrap().status(), 200);

        for origin in ["https://other.example", "http://127.0.0.1:1", "null", "", &host] {
            for path in ["/api/cmd/x", PAIR_ROUTE, crate::web_server::UPLOAD_ROUTE] {
                let refused = post(path, vec![json(), ("origin", origin.to_string())]).await.unwrap();
                assert_eq!(refused.status(), 403, "{origin} {path}");
            }
        }
        let cross = vec![json(), ("sec-fetch-site", "cross-site".to_string())];
        assert_eq!(post("/api/cmd/x", cross).await.unwrap().status(), 403);
        let preflight = client
            .request(reqwest::Method::OPTIONS, format!("{base}/api/cmd/x"))
            .header("origin", "https://other.example")
            .header("access-control-request-method", "POST")
            .send()
            .await
            .unwrap();
        assert_eq!(preflight.status(), 403);
        assert!(preflight.headers().get("access-control-allow-origin").is_none());

        // The body types a form of another site can send without asking, and none at all.
        for kind in ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"] {
            for path in ["/api/cmd/x", PAIR_ROUTE] {
                let refused = post(path, vec![("content-type", kind.to_string()), ("origin", base.clone())]).await.unwrap();
                assert_eq!(refused.status(), 415, "{kind} {path}");
            }
        }
        let bare = client
            .post(format!("{base}/api/cmd/x"))
            .header("cookie", &cookie)
            .header("origin", &base)
            .send()
            .await
            .unwrap();
        assert_eq!(bare.status(), 415);
        let charset = vec![("content-type", "application/json; charset=utf-8".to_string()), ("origin", base.clone())];
        assert_eq!(post("/api/cmd/x", charset).await.unwrap().status(), 200);
    }

    #[tokio::test]
    async fn removing_a_device_cuts_its_open_event_stream_and_refuses_its_key() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let base = serve(guarded(&auth)).await;
        let phone = pair_over_http(&auth, &base).await;
        let tablet = pair_over_http(&auth, &base).await;
        let client = reqwest::Client::new();
        let (phone_events, tablet_session) = (signed_in(&auth, &phone).1, signed_in(&auth, &tablet).0);
        let mut streams = Vec::new();
        for cookie in [&phone, &tablet] {
            let mut stream = client
                .get(format!("{base}{}", signed_in(&auth, cookie).1))
                .header("cookie", cookie)
                .send()
                .await
                .unwrap()
                .bytes_stream();
            assert_eq!(&stream.next().await.unwrap().unwrap()[..], b"tick\n");
            streams.push(stream);
        }
        let mut tablet_stream = streams.pop().unwrap();
        let mut phone_stream = streams.pop().unwrap();

        let phone_id = auth.devices()[0].id.clone();
        auth.remove(Some(&phone_id)).unwrap();

        let ended = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while let Some(Ok(_)) = phone_stream.next().await {}
        })
        .await;
        assert!(ended.is_ok(), "the removed device's stream stayed open");
        let again = client.get(format!("{base}{phone_events}")).header("cookie", &phone).send().await.unwrap();
        assert_eq!(again.status(), 401);
        // The other device is untouched.
        assert_eq!(&tablet_stream.next().await.unwrap().unwrap()[..], b"tick\n");
        let still = client.get(format!("{base}{DEVICE_ROUTE}")).header("cookie", &tablet).header(SESSION_HEADER, tablet_session).send().await.unwrap();
        assert_eq!(still.status(), 200);
    }

    /// Commands whose key was good when they arrived, and that have not run when the device is
    /// removed: one held open without the end of its body, one complete and waiting its turn.
    #[tokio::test]
    async fn removing_a_device_drops_its_commands_that_have_not_run_yet() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let turn = Arc::new(tokio::sync::Mutex::new(()));
        let (arrived, ran) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let command = {
            let (turn, arrived, ran) = (Arc::clone(&turn), Arc::clone(&arrived), Arc::clone(&ran));
            // Takes its body as the real handler does, then waits for its turn.
            move |_: Option<Json<serde_json::Value>>| async move {
                arrived.fetch_add(1, Ordering::SeqCst);
                let _turn = turn.lock().await;
                ran.fetch_add(1, Ordering::SeqCst);
                "cmd"
            }
        };
        let router = Router::new()
            .route("/api/cmd/{name}", post(command))
            .layer(axum::middleware::from_fn_with_state(Arc::clone(&auth), guard));
        let base = serve(router).await;
        let address = base.strip_prefix("http://").unwrap();
        let phone = pair_over_http(&auth, &base).await;
        let tablet = pair_over_http(&auth, &base).await;
        let within = std::time::Duration::from_secs(10);

        let earlier = turn.lock().await;
        let (mut held, mut waiting) = (Vec::new(), Vec::new());
        for cookie in [&phone, &tablet] {
            let (session, _) = signed_in(&auth, cookie);
            let mut connection = tokio::net::TcpStream::connect(address).await.unwrap();
            let head = format!(
                "POST /api/cmd/x HTTP/1.1\r\nhost: {address}\r\ncookie: {cookie}\r\nx-iris-session: {session}\r\n\
                 content-type: application/json\r\ncontent-length: 3\r\n\
                 expect: 100-continue\r\nconnection: close\r\n\r\n"
            );
            connection.write_all(head.as_bytes()).await.unwrap();
            // The server asks for the body once the command, past the guard, waits for it.
            let mut go_on = [0u8; 25];
            tokio::time::timeout(within, connection.read_exact(&mut go_on)).await.unwrap().unwrap();
            assert_eq!(&go_on, b"HTTP/1.1 100 Continue\r\n\r\n");
            connection.write_all(b"{}").await.unwrap();
            held.push(connection);

            let request = reqwest::Client::new()
                .post(format!("{base}/api/cmd/x"))
                .header("cookie", cookie)
                .header(SESSION_HEADER, session)
                .json(&json!({}));
            waiting.push(tokio::spawn(request.send()));
        }
        tokio::time::timeout(within, async {
            while arrived.load(Ordering::SeqCst) < 2 {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("both complete commands wait for their turn");

        let phone_id = auth.devices()[0].id.clone();
        auth.remove(Some(&phone_id)).unwrap();

        // The waiting command is answered at once, while its turn has still not come.
        let (tablet_waiting, phone_waiting) = (waiting.pop().unwrap(), waiting.pop().unwrap());
        let refused = tokio::time::timeout(within, phone_waiting).await.unwrap().unwrap().unwrap();
        assert_eq!(refused.status(), 401);
        assert!(refused.text().await.unwrap().contains(r#""pairing":"required""#));

        // Sending the rest of the held body gets nothing done either.
        drop(earlier);
        let mut answers = Vec::new();
        for mut connection in held {
            // The connection of the removed device may be closed by now.
            let _ = connection.write_all(b" ").await;
            let mut answer = Vec::new();
            let _ = tokio::time::timeout(within, connection.read_to_end(&mut answer)).await.unwrap();
            answers.push(answer.starts_with(b"HTTP/1.1 200"));
        }
        assert_eq!(answers, [false, true]);
        // The other device is untouched: its two commands ran, and nothing else did.
        let answered = tokio::time::timeout(within, tablet_waiting).await.unwrap().unwrap().unwrap();
        assert_eq!(answered.status(), 200);
        assert_eq!(ran.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_removal_in_another_process_cuts_an_open_event_stream() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let base = serve(guarded(&auth)).await;
        let cookie = pair_over_http(&auth, &base).await;
        let client = reqwest::Client::new();
        let (session, events) = signed_in(&auth, &cookie);
        let events = client.get(format!("{base}{events}")).header("cookie", &cookie).send().await.unwrap();
        let mut stream = events.bytes_stream();
        assert_eq!(&stream.next().await.unwrap().unwrap()[..], b"tick\n");

        // Nothing asks this server anything after the removal.
        auth_in(dir.path()).remove(None).unwrap();
        let ended = tokio::time::timeout(REMOVED_CHECK_INTERVAL * 3, async {
            while let Some(Ok(_)) = stream.next().await {}
        })
        .await;
        assert!(ended.is_ok(), "the removed device's stream stayed open");
        let again = client
            .get(format!("{base}{DEVICE_ROUTE}"))
            .header("cookie", &cookie)
            .header(SESSION_HEADER, session)
            .send()
            .await
            .unwrap();
        assert_eq!(again.status(), 401);
    }

    /// A server with one command that says how often it ran, over the devices of `auth`.
    async fn serve_counting(auth: &Arc<DeviceAuth>) -> (String, Arc<AtomicUsize>) {
        let ran = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&ran);
        let command = move |_: Option<Json<serde_json::Value>>| async move {
            count.fetch_add(1, Ordering::SeqCst);
            "cmd"
        };
        let router = Router::new()
            .route("/api/cmd/{name}", post(command))
            .layer(axum::middleware::from_fn_with_state(Arc::clone(auth), guard));
        (serve(router).await, ran)
    }

    /// The other process is noticed when the body is complete, not only on the next look at
    /// the devices file.
    #[tokio::test]
    async fn a_command_completed_after_a_removal_in_another_process_does_not_run() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let (base, ran) = serve_counting(&auth).await;
        let address = base.strip_prefix("http://").unwrap();
        let cookie = pair_over_http(&auth, &base).await;
        let (session, _) = signed_in(&auth, &cookie);
        for removed in [false, true] {
            let mut connection = tokio::net::TcpStream::connect(address).await.unwrap();
            let head = format!(
                "POST /api/cmd/x HTTP/1.1\r\nhost: {address}\r\ncookie: {cookie}\r\nx-iris-session: {session}\r\n\
                 content-type: application/json\r\ncontent-length: 2\r\n\
                 expect: 100-continue\r\nconnection: close\r\n\r\n"
            );
            connection.write_all(head.as_bytes()).await.unwrap();
            // The server asks for the body once the command, past the guard, waits for it.
            let mut go_on = [0u8; 25];
            connection.read_exact(&mut go_on).await.unwrap();
            if removed {
                auth_in(dir.path()).remove(None).unwrap();
            }
            connection.write_all(b"{}").await.unwrap();
            let mut answer = String::new();
            connection.read_to_string(&mut answer).await.unwrap();
            assert_eq!(answer.starts_with("HTTP/1.1 200"), !removed, "{answer}");
            assert_eq!(ran.load(Ordering::SeqCst), 1);
        }
    }

    /// A code that runs out while the exchange is on its way is no longer good.
    #[tokio::test]
    async fn a_code_is_checked_when_the_exchange_is_complete() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let base = serve(guarded(&auth)).await;
        let address = base.strip_prefix("http://").unwrap();
        // Two seconds left.
        let code = auth.new_code(now_secs() + 2 - CODE_LIFETIME_SECS).unwrap().code;
        let body = format!("{{\"code\":\"{code}\"}}");
        let mut connection = tokio::net::TcpStream::connect(address).await.unwrap();
        let head = format!(
            "POST {PAIR_ROUTE} HTTP/1.1\r\nhost: {address}\r\ncontent-type: application/json\r\n\
             content-length: {}\r\nconnection: close\r\n\r\n",
            body.len()
        );
        connection.write_all(head.as_bytes()).await.unwrap();
        tokio::time::sleep(Duration::from_millis(3100)).await;
        connection.write_all(body.as_bytes()).await.unwrap();
        let mut answer = String::new();
        connection.read_to_string(&mut answer).await.unwrap();
        assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
        assert!(auth.devices().is_empty());
    }

    /// A private-address provider answers https itself and passes each request on to this
    /// server with the name it was reached by in `Host` and `X-Forwarded-Host`, and
    /// `X-Forwarded-Proto: https`. Pairing and everything after it has to work that way.
    #[tokio::test]
    async fn pairing_and_commands_work_through_a_private_https_address() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        auth.set_trust_proxy(true);
        let base = serve(guarded(&auth)).await;
        let client = reqwest::Client::new();
        let name = "my-computer.example-net.ts.net";
        let through = |request: reqwest::RequestBuilder| {
            request
                .header("host", name)
                .header("x-forwarded-host", name)
                .header("x-forwarded-proto", "https")
                .header("x-forwarded-for", "100.64.0.7")
        };

        let page = through(client.get(format!("{base}/"))).send().await.unwrap();
        assert_eq!(page.status(), 401);
        assert!(page.text().await.unwrap().contains("Pair this device with Iris"));

        let code = auth.new_code(now_secs()).unwrap().code;
        let paired = through(client.post(format!("{base}{PAIR_ROUTE}")))
            .header("origin", format!("https://{name}"))
            .json(&json!({ "code": code, "name": "iPhone" }))
            .send()
            .await
            .unwrap();
        assert_eq!(paired.status(), 200);
        let cookie = paired.headers()["set-cookie"].to_str().unwrap().to_string();
        assert!(cookie.ends_with("; Secure"), "{cookie}");
        let key = cookie.split(';').next().unwrap().to_string();
        let (session, _) = signed_in(&auth, &key);

        let command = through(client.post(format!("{base}/api/cmd/x")))
            .header("origin", format!("https://{name}"))
            .header("cookie", &key)
            .header(SESSION_HEADER, &session)
            .header("content-type", "application/json")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(command.status(), 200);
        // A page of another site is still refused, whatever it is forwarded as.
        let other = through(client.post(format!("{base}/api/cmd/x")))
            .header("origin", "https://other.example")
            .header("cookie", &key)
            .header(SESSION_HEADER, &session)
            .header("content-type", "application/json")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(other.status(), 403);
        // A renewed cookie stays Secure although the request itself names no page.
        auth.state().devices[0].last_seen_secs -= SEEN_INTERVAL_SECS;
        let renewed = through(client.get(format!("{base}/"))).header("cookie", &key).send().await.unwrap();
        assert!(renewed.headers()["set-cookie"].to_str().unwrap().ends_with("; Secure"));
    }

    #[tokio::test]
    async fn the_cookie_is_secure_on_an_https_page_and_renewed_while_in_use() {
        let dir = tempfile::tempdir().unwrap();
        let auth = auth_in(dir.path());
        let base = serve(guarded(&auth)).await;
        let host = base.strip_prefix("http://").unwrap();
        let client = reqwest::Client::new();
        let code = auth.new_code(now_secs()).unwrap().code;
        let paired = client
            .post(format!("{base}{PAIR_ROUTE}"))
            .header("origin", format!("https://{host}"))
            .json(&json!({ "code": code }))
            .send()
            .await
            .unwrap();
        let cookie = paired.headers()["set-cookie"].to_str().unwrap().to_string();
        assert!(cookie.ends_with("; HttpOnly; SameSite=Strict; Secure"), "{cookie}");
        assert_eq!(auth.devices()[0].name, "Browser");

        let key = cookie.split(';').next().unwrap().to_string();
        let fresh = client.get(format!("{base}/")).header("cookie", &key).send().await.unwrap();
        assert!(fresh.headers().get("set-cookie").is_none());
        // An hour or more since it was last seen: the same key again, with a new lifetime.
        auth.state().devices[0].last_seen_secs -= SEEN_INTERVAL_SECS;
        let renewed = client.get(format!("{base}/")).header("cookie", &key).send().await.unwrap();
        let again = renewed.headers()["set-cookie"].to_str().unwrap();
        assert!(again.starts_with(&key) && again.contains("Max-Age=34560000"), "{again}");
    }

    // --- Without pairing ---------------------------------------------------------------

    /// Send a request to a server without pairing and return the status of the answer. The
    /// names are only written in headers: every connection goes to the test's own server.
    async fn status(base: &str, method: &str, path: &str, headers: &[(&str, &str)]) -> u16 {
        let mut request = reqwest::Client::new().request(method.parse().unwrap(), format!("{base}{path}"));
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        request.send().await.unwrap().status().as_u16()
    }

    const JSON: (&str, &str) = ("content-type", "application/json");

    #[test]
    fn the_host_of_an_address_is_read_without_port_brackets_or_case() {
        for (address, host) in [
            ("Iris.Example:8765", "iris.example"),
            (" iris.example. ", "iris.example"),
            ("127.0.0.1:8765", "127.0.0.1"),
            ("[::1]:8765", "::1"),
        ] {
            assert_eq!(host_of(address).as_deref(), Some(host), "{address}");
        }
        for address in ["", ":8765", "https://iris.example", "iris.example/x", "a b"] {
            assert_eq!(host_of(address), None, "{address}");
        }
    }

    /// DNS rebinding: a page opened as `http://site.example:8765` whose name then leads here.
    #[tokio::test]
    async fn without_pairing_a_website_that_points_its_name_here_is_refused() {
        let base = serve(open(&["iris.example"])).await;
        let page = [("host", "site.example:8765"), ("origin", "http://site.example:8765")];
        // Everything its script may add, meant to look like a forwarder or a known address.
        let disguises: [&[(&str, &str)]; 5] = [
            &[],
            &[("x-forwarded-host", "127.0.0.1:8765")],
            &[("x-forwarded-host", "iris.example"), ("x-forwarded-proto", "https")],
            &[("x-forwarded-host", "site.example:8765"), ("x-forwarded-for", "127.0.0.1")],
            &[("forwarded", "host=iris.example;proto=https")],
        ];
        for disguise in disguises {
            let post = [&page[..], &[JSON], disguise].concat();
            assert_eq!(status(&base, "POST", "/api/cmd/x", &post).await, 403, "{disguise:?}");
            let upload = [&page[..], &[("content-type", "application/octet-stream")], disguise].concat();
            assert_eq!(status(&base, "POST", crate::web_server::UPLOAD_ROUTE, &upload).await, 403, "{disguise:?}");
            // A browser puts no `Origin` on a page's `GET` to its own address.
            let read = [&page[..1], disguise].concat();
            assert_eq!(status(&base, "GET", "/api/events", &read).await, 403, "{disguise:?}");
        }
        // Names that only look like a known one, and a page that hides or fakes its origin.
        for host in ["127.0.0.1.site.example", "localhost.site.example", "iris.example.site.example", "xiris.example"] {
            assert_eq!(status(&base, "GET", "/api/events", &[("host", host)]).await, 403, "{host}");
        }
        for origin in ["null", "https://site.example:8765"] {
            let post = [page[0], ("origin", origin), JSON];
            assert_eq!(status(&base, "POST", "/api/cmd/x", &post).await, 403, "{origin}");
        }
        // Through a forwarder that puts its own `Host` and names the real one beside it.
        let forwarded = [("host", "127.0.0.1:8765"), ("x-forwarded-host", "site.example"), ("origin", "http://site.example"), JSON];
        assert_eq!(status(&base, "POST", "/api/cmd/x", &forwarded).await, 403);
        assert_eq!(status(&base, "GET", "/api/events", &forwarded[..2]).await, 403);

        // What is the same for everyone answers at any name, so the page can say what is wrong.
        for path in ["/", "/assets/app.js", "/api/health", "/api/media/some-token"] {
            assert_eq!(status(&base, "GET", path, &page[..1]).await, 200, "{path}");
        }
    }

    #[tokio::test]
    async fn without_pairing_a_request_from_another_site_is_refused() {
        let base = serve(open(&["iris.example"])).await;
        let host = base.strip_prefix("http://").unwrap();
        // A page of another site, asking this computer (the browser says so) or a home-network
        // address (it only names the page). With no body type a command used to run.
        for from in [
            &[("origin", "https://site.example"), ("sec-fetch-site", "cross-site")][..],
            &[("origin", "http://127.0.0.1:1"), ("sec-fetch-site", "same-site")][..],
            &[("origin", base.as_str()), ("sec-fetch-site", "cross-site")][..],
            &[("sec-fetch-site", "cross-site")][..],
            &[("origin", "https://site.example")][..],
            &[("origin", "http://127.0.0.1:1")][..],
            &[("origin", "null")][..],
            &[("origin", "")][..],
        ] {
            for kind in [&[][..], &[JSON][..], &[("content-type", "text/plain")][..]] {
                let headers = [from, kind].concat();
                assert_eq!(status(&base, "POST", "/api/cmd/x", &headers).await, 403, "{headers:?}");
            }
            assert_eq!(status(&base, "OPTIONS", "/api/cmd/x", from).await, 403, "{from:?}");
        }
        // Anything that comes from a page needs a body type a form cannot send.
        for kind in [&[][..], &[("content-type", "text/plain")][..], &[("content-type", "application/x-www-form-urlencoded")][..]] {
            for from in [("origin", base.as_str()), ("sec-fetch-site", "same-origin")] {
                let headers = [&[from][..], kind].concat();
                assert_eq!(status(&base, "POST", "/api/cmd/x", &headers).await, 415, "{headers:?}");
            }
        }
        assert_eq!(status(&base, "POST", "/api/cmd/x", &[("host", host), ("content-type", "text/plain")]).await, 415);
    }

    #[tokio::test]
    async fn without_pairing_iris_opened_directly_works() {
        let base = serve(open(&[])).await;
        for address in ["127.0.0.1:8765", "localhost:8765", "192.0.2.10:8765", "[2001:db8::1]:8765"] {
            let origin = format!("http://{address}");
            let page = [("host", address), ("origin", origin.as_str()), JSON];
            assert_eq!(status(&base, "POST", "/api/cmd/x", &page).await, 200, "{address}");
            assert_eq!(status(&base, "GET", "/api/events", &page[..1]).await, 200, "{address}");
        }
        let upload = [("origin", base.as_str()), ("content-type", "application/octet-stream")];
        assert_eq!(status(&base, "POST", crate::web_server::UPLOAD_ROUTE, &upload).await, 200);
    }

    /// A server behind a forwarder that answers https works by any name with nothing set,
    /// whatever the forwarder does with `Host`.
    #[tokio::test]
    async fn without_pairing_a_forwarder_with_https_needs_no_setting() {
        let base = serve(open(&[])).await;
        let origin = ("origin", "https://iris.example");
        let site = ("sec-fetch-site", "same-origin");
        for names in [
            &[("host", "iris.example")][..],
            &[("host", "iris.example"), ("x-forwarded-host", "iris.example"), ("x-forwarded-proto", "https")][..],
            &[("host", "127.0.0.1:8765"), ("x-forwarded-host", "iris.example")][..],
            &[("host", "127.0.0.1:8765")][..],
            &[("host", "iris-upstream:8765")][..],
        ] {
            let command = [names, &[origin, site, JSON]].concat();
            assert_eq!(status(&base, "POST", "/api/cmd/x", &command).await, 200, "{names:?}");
            let events = [names, &[site]].concat();
            assert_eq!(status(&base, "GET", "/api/events", &events).await, 200, "{names:?}");
            // Opened from a bookmark, and from a link on another site.
            for from in ["none", "cross-site"] {
                let opened = [names, &[("sec-fetch-site", from)]].concat();
                assert_eq!(status(&base, "GET", "/", &opened).await, 200, "{names:?} {from}");
            }
            // Another site is still another site.
            let other = [names, &[("origin", "https://site.example"), ("sec-fetch-site", "cross-site"), JSON]].concat();
            assert_eq!(status(&base, "POST", "/api/cmd/x", &other).await, 403, "{names:?}");
        }
    }

    /// Over plain http a name works once the operator listed it, also behind a forwarder that
    /// replaces `Host` without saying what it was.
    #[tokio::test]
    async fn without_pairing_a_listed_name_works_over_plain_http() {
        for (own_names, expected) in [(&["iris.example"][..], 200), (&[][..], 403)] {
            let base = serve(open(own_names)).await;
            for origin in ["http://iris.example:8765", "https://iris.example"] {
                for host in ["Iris.Example:8765", "127.0.0.1:8765"] {
                    let command = [("host", host), ("origin", origin), JSON];
                    assert_eq!(status(&base, "POST", "/api/cmd/x", &command).await, expected, "{host} {origin}");
                }
            }
            assert_eq!(status(&base, "GET", "/api/events", &[("host", "iris.example:8765")]).await, expected);
        }
    }

    /// A program is not a page: it sends neither `Origin` nor `Sec-Fetch-Site`.
    #[tokio::test]
    async fn without_pairing_a_program_may_post_by_any_name_and_without_a_body() {
        let base = serve(open(&[])).await;
        for host in ["127.0.0.1:8765", "iris.example"] {
            for kind in [&[][..], &[JSON][..], &[("content-type", "application/vnd.demo+json; charset=utf-8")][..]] {
                let headers = [&[("host", host)][..], kind].concat();
                assert_eq!(status(&base, "POST", "/api/cmd/x", &headers).await, 200, "{headers:?}");
            }
        }
        assert_eq!(status(&base, "GET", "/api/events", &[]).await, 200);
    }
}
