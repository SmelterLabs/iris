//! How a paired browser signs in, so that what it sends is of no use to anyone else.
//!
//! A cookie goes to every port of a host, so the device cookie also reaches any other program
//! the browser opens on this computer, and whoever takes over Iris's address while Iris is
//! away. It therefore only says *which* device this is. What signs the device in is:
//!
//! - **A key pair of the browser.** The browser keeps the private half in the storage of the
//!   page's own address, port included, and signs a question that is good for one use and one
//!   minute. Iris keeps the public half. What is sent once cannot be sent again.
//! - **A return cookie** on a path that only Iris knows and tells the browser after the
//!   signature. No page can read it, and no other server is ever sent it.
//!
//! One without the other is not enough, with one exception: some browsers clear a page's
//! storage after a week without a visit but keep its cookies. A device that was away that long
//! may put a new key in place of its old one by showing its return cookie.
//!
//! A sign-in gives the page a session, which it keeps in memory and sends in a header (never
//! in a cookie), and which ends when the server stops or changes its address.

use super::*;

/// Asks for the question to sign.
const CHALLENGE_ROUTE: &str = "/api/device/challenge";
/// Takes the signature and says where to show the return cookie.
const SIGN_IN_ROUTE: &str = "/api/device/sign-in";
/// Followed by the return path of the device. Shows the return cookie; gives the session.
const RETURN_ROUTE: &str = "/api/device/return/";
const RETURN_COOKIE: &str = "iris_return";
/// Carries the session of a page on every request but the event stream, which cannot have
/// headers and names its own token in the address (`?session=`).
pub const SESSION_HEADER: &str = "x-iris-session";
/// Sent with the health answer of a server whose pages have to sign in.
pub const SIGN_IN_HEADER: &str = "x-iris-sign-in";

/// How long one step of a sign-in waits for the next.
const STEP_LIFETIME_SECS: u64 = 60;
/// A device not used for this long may have lost its key with the page's storage. WebKit
/// clears that after seven days of use without a tap on the page, counted in calendar days.
const FORGOTTEN_AFTER_SECS: u64 = 5 * 24 * 60 * 60;
/// Unfinished sign-ins kept for one device, and sessions. The oldest one makes room.
const STEPS_PER_DEVICE: usize = 16;
const SESSIONS_PER_DEVICE: usize = 32;

/// One address a device signs in at. A key is good at the address it was made for only.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Door {
    #[serde(flatten)]
    address: Address,
    /// The browser's public key: an uncompressed P-256 point in URL-safe base64. `None` from
    /// pairing until the first sign-in, which brings it.
    public_key: Option<String>,
    return_path: String,
    /// SHA-256 of the return cookie, in hex.
    return_hash: Option<String>,
    /// Whether the browser has shown the return cookie, so it is known to have it. From then
    /// on it has to.
    return_shown: bool,
    /// When a person last used Iris there, as far as the page can tell.
    used_secs: u64,
}

impl Door {
    fn new(address: Address, now: u64) -> Self {
        Self {
            address,
            public_key: None,
            return_path: token::<16>(),
            return_hash: None,
            return_shown: false,
            used_secs: now,
        }
    }
}

/// The address of a page of this server.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Address {
    /// As the browser names it: `http://192.168.1.20:8760`.
    origin: String,
    /// The browser reaches this server itself there, with nothing in between. Such an address
    /// is Iris's only while Iris answers on its port.
    direct: bool,
}

/// Where the server answers.
#[derive(Debug, Clone, Copy)]
struct Serving {
    port: u16,
    /// Also on the network, not just on this computer.
    network: bool,
}

/// What the holder of a step's token may do next.
#[derive(Debug, Clone)]
enum Step {
    Sign,
    ShowReturn { public_key: String, replaces_lost_key: bool, used_secs: u64 },
}

struct Pending {
    token_hash: String,
    device: String,
    address: Address,
    step: Step,
    until_secs: u64,
}

struct Session {
    device: String,
    token_hash: String,
    stream_hash: String,
}

/// Everything here is in memory only and ends with the server.
#[derive(Default)]
pub(super) struct SignIns {
    serving: Option<Serving>,
    pending: Vec<Pending>,
    sessions: Vec<Session>,
}

/// Why a step is refused.
#[derive(Debug, PartialEq, Eq)]
enum Refused {
    /// Too late, or not the step that was due: the page starts over.
    StartOver,
    /// This browser has no key that is good here.
    PairAgain,
}

#[derive(Debug)]
struct SignedIn {
    session: String,
    stream: String,
    return_path: String,
    return_cookie: String,
    /// The return cookie is new: the page signs in once more a little later, to show it.
    confirm: bool,
}

/// `N` random bytes in URL-safe base64.
fn token<const N: usize>() -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<N>())
}

/// Leave at most `most - 1` entries of a device, the newest, before one is added.
fn make_room<T>(all: &mut Vec<T>, most: usize, of_device: impl Fn(&T) -> bool) {
    while all.iter().filter(|one| of_device(one)).count() >= most {
        if let Some(oldest) = all.iter().position(&of_device) {
            all.remove(oldest);
        }
    }
}

/// Whether `ip` is an address of this computer. Only such an address can be listened on.
fn is_this_computer(ip: IpAddr) -> bool {
    let ip = ip.to_canonical();
    ip.is_loopback() || std::net::UdpSocket::bind((ip, 0)).is_ok()
}

fn signature_is_good(public_key: &str, message: &str, signature: &str) -> bool {
    let bytes = |text: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(text);
    let (Ok(public_key), Ok(signature)) = (bytes(public_key), bytes(signature)) else {
        return false;
    };
    ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_FIXED, public_key)
        .verify(message.as_bytes(), &signature)
        .is_ok()
}

impl SignIns {
    /// The address the page of a request is at, or `None` where this server does not answer
    /// now: whoever took a request there was not Iris.
    pub(super) fn address(&self, headers: &HeaderMap) -> Option<Address> {
        let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
        // Every request that is not a `GET` names its page. A program may leave that out.
        let origin = match text("origin") {
            Some(origin) => origin.to_ascii_lowercase(),
            None => {
                let scheme = if is_https(headers) { "https" } else { "http" };
                format!("{scheme}://{}", text("host")?.to_ascii_lowercase())
            }
        };
        let Some(host) = origin.strip_prefix("http://") else {
            return Some(Address { origin, direct: false });
        };
        let port = host.parse::<axum::http::uri::Authority>().ok()?.port_u16().unwrap_or(80);
        let direct = self.serving.is_some_and(|serving| serving.port == port);
        let only_here = self.serving.is_some_and(|serving| !serving.network);
        let loopback = host_of(host)
            .is_some_and(|host| host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()));
        if direct && only_here && !loopback {
            return None;
        }
        Some(Address { origin, direct })
    }

    fn begin(&mut self, device: &str, address: Address, step: Step, now: u64) -> String {
        self.pending.retain(|p| now < p.until_secs);
        make_room(&mut self.pending, STEPS_PER_DEVICE, |p| p.device == device);
        let token = token::<32>();
        self.pending.push(Pending {
            token_hash: key_hash(&token),
            device: device.to_string(),
            address,
            step,
            until_secs: now + STEP_LIFETIME_SECS,
        });
        token
    }

    /// The step `token` stands for, once, and only for the device and address it was given to.
    fn take(&mut self, token: &str, device: &str, address: &Address, now: u64) -> Option<Step> {
        let index = position_of_secret(self.pending.iter().map(|p| p.token_hash.as_str()), token)?;
        let pending = self.pending.remove(index);
        (now < pending.until_secs && pending.device == device && pending.address == *address)
            .then_some(pending.step)
    }

    fn open_session(&mut self, device: &str) -> (String, String) {
        make_room(&mut self.sessions, SESSIONS_PER_DEVICE, |s| s.device == device);
        let (session, stream) = (token::<32>(), token::<32>());
        self.sessions.push(Session {
            device: device.to_string(),
            token_hash: key_hash(&session),
            stream_hash: key_hash(&stream),
        });
        (session, stream)
    }
}

impl DeviceAuth {
    /// The server answers on `port` from now on, on the network as well or on this computer
    /// alone. Every session and unfinished sign-in from before ends: what was sent to this
    /// port in between may have gone to someone else.
    pub fn serve_at(&self, port: u16, network: bool) {
        self.state().sign_ins = SignIns { serving: Some(Serving { port, network }), ..SignIns::default() };
    }

    /// Whether a device opens Iris at an address that is only right on the port Iris has now.
    pub fn a_device_needs_this_port(&self) -> bool {
        let mut state = self.state();
        let _ = self.refresh(&mut state);
        state.devices.iter().flat_map(|d| &d.doors).any(|door| door.address.direct)
    }

    /// Whether the page that sent a request of `device` is signed in.
    pub(super) fn has_session(&self, device: &str, request: &Request) -> bool {
        let (path, headers) = (request.uri().path(), request.headers());
        let state = self.state();
        let sessions = || state.sign_ins.sessions.iter().filter(|s| s.device == device);
        if let Some(token) = headers.get(SESSION_HEADER).and_then(|v| v.to_str().ok()) {
            return position_of_secret(sessions().map(|s| s.token_hash.as_str()), token).is_some();
        }
        let stream = request
            .uri()
            .query()
            .and_then(|query| query.split('&').find_map(|part| part.strip_prefix("session=")));
        if let (true, Some(token)) = (path == EVENTS_ROUTE, stream) {
            return position_of_secret(sessions().map(|s| s.stream_hash.as_str()), token).is_some();
        }
        false
    }

    /// A session of the device whose key this is, as after a sign-in, and the address of its
    /// event stream.
    #[cfg(test)]
    pub fn session_of(&self, key: &str) -> (String, String) {
        let device = self.verify(key, now_secs()).unwrap().id;
        let (session, stream) = self.state().sign_ins.open_session(&device);
        (session, format!("{EVENTS_ROUTE}?session={stream}"))
    }

    fn challenge(&self, device: &str, headers: &HeaderMap, now: u64) -> Result<String, Refused> {
        let mut state = self.state();
        let address = state.sign_ins.address(headers).ok_or(Refused::PairAgain)?;
        Ok(state.sign_ins.begin(device, address, Step::Sign, now))
    }

    /// Check the answer to a challenge. Gives the path to show the return cookie at and the
    /// token for that step.
    fn check_signature(
        &self,
        device: &str,
        headers: &HeaderMap,
        peer: IpAddr,
        asked: &SignInRequest,
        now: u64,
    ) -> Result<(String, String), Refused> {
        let mut state = self.state();
        let address = state.sign_ins.address(headers).ok_or(Refused::PairAgain)?;
        let Some(Step::Sign) = state.sign_ins.take(&asked.challenge, device, &address, now) else {
            return Err(Refused::StartOver);
        };
        let message = format!("iris sign-in\n{}\n{}", address.origin, asked.challenge);
        if !signature_is_good(&asked.public_key, &message, &asked.signature) {
            return Err(Refused::StartOver);
        }

        let find = |devices: &[StoredDevice]| -> Option<(bool, Option<Door>)> {
            let device = devices.iter().find(|d| d.id == device)?;
            Some((device.doors.is_empty(), device.doors.iter().find(|door| door.address == address).cloned()))
        };
        let (never_signed_in, mut door) = find(&state.devices).ok_or(Refused::PairAgain)?;
        // The first sign-in after pairing brings the key, and so does the first one of a
        // device that paired before there were keys. After that the cookie alone is nothing.
        if never_signed_in || door.as_ref().is_some_and(|door| door.public_key.is_none()) {
            let saved = self.update(&mut state, |devices| {
                let Some(device) = devices.iter_mut().find(|d| d.id == device) else { return };
                if device.doors.is_empty() {
                    device.doors.push(Door::new(address.clone(), now));
                }
                // Looked at again: another page or process may have been first.
                if let Some(door) = device.doors.iter_mut().find(|door| door.address == address) {
                    door.public_key.get_or_insert_with(|| asked.public_key.clone());
                }
            });
            // A key that could not be written down would lock the device out at the next start.
            saved.map_err(|_| Refused::StartOver)?;
            door = find(&state.devices).and_then(|(_, door)| door);
        }
        let door = door.ok_or(Refused::PairAgain)?;
        let same_key = door.public_key.as_deref() == Some(asked.public_key.as_str());
        if !same_key {
            let forgotten = now.saturating_sub(door.used_secs) >= FORGOTTEN_AFTER_SECS;
            // Only a program on this computer is sent the cookies of its address without being
            // Iris. A device that comes over the network itself is not that program. With a
            // forwarder in between this cannot be told; there the cookies go to https only.
            let maybe_a_neighbour = door.address.direct && is_this_computer(peer);
            if !forgotten || !door.return_shown || maybe_a_neighbour {
                return Err(Refused::PairAgain);
            }
        }
        let step = Step::ShowReturn {
            public_key: asked.public_key.clone(),
            replaces_lost_key: !same_key,
            used_secs: if same_key { now.saturating_sub(asked.idle_secs) } else { now },
        };
        Ok((door.return_path, state.sign_ins.begin(device, address, step, now)))
    }

    /// The last step: the browser shows its return cookie, or gets its first one.
    fn finish_sign_in(
        &self,
        device: &str,
        headers: &HeaderMap,
        path: &str,
        ticket: &str,
        now: u64,
    ) -> Result<SignedIn, Refused> {
        let mut state = self.state();
        let address = state.sign_ins.address(headers).ok_or(Refused::PairAgain)?;
        let Some(Step::ShowReturn { public_key, replaces_lost_key, used_secs }) =
            state.sign_ins.take(ticket, device, &address, now)
        else {
            return Err(Refused::StartOver);
        };
        let mut signed_in = Err(Refused::PairAgain);
        let saved = self.update(&mut state, |devices| {
            let Some(device) = devices.iter_mut().find(|d| d.id == device) else { return };
            let Some(door) = device.doors.iter_mut().find(|door| door.address == address) else { return };
            if door.return_path != path || (!replaces_lost_key && door.public_key.as_ref() != Some(&public_key)) {
                return;
            }
            let shown = cookies(headers, RETURN_COOKIE)
                .find(|value| position_of_secret(door.return_hash.as_deref(), value).is_some())
                .map(str::to_string);
            // The first cookie may not have arrived, so until it is shown once a new one is given.
            if shown.is_none() && (door.return_shown || replaces_lost_key) {
                return;
            }
            let confirm = shown.is_none();
            let return_cookie = shown.unwrap_or_else(token::<32>);
            door.return_hash = Some(key_hash(&return_cookie));
            door.return_shown = !confirm;
            door.used_secs = door.used_secs.max(used_secs);
            door.public_key = Some(public_key);
            device.last_seen_secs = now;
            signed_in = Ok((return_cookie, confirm));
        });
        let (return_cookie, confirm) = signed_in?;
        saved.map_err(|_| Refused::StartOver)?;
        let (session, stream) = state.sign_ins.open_session(device);
        Ok(SignedIn { session, stream, return_path: path.to_string(), return_cookie, confirm })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignInRequest {
    challenge: String,
    public_key: String,
    signature: String,
    /// How long ago a person last touched the page, as far as the page knows.
    #[serde(default)]
    idle_secs: u64,
}

#[derive(Deserialize)]
struct ReturnRequest {
    ticket: String,
}

/// Whether a request is a step of the sign-in, which needs the device cookie but no session.
pub(super) fn is_step(path: &str) -> bool {
    path == CHALLENGE_ROUTE || path == SIGN_IN_ROUTE || path.starts_with(RETURN_ROUTE)
}

/// The answer to a page whose device is known but which is not signed in. A page from before
/// there were sessions reads only `pairing` and loads itself again, which brings the new one.
pub(super) fn not_signed_in() -> Response {
    answer(
        StatusCode::UNAUTHORIZED,
        json!({ "error": "This page is not signed in to Iris.", "pairing": "required", "session": "required" }),
    )
}

/// Answer one step of the sign-in of the device whose cookie value is `key`.
pub(super) async fn answer_step(auth: &DeviceAuth, device: &str, key: &str, peer: IpAddr, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let (path, headers) = (parts.uri.path(), &parts.headers);
    let Some(body) = small_body(body).await else {
        return refuse(StatusCode::BAD_REQUEST, "This sign-in is not complete.");
    };
    let malformed = || refuse(StatusCode::BAD_REQUEST, "This sign-in is not complete.");
    let now = now_secs();
    let result = if path == CHALLENGE_ROUTE {
        auth.challenge(device, headers, now)
            .map(|challenge| answer(StatusCode::OK, json!({ "challenge": challenge })))
    } else if path == SIGN_IN_ROUTE {
        let Ok(asked) = serde_json::from_slice::<SignInRequest>(&body) else { return malformed() };
        auth.check_signature(device, headers, peer, &asked, now)
            .map(|(path, ticket)| answer(StatusCode::OK, json!({ "returnPath": path, "ticket": ticket })))
    } else {
        let Ok(asked) = serde_json::from_slice::<ReturnRequest>(&body) else { return malformed() };
        let path = path.strip_prefix(RETURN_ROUTE).unwrap_or_default();
        auth.finish_sign_in(device, headers, path, &asked.ticket, now).map(|signed_in| {
            let SignedIn { session, stream, return_path, return_cookie, confirm } = signed_in;
            let mut response =
                answer(StatusCode::OK, json!({ "session": session, "stream": stream, "confirm": confirm }));
            // Both again with a fresh lifetime, so a device in use stays paired.
            for cookie in [
                set_cookie(COOKIE_NAME, key, "/", headers),
                set_cookie(RETURN_COOKIE, &return_cookie, &format!("{RETURN_ROUTE}{return_path}"), headers),
            ] {
                response.headers_mut().append(header::SET_COOKIE, cookie);
            }
            response
        })
    };
    result.unwrap_or_else(|refused| match refused {
        Refused::StartOver => refuse(StatusCode::CONFLICT, "The sign-in took too long. Try again."),
        Refused::PairAgain => not_paired(),
    })
}

impl StoredDevice {
    /// Pair a device again that Iris still knows: at this address it brings a new key. Its
    /// other addresses keep theirs.
    pub(super) fn pair_again_at(&mut self, address: Address, now: u64) {
        self.doors.retain(|door| door.address != address);
        self.doors.push(Door::new(address, now));
    }
}

#[cfg(test)]
#[path = "sign_in_tests.rs"]
mod tests;
