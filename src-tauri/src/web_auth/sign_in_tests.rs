use super::super::*;
use super::*;
use ring::rand::SystemRandom;
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};

const T0: u64 = 1_800_000_000;
const DAY: u64 = 24 * 60 * 60;
const HOME: &str = "http://192.0.2.20:8760";
const PRIVATE: &str = "https://my-computer.example-net.ts.net";
/// An address of the network that is not this computer's.
const PHONE: IpAddr = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 77));
const NEIGHBOUR: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);

fn auth_in(dir: &Path) -> Arc<DeviceAuth> {
    let auth = DeviceAuth::beside_config(&dir.join("config.json"), || {});
    auth.serve_at(8760, true);
    auth
}

fn new_key() -> EcdsaKeyPair {
    let random = SystemRandom::new();
    let saved = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &random).unwrap();
    EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, saved.as_ref(), &random).unwrap()
}

fn base64_of(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn sign(key: &EcdsaKeyPair, origin: &str, challenge: &str) -> SignInRequest {
    let message = format!("iris sign-in\n{origin}\n{challenge}");
    SignInRequest {
        challenge: challenge.to_string(),
        public_key: base64_of(key.public_key().as_ref()),
        signature: base64_of(key.sign(&SystemRandom::new(), message.as_bytes()).unwrap().as_ref()),
        idle_secs: 0,
    }
}

/// A browser at one address of Iris, with what it keeps: cookies, and a key in the storage of
/// that address.
struct Browser {
    origin: String,
    device_cookie: String,
    key: EcdsaKeyPair,
    /// Path and value.
    return_cookie: Option<(String, String)>,
    peer: IpAddr,
    idle_secs: u64,
}

impl Browser {
    fn paired(auth: &DeviceAuth, origin: &str, now: u64) -> Self {
        let mut browser = Self {
            origin: origin.to_string(),
            device_cookie: String::new(),
            key: new_key(),
            return_cookie: None,
            peer: PHONE,
            idle_secs: 0,
        };
        browser.pair(auth, now).unwrap();
        browser
    }

    /// Everything of it that a cookie carries, with a key of its own: what a server on another
    /// port of the same computer can make of what it was sent.
    fn cookies_only(&self) -> Self {
        Self {
            origin: self.origin.clone(),
            device_cookie: self.device_cookie.clone(),
            key: new_key(),
            return_cookie: None,
            peer: self.peer,
            idle_secs: 0,
        }
    }

    fn pair(&mut self, auth: &DeviceAuth, now: u64) -> Result<(), PairError> {
        let code = auth.new_code(now).unwrap().code;
        self.device_cookie = auth.pair_page(self.peer, &code, "Phone", &self.headers(None), now)?;
        Ok(())
    }

    fn headers(&self, asked_path: Option<&str>) -> HeaderMap {
        let host = self.origin.split_once("://").unwrap().1;
        let mut headers = HeaderMap::new();
        headers.insert("origin", self.origin.parse().unwrap());
        headers.insert("host", host.parse().unwrap());
        let mut cookies = format!("{COOKIE_NAME}={}", self.device_cookie);
        if let Some((path, value)) = &self.return_cookie {
            if asked_path == Some(path) {
                cookies += &format!("; {RETURN_COOKIE}={value}");
            }
        }
        headers.insert("cookie", cookies.parse().unwrap());
        headers
    }

    fn device(&self, auth: &DeviceAuth, now: u64) -> Result<String, Refused> {
        auth.verify(&self.device_cookie, now).map(|access| access.id).ok_or(Refused::PairAgain)
    }

    fn sign_in(&mut self, auth: &DeviceAuth, now: u64) -> Result<SignedIn, Refused> {
        let device = self.device(auth, now)?;
        let challenge = auth.challenge(&device, &self.headers(None), now)?;
        let asked = SignInRequest { idle_secs: self.idle_secs, ..sign(&self.key, &self.origin, &challenge) };
        let (path, ticket) = auth.check_signature(&device, &self.headers(None), self.peer, &asked, now)?;
        let signed_in = auth.finish_sign_in(&device, &self.headers(Some(&path)), &path, &ticket, now)?;
        self.return_cookie = Some((signed_in.return_path.clone(), signed_in.return_cookie.clone()));
        Ok(signed_in)
    }

    fn refused(&mut self, auth: &DeviceAuth, now: u64) -> bool {
        matches!(self.sign_in(auth, now), Err(Refused::PairAgain))
    }

    /// Paired and signed in twice, as a minute after pairing: Iris has seen its return cookie.
    fn settled(auth: &DeviceAuth, origin: &str) -> Self {
        let mut browser = Self::paired(auth, origin, T0);
        assert!(browser.sign_in(auth, T0).unwrap().confirm);
        assert!(!browser.sign_in(auth, T0 + 60).unwrap().confirm);
        browser
    }
}

fn request(path: &str, session: Option<&str>) -> Request {
    let mut request = Request::builder().uri(path);
    if let Some(session) = session {
        request = request.header(SESSION_HEADER, session);
    }
    request.body(Body::empty()).unwrap()
}

#[test]
fn a_paired_browser_signs_in_and_its_session_opens_what_it_is_for() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    let mut phone = Browser::paired(&auth, HOME, T0);
    let SignedIn { session, stream, .. } = phone.sign_in(&auth, T0).unwrap();
    let id = phone.device(&auth, T0).unwrap();
    let events = |token: &str| format!("{EVENTS_ROUTE}?session={token}");
    assert!(auth.has_session(&id, &request("/api/cmd/x", Some(&session))));
    assert!(auth.has_session(&id, &request(&events(&stream), None)));
    assert!(auth.has_session(
        &id,
        &request(&format!("{EVENTS_ROUTE}?session={stream}&after_seq=5&epoch=boot-1"), None)
    ));
    // The token in the address of the event stream is good for nothing else, and the other
    // way round.
    assert!(!auth.has_session(&id, &request("/api/cmd/x", Some(&stream))));
    assert!(!auth.has_session(&id, &request(&events(&session), None)));
    assert!(!auth.has_session(&id, &request(&format!("/api/cmd/x?session={stream}"), None)));
    // Nor is a session one of another device.
    let tablet = Browser::paired(&auth, HOME, T0);
    assert!(!auth.has_session(&tablet.device(&auth, T0).unwrap(), &request("/api/cmd/x", Some(&session))));
    // The server went away and came back: the page signs in again.
    auth.serve_at(8760, true);
    assert!(!auth.has_session(&id, &request("/api/cmd/x", Some(&session))));
    assert!(!phone.sign_in(&auth, T0 + 5).unwrap().confirm);
}

/// F42: another server on the same computer is sent the device cookie.
#[test]
fn the_cookie_that_every_port_of_the_computer_is_sent_signs_nobody_in() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    for origin in [HOME, PRIVATE] {
        let mut phone = Browser::settled(&auth, origin);
        for peer in [NEIGHBOUR, PHONE] {
            // Today, and long after: the return cookie is missing.
            for later in [0, DAY, 30 * DAY] {
                let mut other = Browser { peer, ..phone.cookies_only() };
                assert!(other.refused(&auth, T0 + 60 + later), "{origin} {peer} {later}");
            }
        }
        // It did the phone no harm.
        phone.sign_in(&auth, T0 + 31 * DAY).unwrap();
    }
}

/// F38 and F49: whoever holds Iris's port hears a page signing in.
#[test]
fn nothing_a_browser_sends_while_signing_in_can_be_sent_again() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    let mut phone = Browser::settled(&auth, HOME);
    let id = phone.device(&auth, T0).unwrap();
    let now = T0 + 100;

    let challenge = auth.challenge(&id, &phone.headers(None), now).unwrap();
    let heard = sign(&phone.key, HOME, &challenge);
    let (path, ticket) = auth.check_signature(&id, &phone.headers(None), PHONE, &heard, now).unwrap();
    // The signature answers one question once.
    let again = auth.check_signature(&id, &phone.headers(None), PHONE, &heard, now);
    assert_eq!(again, Err(Refused::StartOver));
    let other_question = auth.challenge(&id, &phone.headers(None), now).unwrap();
    let moved = SignInRequest { challenge: other_question, ..heard };
    assert_eq!(auth.check_signature(&id, &phone.headers(None), PHONE, &moved, now), Err(Refused::StartOver));

    let shown = phone.headers(Some(&path));
    assert!(auth.finish_sign_in(&id, &shown, &path, &ticket, now).is_ok());
    let again = auth.finish_sign_in(&id, &shown, &path, &ticket, now);
    assert_eq!(again.unwrap_err(), Refused::StartOver);

    // A question from before the server stopped is not answered after it is back, and none is
    // good for more than a minute.
    let challenge = auth.challenge(&id, &phone.headers(None), now).unwrap();
    auth.serve_at(8760, true);
    let late = sign(&phone.key, HOME, &challenge);
    assert_eq!(auth.check_signature(&id, &phone.headers(None), PHONE, &late, now), Err(Refused::StartOver));
    let challenge = auth.challenge(&id, &phone.headers(None), now).unwrap();
    let late = sign(&phone.key, HOME, &challenge);
    let then = now + STEP_LIFETIME_SECS;
    assert_eq!(auth.check_signature(&id, &phone.headers(None), PHONE, &late, then), Err(Refused::StartOver));
    phone.sign_in(&auth, then).unwrap();
}

/// F38 and F49: over plain http, a page served in Iris's place can read the key that is kept
/// for its address. The return cookie it can neither read nor ask for.
#[test]
fn a_key_without_the_return_cookie_signs_nobody_in() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    let mut phone = Browser::settled(&auth, HOME);
    let kept = phone.return_cookie.take();
    for later in [100, 30 * DAY] {
        assert!(phone.refused(&auth, T0 + later));
    }
    phone.return_cookie = kept.map(|(path, _)| (path, token::<32>()));
    assert!(phone.refused(&auth, T0 + 100));
}

/// Safari clears a page's storage after a week without a visit, and keeps the cookies.
#[test]
fn a_device_whose_storage_was_cleared_while_it_was_away_stays_paired() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    for origin in [HOME, PRIVATE] {
        let mut phone = Browser::settled(&auth, origin);
        let last_used = T0 + 60;
        let id = phone.device(&auth, T0).unwrap();
        phone.key = new_key();
        // Not while the old key may still be in use.
        assert!(phone.refused(&auth, last_used + FORGOTTEN_AFTER_SECS - 1));
        let back = last_used + 7 * DAY;
        phone.sign_in(&auth, back).unwrap();
        assert_eq!(phone.device(&auth, back).unwrap(), id);
        // The new key took the place of the old one, and the wait starts again.
        phone.sign_in(&auth, back + 1).unwrap();
        let new = std::mem::replace(&mut phone.key, new_key());
        assert!(phone.refused(&auth, back + DAY));
        phone.key = new;
        phone.sign_in(&auth, back + 200 * DAY).unwrap();
    }
}

#[test]
fn a_page_that_is_open_but_never_touched_counts_as_away() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    let mut screen = Browser::settled(&auth, HOME);
    // It signs in every day, and nobody taps it.
    for day in 1..=8 {
        screen.idle_secs = day * DAY;
        screen.sign_in(&auth, T0 + day * DAY).unwrap();
    }
    screen.key = new_key();
    screen.sign_in(&auth, T0 + 8 * DAY + 60).unwrap();
}

#[test]
fn a_program_on_this_computer_cannot_pass_for_a_device_that_was_away() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    let phone = Browser::settled(&auth, HOME);
    // Even with both cookies.
    let mut program = Browser { peer: NEIGHBOUR, return_cookie: phone.return_cookie.clone(), ..phone.cookies_only() };
    assert!(program.refused(&auth, T0 + 30 * DAY));
    if let Some(own) = crate::web_access::network_address() {
        program.peer = own;
        assert!(program.refused(&auth, T0 + 30 * DAY));
    }
}

/// A device paired by an earlier version has a cookie and nothing else.
#[test]
fn a_device_paired_before_there_were_keys_goes_on_without_pairing_again() {
    let dir = tempfile::tempdir().unwrap();
    let old_key = token::<32>();
    let earlier = json!({ "devices": [{
        "id": "old", "name": "Phone", "keyHash": key_hash(&old_key),
        "pairedAtSecs": T0 - 90 * DAY, "lastSeenSecs": T0 - 60 * DAY,
    }] });
    std::fs::write(dir.path().join("web-devices.json"), earlier.to_string()).unwrap();
    for (origin, network) in [(HOME, true), (PRIVATE, false)] {
        std::fs::write(dir.path().join("web-devices.json"), earlier.to_string()).unwrap();
        let auth = auth_in(dir.path());
        auth.serve_at(8760, network);
        let mut phone = Browser {
            origin: origin.to_string(),
            device_cookie: old_key.clone(),
            key: new_key(),
            return_cookie: None,
            peer: PHONE,
            idle_secs: 0,
        };
        assert!(phone.sign_in(&auth, T0).unwrap().confirm);
        assert_eq!(auth.devices().len(), 1);
        assert_eq!(auth.devices()[0].name, "Phone");

        // From then on the old cookie alone is worth nothing, here and at any other address.
        assert!(phone.cookies_only().refused(&auth, T0 + 1));
        let elsewhere = "http://127.0.0.1:8760".to_string();
        assert!(Browser { origin: elsewhere, ..phone.cookies_only() }.refused(&auth, T0 + 1));
        // Another process, or the next start, knows the same.
        let next = auth_in(dir.path());
        next.serve_at(8760, network);
        assert!(phone.cookies_only().refused(&next, T0 + 2));
        phone.sign_in(&next, T0 + 2).unwrap();
    }
}

/// F42 and F49: Iris moved to another port, and someone took the old one.
#[test]
fn a_key_of_a_port_iris_left_is_not_good_at_the_new_one() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    let mut at_home = Browser::settled(&auth, HOME);
    let mut away = Browser::settled(&auth, PRIVATE);
    assert!(auth.a_device_needs_this_port());

    auth.serve_at(9000, true);
    // With everything the phone has, as itself or as if it were at the new address.
    assert!(at_home.refused(&auth, T0 + 100));
    at_home.origin = "http://192.0.2.20:9000".to_string();
    assert!(at_home.refused(&auth, T0 + 100));
    assert!(at_home.refused(&auth, T0 + 30 * DAY));
    // A private address stays what it was.
    away.sign_in(&auth, T0 + 100).unwrap();

    // Pairing at the new address keeps the device, and its cookie from before is dead.
    let (id, before) = (at_home.device(&auth, T0).unwrap(), at_home.device_cookie.clone());
    let again = T0 + 31 * DAY;
    at_home.pair(&auth, again).unwrap();
    at_home.return_cookie = None;
    at_home.sign_in(&auth, again).unwrap();
    assert_eq!(at_home.device(&auth, again).unwrap(), id);
    assert_eq!(auth.devices().len(), 2);
    assert!(auth.verify(&before, again).is_none());
    // Back on the first port, the key from there is good again.
    auth.serve_at(8760, true);
    assert_eq!(auth.state().devices.iter().flat_map(|d| &d.doors).count(), 3);
}

/// F42 and F49: with a private address in use Iris is on this computer alone, and someone
/// else may answer on the home network.
#[test]
fn a_key_of_the_home_network_is_refused_while_iris_is_not_there() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    let mut phone = Browser::settled(&auth, HOME);
    let mut here = Browser::settled(&auth, "http://127.0.0.1:8760");
    auth.serve_at(8760, false);
    assert!(phone.refused(&auth, T0 + 100));
    here.sign_in(&auth, T0 + 100).unwrap();
    auth.serve_at(8760, true);
    phone.sign_in(&auth, T0 + 200).unwrap();
}

#[test]
fn a_return_cookie_that_did_not_arrive_is_given_again() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    let mut phone = Browser::paired(&auth, HOME, T0);
    for _ in 0..3 {
        assert!(phone.sign_in(&auth, T0).unwrap().confirm);
        phone.return_cookie = None;
    }
    assert!(phone.sign_in(&auth, T0).unwrap().confirm);
    assert!(!phone.sign_in(&auth, T0).unwrap().confirm);
}

#[test]
fn a_removed_device_cannot_sign_in_and_unfinished_sign_ins_are_few() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    let mut phone = Browser::settled(&auth, HOME);
    let id = phone.device(&auth, T0).unwrap();
    let first = auth.challenge(&id, &phone.headers(None), T0).unwrap();
    for _ in 0..STEPS_PER_DEVICE {
        auth.challenge(&id, &phone.headers(None), T0).unwrap();
    }
    assert_eq!(auth.state().sign_ins.pending.len(), STEPS_PER_DEVICE);
    let pushed_out = auth.check_signature(&id, &phone.headers(None), PHONE, &sign(&phone.key, HOME, &first), T0);
    assert_eq!(pushed_out, Err(Refused::StartOver));
    for _ in 0..SESSIONS_PER_DEVICE + 5 {
        phone.sign_in(&auth, T0).unwrap();
    }
    assert_eq!(auth.state().sign_ins.sessions.len(), SESSIONS_PER_DEVICE);

    let challenge = auth.challenge(&id, &phone.headers(None), T0).unwrap();
    auth.remove(Some(&id)).unwrap();
    let asked = sign(&phone.key, HOME, &challenge);
    assert_eq!(auth.check_signature(&id, &phone.headers(None), PHONE, &asked, T0), Err(Refused::PairAgain));
    assert!(phone.refused(&auth, T0));
}

#[test]
fn the_devices_file_holds_nothing_to_sign_in_with() {
    let dir = tempfile::tempdir().unwrap();
    let auth = auth_in(dir.path());
    let phone = Browser::settled(&auth, HOME);
    let written = std::fs::read_to_string(dir.path().join("web-devices.json")).unwrap();
    assert!(written.contains(&base64_of(phone.key.public_key().as_ref())));
    assert!(!written.contains(&phone.device_cookie));
    assert!(!written.contains(&phone.return_cookie.unwrap().1));
}

/// The whole sign-in as a browser does it: the routes, and where each cookie goes.
#[tokio::test]
async fn a_browser_signs_in_over_http() {
    let dir = tempfile::tempdir().unwrap();
    let auth = DeviceAuth::beside_config(&dir.path().join("config.json"), || {});
    let router = axum::Router::new()
        .route("/api/cmd/{name}", axum::routing::post(|| async { "cmd" }))
        .fallback(|| async { "page" })
        .layer(axum::middleware::from_fn_with_state(Arc::clone(&auth), guard));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    auth.serve_at(port, true);
    tokio::spawn(async move {
        let _ = axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).await;
    });
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();
    let post = |path: &str, cookie: &str, body: serde_json::Value| {
        client.post(format!("{base}{path}")).header("origin", &base).header("cookie", cookie).json(&body).send()
    };
    // The steps are for a paired device only.
    for path in [CHALLENGE_ROUTE, SIGN_IN_ROUTE, "/api/device/return/x"] {
        assert_eq!(post(path, "", json!({})).await.unwrap().status(), 401, "{path}");
    }

    let code = auth.new_code(now_secs()).unwrap().code;
    let paired = post(PAIR_ROUTE, "", json!({ "code": code })).await.unwrap();
    let device = paired.headers()["set-cookie"].to_str().unwrap().split(';').next().unwrap().to_string();
    let key = new_key();
    let sign_in = |cookies: String| {
        let (post, key, base, device) = (&post, &key, &base, &device);
        async move {
            let asked: serde_json::Value = post(CHALLENGE_ROUTE, device, json!({})).await.unwrap().json().await.unwrap();
            let SignInRequest { challenge, public_key, signature, .. } =
                sign(key, base, asked["challenge"].as_str().unwrap());
            let body = json!({ "challenge": challenge, "publicKey": public_key, "signature": signature });
            let answer: serde_json::Value = post(SIGN_IN_ROUTE, device, body).await.unwrap().json().await.unwrap();
            let path = format!("{RETURN_ROUTE}{}", answer["returnPath"].as_str().unwrap());
            let done = post(&path, &cookies, json!({ "ticket": answer["ticket"] })).await.unwrap();
            let set: Vec<String> =
                done.headers().get_all("set-cookie").iter().map(|v| v.to_str().unwrap().to_string()).collect();
            (path, done.status(), set, done.json::<serde_json::Value>().await.unwrap())
        }
    };
    let (path, status, set, answer) = sign_in(device.clone()).await;
    assert_eq!((status.as_u16(), &answer["confirm"]), (200, &json!(true)));
    // The device cookie is for every page; the return cookie for the one path alone.
    assert!(set[0].starts_with(&device) && set[0].contains("; Path=/; "), "{set:?}");
    assert!(set[1].starts_with("iris_return=") && set[1].contains(&format!("; Path={path}; ")), "{set:?}");
    assert!(set.iter().all(|cookie| cookie.contains("; HttpOnly; SameSite=Strict")), "{set:?}");
    let returned = set[1].split(';').next().unwrap();
    let (_, status, again, answer) = sign_in(format!("{device}; {returned}")).await;
    assert_eq!((status.as_u16(), &answer["confirm"]), (200, &json!(false)));
    assert!(again[1].starts_with(returned), "the same cookie with a new lifetime");
    assert_eq!(sign_in(device.clone()).await.1, 401, "without the return cookie");

    let command = client
        .post(format!("{base}/api/cmd/x"))
        .header("origin", &base)
        .header("cookie", &device)
        .header(SESSION_HEADER, answer["session"].as_str().unwrap())
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(command.status(), 200);
    for body in [json!({}), json!({ "challenge": 1 })] {
        assert_eq!(post(SIGN_IN_ROUTE, &device, body).await.unwrap().status(), 400);
    }
}

/// A phone paired by version 0.4.5 or earlier: the server has its record as that version wrote
/// it and runs behind a private address, and the phone has the one cookie and no key.
struct EarlierPhone {
    dir: tempfile::TempDir,
    auth: Arc<DeviceAuth>,
    port: u16,
    cookie: String,
    /// Requests that got past the sign-in.
    reached: Arc<std::sync::Mutex<Vec<String>>>,
}

impl EarlierPhone {
    async fn after_the_update() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let cookie = token::<32>();
        let devices = json!({ "devices": [{
            "id": "old", "name": "Phone", "keyHash": key_hash(&cookie),
            "pairedAtSecs": now_secs() - 90 * DAY, "lastSeenSecs": now_secs() - 30 * DAY,
        }] });
        std::fs::write(dir.path().join("web-devices.json"), devices.to_string()).unwrap();
        let auth = DeviceAuth::beside_config(&dir.path().join("config.json"), || {});
        auth.set_trust_proxy(true);
        let reached = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = Arc::clone(&reached);
        let router = axum::Router::new()
            .fallback(move |request: Request| async move {
                seen.lock().unwrap().push(request.uri().path().to_string());
                "reached"
            })
            .layer(axum::middleware::from_fn_with_state(Arc::clone(&auth), guard));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        auth.serve_at(port, false);
        tokio::spawn(async move {
            let _ = axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).await;
        });
        Self { dir, auth, port, cookie: format!("{COOKIE_NAME}={cookie}"), reached }
    }

    /// A request as the private address passes it on. Without a `body` it is a `GET`.
    async fn send(&self, path: &str, session: Option<&str>, body: Option<(&str, String)>) -> reqwest::Response {
        let url = format!("http://127.0.0.1:{}{path}", self.port);
        let host = PRIVATE.trim_start_matches("https://");
        let client = reqwest::Client::new();
        let mut request = match body {
            Some((kind, body)) => client.post(url).header("content-type", kind).header("origin", PRIVATE).body(body),
            None => client.get(url),
        };
        if let Some(session) = session {
            request = request.header(SESSION_HEADER, session);
        }
        request
            .header("host", host)
            .header("x-forwarded-host", host)
            .header("x-forwarded-proto", "https")
            .header("x-forwarded-for", "192.0.2.77")
            .header("cookie", &self.cookie)
            .send()
            .await
            .unwrap()
    }

    /// The page still open from before the update is told to load itself again (it knows
    /// `pairing`), and a new one to sign in. Nothing was carried out and nobody was removed.
    async fn is_only_asked_to_sign_in(&self, refused: reqwest::Response) {
        assert_eq!(refused.status(), 401);
        let answer: serde_json::Value = refused.json().await.unwrap();
        assert_eq!((&answer["pairing"], &answer["session"]), (&json!("required"), &json!("required")));
        assert!(self.reached.lock().unwrap().is_empty());
        assert_eq!(self.auth.devices().len(), 1);
    }

    /// The session and the stream address of a page that signs in, with no code asked for.
    async fn sign_in(&self) -> (String, String) {
        let post = |path: String, body: serde_json::Value| async move {
            let answer = self.send(&path, None, Some(("application/json", body.to_string()))).await;
            assert_eq!(answer.status(), 200, "{path}");
            let cookies: Vec<String> =
                answer.headers().get_all("set-cookie").iter().map(|v| v.to_str().unwrap().to_string()).collect();
            (cookies, answer.json::<serde_json::Value>().await.unwrap())
        };
        let (_, asked) = post(CHALLENGE_ROUTE.into(), json!({})).await;
        let signed = sign(&new_key(), PRIVATE, asked["challenge"].as_str().unwrap());
        let body = json!({
            "challenge": signed.challenge, "publicKey": signed.public_key, "signature": signed.signature,
        });
        let (_, next) = post(SIGN_IN_ROUTE.into(), body).await;
        let path = format!("{RETURN_ROUTE}{}", next["returnPath"].as_str().unwrap());
        let (cookies, done) = post(path, json!({ "ticket": next["ticket"] })).await;
        assert!(cookies[0].starts_with(&self.cookie), "the device keeps its cookie");
        assert!(cookies.len() == 2 && cookies.iter().all(|c| c.contains("; Secure")), "{cookies:?}");

        let kept = DeviceAuth::beside_config(&self.dir.path().join("config.json"), || {}).devices();
        assert_eq!((kept.len(), kept[0].id.as_str(), kept[0].name.as_str()), (1, "old", "Phone"));
        let text = |name: &str| done[name].as_str().unwrap().to_string();
        (text("session"), format!("{EVENTS_ROUTE}?session={}", text("stream")))
    }
}

#[tokio::test]
async fn an_app_installed_by_an_earlier_version_opens_at_its_private_address_without_pairing_again() {
    let phone = EarlierPhone::after_the_update().await;
    // What the phone asks for by itself when the app is opened, before any script runs.
    for path in ["/", "/sw.js", "/manifest.webmanifest", "/assets/app.js"] {
        assert_eq!(phone.send(path, None, None).await.text().await.unwrap(), "reached", "{path}");
    }
    let (session, events) = phone.sign_in().await;
    let command = Some(("application/json", "{}".to_string()));
    assert_eq!(phone.send("/api/cmd/x", Some(&session), command).await.status(), 200);
    assert_eq!(phone.send(&events, None, None).await.status(), 200);
}

#[tokio::test]
async fn a_device_of_an_earlier_version_goes_on_when_its_event_stream_comes_back_first() {
    let phone = EarlierPhone::after_the_update().await;
    // The stream says nothing about why it was refused, so that page asks at the second route.
    for path in [EVENTS_ROUTE, DEVICE_ROUTE] {
        phone.is_only_asked_to_sign_in(phone.send(path, None, None).await).await;
    }
    let (_, events) = phone.sign_in().await;
    assert_eq!(phone.send(&events, None, None).await.status(), 200);
}

#[tokio::test]
async fn a_device_of_an_earlier_version_goes_on_when_an_upload_comes_first() {
    let phone = EarlierPhone::after_the_update().await;
    let upload = crate::web_server::UPLOAD_ROUTE;
    let file = || Some(("application/octet-stream", "a photo".to_string()));
    phone.is_only_asked_to_sign_in(phone.send(upload, None, file()).await).await;
    let (session, _) = phone.sign_in().await;
    assert_eq!(phone.send(upload, Some(&session), file()).await.status(), 200);
    assert_eq!(*phone.reached.lock().unwrap(), [upload]);
}

#[test]
fn secrets_are_compared_with_every_stored_one_and_only_in_constant_time() {
    let secrets = [token::<32>(), token::<32>(), token::<32>()];
    let hashes = secrets.each_ref().map(|secret| key_hash(secret));
    for (index, secret) in secrets.iter().enumerate() {
        let looked_at = std::cell::Cell::new(0);
        let stored = hashes.iter().map(|hash| {
            looked_at.set(looked_at.get() + 1);
            hash.as_str()
        });
        assert_eq!(position_of_secret(stored, secret), Some(index));
        assert_eq!(looked_at.get(), 3, "a match must not end the search");
    }
    for wrong in ["", &token::<32>(), &hashes[0]] {
        assert_eq!(position_of_secret(hashes.iter().map(String::as_str), wrong), None);
    }

    // How long a comparison takes cannot be tested reliably, so the plain ones are looked for.
    for source in [include_str!("../web_auth.rs"), include_str!("sign_in.rs")] {
        let code = source.split("\nmod tests {").next().unwrap();
        for (number, line) in code.lines().enumerate() {
            let compares = line.contains("==") || line.contains("!=");
            assert!(!(compares && line.contains("hash")), "line {}: {line}", number + 1);
        }
    }
}

#[tokio::test]
async fn spoofed_x_forwarded_for_from_loopback_never_bypasses_pairing_lockout_or_direct_sign_in_checks() {
    let dir = tempfile::tempdir().unwrap();
    let auth = DeviceAuth::beside_config(&dir.path().join("config.json"), || {});
    let router = axum::Router::new()
        .route("/api/cmd/{name}", axum::routing::post(|| async { "cmd" }))
        .fallback(|| async { "page" })
        .layer(axum::middleware::from_fn_with_state(Arc::clone(&auth), guard));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    auth.serve_at(port, true);
    tokio::spawn(async move {
        let _ = axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).await;
    });
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();

    // 1. With trust_proxy false (default), spoofing X-Forwarded-For on loopback does not escape lockout.
    let code = auth.new_code(now_secs()).unwrap().code;
    let wrong = if code == "000000" { "000001" } else { "000000" };
    for n in 0..=ADDRESS_FREE_TRIES {
        let resp = client
            .post(format!("{base}{PAIR_ROUTE}"))
            .header("origin", &base)
            .header("x-forwarded-for", format!("198.51.100.{}", 10 + n))
            .json(&json!({ "code": wrong }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 403);
    }
    let locked = client
        .post(format!("{base}{PAIR_ROUTE}"))
        .header("origin", &base)
        .header("x-forwarded-for", "198.51.100.99")
        .json(&json!({ "code": code }))
        .send()
        .await
        .unwrap();
    assert_eq!(locked.status(), 429);

    // 2. With trust_proxy true, a trusted local forwarder isolates pairing lockouts per client IP,
    // while direct-door sign-in still checks the raw socket peer so a local process cannot spoof a
    // remote IP to recover a lost key.
    auth.set_trust_proxy(true);
    let fresh = auth.new_code(now_secs()).unwrap().code;
    let paired = client
        .post(format!("{base}{PAIR_ROUTE}"))
        .header("origin", &base)
        .header("x-forwarded-for", "192.0.2.77")
        .json(&json!({ "code": fresh, "name": "Phone" }))
        .send()
        .await
        .unwrap();
    assert_eq!(paired.status(), 200);

    let device_cookie = paired.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let key = new_key();
    async fn finish(
        client: &reqwest::Client,
        base: &str,
        device_cookie: &str,
        key: &EcdsaKeyPair,
        cookies: &str,
    ) -> Result<String, reqwest::StatusCode> {
        let post = |path: String, cookie: String, body: serde_json::Value| {
            client
                .post(format!("{base}{path}"))
                .header("origin", base)
                .header("cookie", cookie)
                .header("x-forwarded-for", "192.0.2.77")
                .json(&body)
                .send()
        };
        let asked: serde_json::Value = post(CHALLENGE_ROUTE.into(), device_cookie.into(), json!({}))
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let signed = sign(key, base, asked["challenge"].as_str().unwrap());
        let resp = post(
            SIGN_IN_ROUTE.into(),
            device_cookie.into(),
            json!({ "challenge": signed.challenge, "publicKey": signed.public_key, "signature": signed.signature }),
        )
        .await
        .unwrap();
        if resp.status() != 200 {
            return Err(resp.status());
        }
        let next: serde_json::Value = resp.json().await.unwrap();
        let path = format!("{RETURN_ROUTE}{}", next["returnPath"].as_str().unwrap());
        let done = post(path, cookies.into(), json!({ "ticket": next["ticket"] }))
            .await
            .unwrap();
        let return_cookie = done
            .headers()
            .get_all("set-cookie")
            .iter()
            .nth(1)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.split(';').next().unwrap().to_string())
            .unwrap_or_default();
        Ok(return_cookie)
    }
    let returned = finish(&client, &base, &device_cookie, &key, &device_cookie).await.unwrap();
    let both = format!("{device_cookie}; {returned}");
    let _ = finish(&client, &base, &device_cookie, &key, &both).await.unwrap();
    // Age the door past FORGOTTEN_AFTER_SECS, then try replacing the key from loopback with a
    // spoofed remote X-Forwarded-For: sign-in must still see the local socket peer and refuse (401).
    auth.state().devices[0].doors[0].used_secs = now_secs().saturating_sub(30 * DAY);
    let replacement = new_key();
    assert_eq!(
        finish(&client, &base, &device_cookie, &replacement, &both).await,
        Err(reqwest::StatusCode::UNAUTHORIZED)
    );
}
