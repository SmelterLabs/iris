//! Import sign-ins: copy cookies from the user's own browser into the Browser tab's cookie
//! store, site by site.
//!
//! Two routes, and no third:
//!
//! - **Chromium browsers are asked.** The user switches on the browser's own "Allow remote
//!   debugging" setting. Iris reads the address the browser then publishes in the
//!   `DevToolsActivePort` file of its data folder, makes one connection, checks that the
//!   program at its other end is that browser or at least runs under the user's own account,
//!   and sends one `Storage.getCookies` call. The browser decides whether to prompt before answering.
//! - **Firefox's cookie file is read.** It is an unencrypted SQLite file. It is opened
//!   read-only and never copied, and only when a consistent read is possible.
//!
//! Rules a change must keep:
//!
//! - **Never decrypt another program's storage.** Chromium browsers encrypt their cookie
//!   files with a key bound to the browser itself. Nothing here opens those files, reads the
//!   browser's key, or calls an operating system decryption function, and no route may be
//!   added that does.
//! - **The debugging switch belongs to the user.** Iris never turns it on, never starts the
//!   user's browser, never passes it a flag, and connects once per import.
//! - **Cookies stay in memory, and only until they are written.** What was read is held in
//!   [`ImportState`] between the site list and the write, is filtered to the chosen sites
//!   before anything is written, and is dropped after the write, on cancel, when a newer
//!   read starts, and after [`HOLD_LIMIT`]. Nothing is written to disk but the pane's own
//!   cookie store, through [`crate::browser::set_cookies_each`].
//! - **A cookie value never leaves this module** except into the pane's cookie store: not to
//!   the interface (it gets site names and counts), not into an error, not into a log line.
//!   [`ImportedCookie`]'s `Debug` output leaves the value out for that reason.

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::webview::cookie::{time::OffsetDateTime, SameSite};
use tauri::AppHandle;
use tokio_util::sync::CancellationToken;

/// How long the browser's consent prompt may stay unanswered.
pub const CONSENT_WAIT: Duration = Duration::from_secs(120);
/// How long cookies that were read are kept while the user chooses sites.
pub const HOLD_LIMIT: Duration = Duration::from_secs(600);
/// How long the browser may take to accept the network connection itself.
const CONNECT_WAIT: Duration = Duration::from_secs(5);
/// Largest reply accepted from the browser. A profile with thousands of cookies stays far below.
const MAX_REPLY_BYTES: usize = 256 << 20;

// --- Errors ---------------------------------------------------------------------------------

/// Why an import step did not finish. `kind` is for the interface, `message` for the person.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ImportError {
    /// `unavailable`, `unknown_source`, `not_running`, `debugging_off`, `declined`,
    /// `timed_out`, `no_cookies`, `unreadable`, `cancelled`, `busy`, `expired`,
    /// `nothing_selected` or `write_failed`.
    pub kind: &'static str,
    pub message: String,
}

impl ImportError {
    fn new(kind: &'static str, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    fn unavailable() -> Self {
        Self::new(
            "unavailable",
            unavailable_reason().unwrap_or_else(|| "Importing sign-ins is not available.".to_string()),
        )
    }

    fn not_running(name: &str) -> Self {
        Self::new(
            "not_running",
            format!("{name} is not running. Start it, switch on its remote debugging setting, and try again."),
        )
    }

    fn debugging_off(name: &str, address: &str) -> Self {
        Self::new(
            "debugging_off",
            format!(
                "{name} is not accepting a debugging connection. In {name}, open {address} and \
                 switch on \"Allow remote debugging for this browser instance\", then try again. \
                 Iris does not switch it on for you."
            ),
        )
    }

    fn declined(name: &str) -> Self {
        Self::new(
            "declined",
            format!(
                "{name} refused the connection: its \"Allow remote debugging?\" prompt was \
                 declined or closed. Nothing was read."
            ),
        )
    }

    fn timed_out(name: &str) -> Self {
        Self::new(
            "timed_out",
            format!(
                "{name} did not answer in time. Its \"Allow remote debugging?\" prompt has to be \
                 accepted within two minutes. Nothing was read."
            ),
        )
    }

    fn no_cookies(name: &str) -> Self {
        Self::new("no_cookies", format!("{name} has no cookies that can be imported."))
    }

    fn unreadable(name: &str, why: &str) -> Self {
        Self::new("unreadable", format!("The cookies of {name} could not be read: {why}"))
    }

    fn not_the_browser(name: &str) -> Self {
        Self::unreadable(
            name,
            &format!(
                "the program that answers at its debugging address could not be confirmed to be \
                 {name} or to run under your Windows account, so it was not asked. Close {name} \
                 completely, start it again, switch on its remote debugging setting, and try again."
            ),
        )
    }

    fn cancelled() -> Self {
        Self::new("cancelled", "The import was cancelled. Nothing was read.")
    }
}

/// Why this build cannot import, or `None` where it can.
pub fn unavailable_reason() -> Option<String> {
    if cfg!(windows) {
        None
    } else {
        Some(
            "Importing sign-ins is available in Iris for Windows. It is not available on macOS \
             and Linux yet."
                .to_string(),
        )
    }
}

// --- Cookies --------------------------------------------------------------------------------

/// One cookie as read from the other browser. Lives in memory only.
#[derive(Clone, PartialEq)]
pub struct ImportedCookie {
    pub name: String,
    pub value: String,
    /// The cookie's domain as the browser reports it: with a leading dot when the cookie is
    /// also sent to subdomains, without one when it belongs to that one host.
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub same_site: Option<SameSite>,
    /// Seconds since 1970, or `None` for a cookie that lasts until the browser closes.
    pub expires: Option<i64>,
}

/// The value is left out: a cookie that ends up in a log line or an error must not carry it.
impl std::fmt::Debug for ImportedCookie {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ImportedCookie")
            .field("name", &self.name)
            .field("value", &format_args!("<{} bytes>", self.value.len()))
            .field("domain", &self.domain)
            .field("path", &self.path)
            .field("session", &self.expires.is_none())
            .finish()
    }
}

impl ImportedCookie {
    /// Whether the engine can take this cookie at all at `now` (seconds since 1970).
    fn usable(&self, now: i64) -> bool {
        !self.name.trim().is_empty()
            && scope_of(&self.domain).is_some()
            && self.expires.map(|at| at > now).unwrap_or(true)
    }
}

/// The host of a cookie domain for grouping into sites: lower case, without the dots around it.
fn host_of(domain: &str) -> String {
    domain.trim().trim_start_matches('.').trim_end_matches('.').to_ascii_lowercase()
}

/// The exact scope of a cookie domain: whether the cookie is also sent to subdomains (a
/// leading dot), and its host. `None` for a domain the import does not write: an empty one,
/// and a host with a trailing dot. Browsers treat `portal.example.com.` and
/// `portal.example.com` as two hosts, and a cookie of the first must not end up on the
/// second, so it is left out rather than rewritten.
fn scope_of(domain: &str) -> Option<(bool, String)> {
    let text = domain.trim().to_ascii_lowercase();
    let (wide, host) = match text.strip_prefix('.') {
        Some(rest) => (true, rest),
        None => (false, text.as_str()),
    };
    if host.is_empty() || host.starts_with('.') || host.ends_with('.') {
        return None;
    }
    Some((wide, host.to_string()))
}

/// The site a cookie domain belongs to: the registrable domain under the public suffix list
/// (`accounts.example.co.uk` and `.example.co.uk` are both `example.co.uk`). A host without
/// one (an IP address, a single-label name) is its own site.
pub fn site_of(domain: &str) -> String {
    let host = host_of(domain);
    if host.parse::<IpAddr>().is_ok() || host.starts_with('[') {
        return host;
    }
    match psl::domain_str(&host) {
        Some(site) => site.to_string(),
        None => host,
    }
}

fn now_seconds() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

// --- Sites and labels -----------------------------------------------------------------------

/// Why a site is listed first: importing its sign-in deserves a second look.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SiteLabel {
    Banking,
    Email,
    SignIn,
}

/// Decides a site's label. The lists hold sites (registrable domains), lower case.
#[derive(Debug, Clone, Copy)]
pub struct Classifier<'a> {
    pub banking: &'a [&'a str],
    /// Words that mark a bank when they appear in the name part of a site.
    pub banking_words: &'a [&'a str],
    pub email: &'a [&'a str],
    pub sign_in: &'a [&'a str],
}

const BANKING_SITES: &[&str] = &[
    "ally.com", "americanexpress.com", "anz.com", "bankofamerica.com", "barclays.co.uk",
    "bmo.com", "capitalone.com", "chase.com", "chime.com", "cibc.com", "citi.com",
    "citibank.com", "coinbase.com", "commbank.com.au", "discover.com", "etrade.com",
    "fidelity.com", "hsbc.co.uk", "hsbc.com", "ing.com", "lloydsbank.com", "monzo.com",
    "nab.com.au", "natwest.com", "navyfederal.org", "paypal.com", "pnc.com", "rbc.com",
    "revolut.com", "robinhood.com", "royalbank.com", "santander.co.uk", "schwab.com",
    "scotiabank.com", "sofi.com", "stripe.com", "td.com", "truist.com", "usaa.com",
    "usbank.com", "vanguard.com", "venmo.com", "wellsfargo.com", "westpac.com.au", "wise.com",
];
const BANKING_WORDS: &[&str] =
    &["bank", "banque", "banco", "creditunion", "credit-union", "sparkasse"];
const EMAIL_SITES: &[&str] = &[
    "aol.com", "fastmail.com", "gmail.com", "gmx.com", "gmx.net", "hey.com", "hotmail.com",
    "icloud.com", "mail.com", "office.com", "office365.com", "outlook.com", "proton.me",
    "protonmail.com", "tuta.com", "tutanota.com", "yahoo.com", "yandex.com", "zoho.com",
];
const SIGN_IN_SITES: &[&str] = &[
    "apple.com", "auth0.com", "duosecurity.com", "facebook.com", "github.com", "google.com",
    "id.me", "live.com", "login.gov", "microsoft.com", "microsoftonline.com", "okta.com",
    "onelogin.com", "pingidentity.com", "pingone.com",
];

impl Classifier<'static> {
    /// The lists Iris ships: well-known banks and payment services, mail services, and
    /// services other sites sign in with.
    pub fn built_in() -> Self {
        Classifier {
            banking: BANKING_SITES,
            banking_words: BANKING_WORDS,
            email: EMAIL_SITES,
            sign_in: SIGN_IN_SITES,
        }
    }
}

impl Classifier<'_> {
    pub fn label(&self, site: &str) -> Option<SiteLabel> {
        let name = site.split('.').next().unwrap_or_default();
        if self.banking.contains(&site) || self.banking_words.iter().any(|word| name.contains(word)) {
            Some(SiteLabel::Banking)
        } else if self.email.contains(&site) {
            Some(SiteLabel::Email)
        } else if self.sign_in.contains(&site) {
            Some(SiteLabel::SignIn)
        } else {
            None
        }
    }
}

/// One row of the site list the user chooses from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SiteEntry {
    pub site: String,
    pub label: Option<SiteLabel>,
    /// How many cookies the site has.
    pub cookies: usize,
}

/// The sites `cookies` belong to: labelled sites first (banking, then mail, then sign-in
/// services), each group in alphabetical order.
pub fn list_sites(cookies: &[ImportedCookie], classifier: &Classifier<'_>) -> Vec<SiteEntry> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for cookie in cookies {
        *counts.entry(site_of(&cookie.domain)).or_default() += 1;
    }
    let mut sites: Vec<SiteEntry> = counts
        .into_iter()
        .map(|(site, cookies)| SiteEntry { label: classifier.label(&site), site, cookies })
        .collect();
    // `None` sorts before `Some`, so the order of labelled-first is spelled out. The sort is
    // stable and the map was in alphabetical order.
    sites.sort_by_key(|entry| match entry.label {
        Some(label) => (0, Some(label)),
        None => (1, None),
    });
    sites
}

/// Keep the cookies of the chosen sites and drop every other one. This runs before anything
/// is handed to the engine.
pub fn filter_to_sites(cookies: Vec<ImportedCookie>, chosen: &HashSet<String>) -> Vec<ImportedCookie> {
    cookies
        .into_iter()
        .filter(|cookie| chosen.contains(&site_of(&cookie.domain)))
        .collect()
}

// --- Sources --------------------------------------------------------------------------------

/// How a browser's cookies are reached.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SourceKind {
    Chromium,
    Firefox,
}

/// A browser found on this computer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub id: String,
    pub name: String,
    pub kind: SourceKind,
    /// For a Chromium browser, the address of the page that holds its debugging switch.
    pub debugging_address: Option<String>,
    /// The browser's data folder (Chromium) or its cookie file (Firefox). Not sent to the
    /// interface.
    #[serde(skip)]
    location: PathBuf,
}

/// The folders browsers keep their data under.
#[derive(Debug, Clone, Default)]
pub struct Roots {
    /// Machine-local application data (`%LOCALAPPDATA%`).
    pub local: Option<PathBuf>,
    /// Roaming application data (`%APPDATA%`).
    pub roaming: Option<PathBuf>,
}

impl Roots {
    pub fn from_environment() -> Self {
        let folder = |name: &str| {
            std::env::var_os(name)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        };
        Self { local: folder("LOCALAPPDATA"), roaming: folder("APPDATA") }
    }
}

struct ChromiumBrowser {
    id: &'static str,
    name: &'static str,
    /// Whether the data folder is below the roaming root instead of the local one.
    roaming: bool,
    folder: &'static [&'static str],
    scheme: &'static str,
}

const CHROMIUM_BROWSERS: &[ChromiumBrowser] = &[
    ChromiumBrowser {
        id: "chrome",
        name: "Google Chrome",
        roaming: false,
        folder: &["Google", "Chrome", "User Data"],
        scheme: "chrome",
    },
    ChromiumBrowser {
        id: "edge",
        name: "Microsoft Edge",
        roaming: false,
        folder: &["Microsoft", "Edge", "User Data"],
        scheme: "edge",
    },
    ChromiumBrowser {
        id: "brave",
        name: "Brave",
        roaming: false,
        folder: &["BraveSoftware", "Brave-Browser", "User Data"],
        scheme: "brave",
    },
    ChromiumBrowser {
        id: "vivaldi",
        name: "Vivaldi",
        roaming: false,
        folder: &["Vivaldi", "User Data"],
        scheme: "vivaldi",
    },
    ChromiumBrowser {
        id: "opera",
        name: "Opera",
        roaming: true,
        folder: &["Opera Software", "Opera Stable"],
        scheme: "opera",
    },
    ChromiumBrowser {
        id: "chromium",
        name: "Chromium",
        roaming: false,
        folder: &["Chromium", "User Data"],
        scheme: "chrome",
    },
];

/// One profile listed in Firefox's `profiles.ini`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirefoxProfile {
    pub name: String,
    pub path: String,
    pub relative: bool,
}

/// Read the `[Profile…]` sections of a `profiles.ini`.
pub fn parse_firefox_profiles(ini: &str) -> Vec<FirefoxProfile> {
    let mut profiles = Vec::new();
    let mut current: Option<FirefoxProfile> = None;
    let finish = |profile: Option<FirefoxProfile>, profiles: &mut Vec<FirefoxProfile>| {
        if let Some(profile) = profile.filter(|profile| !profile.path.is_empty()) {
            profiles.push(profile);
        }
    };
    for line in ini.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            finish(current.take(), &mut profiles);
            if line.to_ascii_lowercase().starts_with("[profile") {
                current = Some(FirefoxProfile { name: String::new(), path: String::new(), relative: true });
            }
            continue;
        }
        let (Some(profile), Some((key, value))) = (current.as_mut(), line.split_once('=')) else {
            continue;
        };
        match key.trim().to_ascii_lowercase().as_str() {
            "name" => profile.name = value.trim().to_string(),
            "path" => profile.path = value.trim().to_string(),
            "isrelative" => profile.relative = value.trim() != "0",
            _ => {}
        }
    }
    finish(current.take(), &mut profiles);
    profiles
}

const FIREFOX_COOKIE_FILE: &str = "cookies.sqlite";

/// The id of a Firefox profile as the interface sees it. It is the same for the same cookie
/// file every time and says nothing about where the file is: a read finds the profile again
/// by detecting and comparing ids.
fn firefox_source_id(cookie_file: &Path) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(cookie_file.to_string_lossy().as_bytes());
    let short: String = digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
    format!("firefox-{short}")
}

fn firefox_sources(roaming: &Path) -> Vec<Source> {
    let root = roaming.join("Mozilla").join("Firefox");
    let Ok(ini) = std::fs::read_to_string(root.join("profiles.ini")) else {
        return Vec::new();
    };
    let found: Vec<(FirefoxProfile, PathBuf)> = parse_firefox_profiles(&ini)
        .into_iter()
        .filter_map(|profile| {
            let folder = if profile.relative {
                profile.path.split(['/', '\\']).fold(root.clone(), |dir, part| dir.join(part))
            } else {
                PathBuf::from(&profile.path)
            };
            let file = folder.join(FIREFOX_COOKIE_FILE);
            file.is_file().then_some((profile, file))
        })
        .collect();
    let several = found.len() > 1;
    found
        .into_iter()
        .map(|(profile, file)| Source {
            id: firefox_source_id(&file),
            name: if several && !profile.name.is_empty() {
                format!("Firefox ({})", profile.name)
            } else {
                "Firefox".to_string()
            },
            kind: SourceKind::Firefox,
            debugging_address: None,
            location: file,
        })
        .collect()
}

/// The browsers installed below `roots`: Chromium browsers by their data folder, Firefox by
/// each profile that has a cookie file.
pub fn detect_sources(roots: &Roots) -> Vec<Source> {
    let mut sources = Vec::new();
    for browser in CHROMIUM_BROWSERS {
        let root = if browser.roaming { &roots.roaming } else { &roots.local };
        let Some(root) = root else { continue };
        let folder = browser.folder.iter().fold(root.clone(), |dir, part| dir.join(part));
        if folder.is_dir() {
            sources.push(Source {
                id: browser.id.to_string(),
                name: browser.name.to_string(),
                kind: SourceKind::Chromium,
                debugging_address: Some(format!("{}://inspect/#remote-debugging", browser.scheme)),
                location: folder,
            });
        }
    }
    if let Some(roaming) = &roots.roaming {
        sources.extend(firefox_sources(roaming));
    }
    sources
}

// --- Chromium route: ask the browser --------------------------------------------------------

/// File a Chromium browser writes into its data folder while it accepts debugging
/// connections: the port on the first line, the path of the browser endpoint on the second.
const ACTIVE_PORT_FILE: &str = "DevToolsActivePort";
/// File a Chromium browser holds in its data folder for as long as it runs (Windows).
const RUNNING_FILE: &str = "lockfile";
const BROWSER_ENDPOINT_PREFIX: &str = "/devtools/browser/";

/// The port and endpoint path from a `DevToolsActivePort` file, or `None` when the file does
/// not look like one. The path is used in a request, so nothing unexpected is let through.
pub fn parse_active_port(text: &str) -> Option<(u16, String)> {
    let mut lines = text.lines().map(str::trim);
    let port: u16 = lines.next()?.parse().ok().filter(|port| *port != 0)?;
    let path = lines.next()?;
    let id = path.strip_prefix(BROWSER_ENDPOINT_PREFIX)?;
    let plain = !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    plain.then(|| (port, path.to_string()))
}

#[derive(Deserialize)]
struct CdpReply {
    id: Option<u64>,
    result: Option<CdpCookies>,
    error: Option<serde_json::Value>,
}

#[derive(Deserialize)]
struct CdpCookies {
    /// Missing in the result of any other call.
    cookies: Option<Vec<CdpCookie>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CdpCookie {
    name: String,
    value: String,
    domain: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    expires: f64,
    #[serde(default)]
    http_only: bool,
    #[serde(default)]
    secure: bool,
    #[serde(default)]
    session: bool,
    same_site: Option<String>,
    /// Present on a cookie that exists only inside another site's frame.
    partition_key: Option<serde_json::Value>,
    /// Present, true or false, on a cookie whose partition the browser cannot spell out.
    /// Such a cookie is partitioned too, whatever the value says.
    partition_key_opaque: Option<serde_json::Value>,
}

/// The one request Iris sends.
const GET_COOKIES_ID: u64 = 1;
const GET_COOKIES_REQUEST: &str = r#"{"id":1,"method":"Storage.getCookies"}"#;

/// What one message from the browser means.
enum CdpMessage {
    /// Something else the browser sent (an event); keep waiting.
    Other,
    /// The answer: the cookies, and how many were left out as partitioned.
    Cookies(Vec<ImportedCookie>, usize),
    /// The browser refused the call.
    Refused,
}

/// Read one message. A parse failure says nothing about the content: the text holds cookie
/// values.
fn parse_cdp_message(text: &str) -> Result<CdpMessage, ()> {
    let reply: CdpReply = serde_json::from_str(text).map_err(|_| ())?;
    if reply.id != Some(GET_COOKIES_ID) {
        return Ok(CdpMessage::Other);
    }
    if reply.error.is_some() {
        return Ok(CdpMessage::Refused);
    }
    let found = reply.result.and_then(|result| result.cookies).ok_or(())?;
    let total = found.len();
    let cookies: Vec<ImportedCookie> = found
        .into_iter()
        .filter(|cookie| cookie.partition_key.is_none() && cookie.partition_key_opaque.is_none())
        .map(|cookie| ImportedCookie {
            expires: (!cookie.session && cookie.expires > 0.0).then_some(cookie.expires as i64),
            same_site: match cookie.same_site.as_deref() {
                Some("Strict") => Some(SameSite::Strict),
                Some("Lax") => Some(SameSite::Lax),
                Some("None") => Some(SameSite::None),
                _ => None,
            },
            name: cookie.name,
            value: cookie.value,
            domain: cookie.domain,
            path: if cookie.path.is_empty() { "/".to_string() } else { cookie.path },
            secure: cookie.secure,
            http_only: cookie.http_only,
        })
        .collect();
    let partitioned = total - cookies.len();
    Ok(CdpMessage::Cookies(cookies, partitioned))
}

/// How the one connection ended without cookies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FetchFailure {
    /// Nothing listens on the port.
    NoListener,
    /// The browser took the connection and then refused or dropped it.
    Refused,
    /// The browser did not answer within the wait.
    TimedOut,
    /// The browser answered with something that is not a cookie list.
    Garbled,
    /// Something listens on the port, and it is not known to be the user's browser.
    NotTheBrowser,
}

/// Who serves a connection to a port of this computer, from the operating system's table of
/// connections, and what is known about that process.
#[cfg(windows)]
mod port_owner {
    use std::ffi::c_void;
    use std::net::{Ipv4Addr, SocketAddrV4};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::path::Path;

    const AF_INET: u32 = 2;
    const TCP_TABLE_OWNER_MODULE_ALL: i32 = 8;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    pub const STATE_LISTEN: u32 = 2;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const TOKEN_QUERY: u32 = 0x8;
    const TOKEN_USER: i32 = 1;
    const FILE_READ_ATTRIBUTES: u32 = 0x80;
    const FILE_PROCESS_IDS_USING_FILE_INFORMATION: i32 = 47;

    #[link(name = "iphlpapi")]
    extern "system" {
        fn GetExtendedTcpTable(
            table: *mut c_void,
            size: *mut u32,
            sorted: i32,
            family: u32,
            class: i32,
            reserved: u32,
        ) -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> RawHandle;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
        fn GetProcessTimes(
            process: RawHandle,
            created: *mut [u32; 2],
            exited: *mut [u32; 2],
            kernel: *mut [u32; 2],
            user: *mut [u32; 2],
        ) -> i32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(process: RawHandle, access: u32, token: *mut RawHandle) -> i32;
        fn GetTokenInformation(
            token: RawHandle,
            class: i32,
            information: *mut c_void,
            length: u32,
            needed: *mut u32,
        ) -> i32;
        fn EqualSid(one: *const c_void, other: *const c_void) -> i32;
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationFile(
            file: RawHandle,
            status: *mut [usize; 2],
            information: *mut c_void,
            length: u32,
            class: i32,
        ) -> i32;
    }

    /// One line of the table (`MIB_TCPROW_OWNER_MODULE`). Addresses and ports are in network
    /// byte order.
    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct Row {
        pub state: u32,
        pub local_ip: u32,
        pub local_port: u32,
        pub remote_ip: u32,
        pub remote_port: u32,
        /// The process that opened the socket. It may be gone, and its number in use again.
        pub pid: u32,
        /// When the socket was bound, in the system's 100-nanosecond steps since 1601.
        pub since: i64,
        pub module: [u64; 16],
    }

    impl Row {
        fn local(&self) -> SocketAddrV4 {
            address(self.local_ip, self.local_port)
        }

        fn remote(&self) -> SocketAddrV4 {
            address(self.remote_ip, self.remote_port)
        }
    }

    fn address(ip: u32, port: u32) -> SocketAddrV4 {
        SocketAddrV4::new(Ipv4Addr::from(ip.to_ne_bytes()), u16::from_be(port as u16))
    }

    /// Every IPv4 TCP connection and listening socket of this computer.
    pub fn table() -> Option<Vec<Row>> {
        let mut buffer = vec![0u64; 8192];
        // The table can grow between two calls, so the size that was asked for may not do.
        for _ in 0..8 {
            let mut size = u32::try_from(std::mem::size_of_val(buffer.as_slice())).ok()?;
            // SAFETY: `buffer` is writable and `size` is its length in bytes.
            let status = unsafe {
                GetExtendedTcpTable(buffer.as_mut_ptr().cast(), &mut size, 0, AF_INET, TCP_TABLE_OWNER_MODULE_ALL, 0)
            };
            match status {
                0 => {
                    // The number of lines, then the lines at the next multiple of eight bytes.
                    let (head, lines) = buffer.split_first()?;
                    let count = (*head as u32) as usize;
                    let room = std::mem::size_of_val(lines) / std::mem::size_of::<Row>();
                    // SAFETY: a `Row` is plain numbers aligned to eight bytes, as `lines` is,
                    // and `count` is kept to what `lines` has room for.
                    let rows = unsafe { std::slice::from_raw_parts(lines.as_ptr().cast::<Row>(), count.min(room)) };
                    return Some(rows.to_vec());
                }
                ERROR_INSUFFICIENT_BUFFER => buffer = vec![0u64; size as usize / 8 + 1024],
                _ => return None,
            }
        }
        None
    }

    /// The process that serves the connection from `client` to `server`, and since when it
    /// has listened there. `None` unless the same process holds both this very connection and
    /// a listening socket for it: a listener alone may not be the one that took the connection.
    pub fn server_of(rows: &[Row], server: SocketAddrV4, client: SocketAddrV4) -> Option<(u32, i64)> {
        let pid = rows.iter().find(|row| row.local() == server && row.remote() == client)?.pid;
        let since = rows
            .iter()
            .filter(|row| row.state == STATE_LISTEN && row.pid == pid && row.local().port() == server.port())
            .filter(|row| [*server.ip(), Ipv4Addr::UNSPECIFIED].contains(row.local().ip()))
            .map(|row| row.since)
            .min()?;
        Some((pid, since))
    }

    /// Whether process `pid` runs under the user account Iris runs under and was already
    /// running at `since`. The table keeps the number of a process that is gone, and a socket
    /// can outlive the process that opened it: a process younger than the socket only got the
    /// number later and says nothing about who listens.
    pub fn runs_as_this_user(pid: u32, since: i64) -> bool {
        // SAFETY: the call takes no pointer. A handle it returns is owned here alone.
        let process = unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle == 0 {
                return false;
            }
            OwnedHandle::from_raw_handle(handle as RawHandle)
        };
        if !started(process.as_raw_handle()).is_some_and(|at| at <= since) {
            return false;
        }
        // SAFETY: the call has no conditions. What it returns needs no closing.
        let this = unsafe { GetCurrentProcess() };
        match (token_user(process.as_raw_handle()), token_user(this)) {
            // SAFETY: each buffer begins with a pointer to the account's identifier, which is
            // in the same buffer, and both buffers are alive.
            (Some(one), Some(other)) => unsafe {
                EqualSid(*one.as_ptr().cast::<*const c_void>(), *other.as_ptr().cast::<*const c_void>()) != 0
            },
            _ => false,
        }
    }

    /// When a process was started, in the same steps as [`Row::since`].
    fn started(process: RawHandle) -> Option<i64> {
        let (mut created, mut exited, mut kernel, mut user) = ([0u32; 2], [0u32; 2], [0u32; 2], [0u32; 2]);
        // SAFETY: every pointer is to a writable value of the size of a `FILETIME`.
        let read = unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) };
        (read != 0).then(|| (i64::from(created[1]) << 32) | i64::from(created[0]))
    }

    /// The account a process runs under: a `TOKEN_USER`, with the identifier it points to
    /// behind it. On the heap, so the pointer stays right when the result is moved.
    fn token_user(process: RawHandle) -> Option<Vec<u64>> {
        let mut token: RawHandle = std::ptr::null_mut();
        // SAFETY: `token` is writable. A handle written to it is owned here alone.
        let token = unsafe {
            if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
                return None;
            }
            OwnedHandle::from_raw_handle(token)
        };
        // Room for more than the longest identifier there is (68 bytes).
        let mut buffer = vec![0u64; 32];
        let mut needed = 0;
        let length = std::mem::size_of_val(buffer.as_slice()) as u32;
        // SAFETY: `buffer` is writable and `length` is its length in bytes.
        let read = unsafe {
            GetTokenInformation(token.as_raw_handle(), TOKEN_USER, buffer.as_mut_ptr().cast(), length, &mut needed)
        };
        (read != 0).then_some(buffer)
    }

    /// Whether process `pid` has `file` open. The file system answers this, so it needs no
    /// access to the process: it can be told of one that runs as administrator too. Looking
    /// opens the file for its attributes only, which works although its holder shares it with
    /// nobody, and does not count as having it open.
    pub fn has_open(pid: u32, file: &Path) -> bool {
        let Ok(file) = std::fs::OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES).open(file) else {
            return false;
        };
        // The number of processes, then the number of each, all as wide as a pointer.
        let mut buffer = vec![0usize; 1024];
        let mut status = [0usize; 2];
        let length = std::mem::size_of_val(buffer.as_slice()) as u32;
        // SAFETY: `file` is open during the call, `status` has the size of an
        // `IO_STATUS_BLOCK`, and `buffer` is writable and `length` is its length in bytes.
        let read = unsafe {
            NtQueryInformationFile(
                file.as_raw_handle(),
                &mut status,
                buffer.as_mut_ptr().cast(),
                length,
                FILE_PROCESS_IDS_USING_FILE_INFORMATION,
            )
        };
        let count = (buffer[0] as u32) as usize;
        read == 0 && buffer[1..].iter().take(count).any(|holder| *holder == pid as usize)
    }
}

/// Whether process `pid`, which has listened since `since`, is the browser that runs in the
/// data folder `user_data`. Both must hold:
///
/// - It has the browser's lock file open. That takes access to the folder, which another
///   account does not have unless it is an administrator's.
/// - It already listened when the browser published its address. The table of connections can
///   name a process that is gone, whose number the browser got later; a socket that was bound
///   to the port after the browser had let go of it is not the browser's, whatever its number.
///
/// This compares the socket with the port file and not with the start of the process: the
/// browser writes the file right after it begins to listen, while the clock may have been set
/// back since the browser was started.
#[cfg(windows)]
fn is_browser_of(pid: u32, since: i64, user_data: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    /// Two seconds in steps of 100 nanoseconds: the coarsest file time there is.
    const FILE_TIME_STEP: i64 = 20_000_000;
    let published = std::fs::metadata(user_data.join(ACTIVE_PORT_FILE))
        .ok()
        .and_then(|file| i64::try_from(file.last_write_time()).ok());
    published.is_some_and(|at| (1..=at.saturating_add(FILE_TIME_STEP)).contains(&since))
        && port_owner::has_open(pid, &user_data.join(RUNNING_FILE))
}

/// Whether the program at the other end of `stream`, a connection to a port of this
/// computer, is the browser that runs in `user_data` or at least runs under the user account
/// Iris runs under. Every account of a computer shares the same local ports, and the
/// browser's port file can outlive its debugging connection, so another account's program may
/// be what answers. Anything that cannot be found out is a no.
#[cfg(windows)]
fn served_by_the_browser(stream: &tokio::net::TcpStream, user_data: &Path) -> bool {
    served_by_the_browser_with(stream, user_data, port_owner::runs_as_this_user)
}

/// [`served_by_the_browser`] with the check of the account passed in. The account of a
/// browser that runs as administrator cannot be looked up while Iris does not run so itself.
#[cfg(windows)]
fn served_by_the_browser_with(
    stream: &tokio::net::TcpStream,
    user_data: &Path,
    runs_as_this_user: impl FnOnce(u32, i64) -> bool,
) -> bool {
    use std::net::SocketAddr;
    let (Ok(SocketAddr::V4(server)), Ok(SocketAddr::V4(client))) = (stream.peer_addr(), stream.local_addr()) else {
        return false;
    };
    port_owner::table()
        .and_then(|rows| port_owner::server_of(&rows, server, client))
        .is_some_and(|(pid, since)| runs_as_this_user(pid, since) || is_browser_of(pid, since, user_data))
}

/// The import is not offered here ([`unavailable_reason`]), and must not be before this can
/// tell whose program answers. Only the tests' own stand-ins are let through.
#[cfg(not(windows))]
fn served_by_the_browser(_stream: &tokio::net::TcpStream, _user_data: &Path) -> bool {
    cfg!(test)
}

/// Connect once to the browser endpoint on this computer, send one `Storage.getCookies`
/// call and return its answer. The exchange, including any consent prompt, may take `wait`.
/// `trusted` says whether the right program is at the other end. It is asked about the
/// connection itself, before anything is sent on it.
async fn fetch_cookies(
    port: u16,
    path: &str,
    wait: Duration,
    trusted: impl FnOnce(&tokio::net::TcpStream) -> bool,
) -> Result<(Vec<ImportedCookie>, usize), FetchFailure> {
    use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
    use tokio_tungstenite::tungstenite::Message;

    let stream = match tokio::time::timeout(CONNECT_WAIT, tokio::net::TcpStream::connect(("127.0.0.1", port))).await {
        Ok(Ok(stream)) => stream,
        _ => return Err(FetchFailure::NoListener),
    };
    if !trusted(&stream) {
        return Err(FetchFailure::NotTheBrowser);
    }
    let exchange = async {
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_REPLY_BYTES))
            .max_frame_size(Some(MAX_REPLY_BYTES));
        // No `Origin` header is sent: the browser refuses a debugging connection that names one.
        let address = format!("ws://127.0.0.1:{port}{path}");
        let (mut socket, _) = tokio_tungstenite::client_async_with_config(address, stream, Some(config))
            .await
            .map_err(|_| FetchFailure::Refused)?;
        socket
            .send(Message::text(GET_COOKIES_REQUEST))
            .await
            .map_err(|_| FetchFailure::Refused)?;
        let outcome = loop {
            match socket.next().await {
                Some(Ok(Message::Text(text))) => match parse_cdp_message(text.as_str()) {
                    Ok(CdpMessage::Other) => continue,
                    Ok(CdpMessage::Cookies(cookies, partitioned)) => break Ok((cookies, partitioned)),
                    Ok(CdpMessage::Refused) => break Err(FetchFailure::Refused),
                    Err(()) => break Err(FetchFailure::Garbled),
                },
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break Err(FetchFailure::Refused),
                Some(Ok(_)) => continue,
            }
        };
        let _ = socket.close(None).await;
        outcome
    };
    match tokio::time::timeout(wait, exchange).await {
        Ok(outcome) => outcome,
        Err(_) => Err(FetchFailure::TimedOut),
    }
}

/// What a read produced.
#[derive(Debug)]
struct ReadOutcome {
    cookies: Vec<ImportedCookie>,
    /// Cookies left out: partitioned, tied to a browser container, expired or unusable.
    skipped: usize,
}

/// Where a running Chromium browser listens for a debugging connection, from the file it
/// publishes in its data folder.
fn discover_endpoint(user_data: &Path) -> Option<(u16, String)> {
    std::fs::read_to_string(user_data.join(ACTIVE_PORT_FILE)).ok().and_then(|text| parse_active_port(&text))
}

/// Ask the Chromium browser whose data folder is `user_data` for its cookies. Once `stop`
/// has fired the browser is not contacted.
async fn read_chromium(
    source: &Source,
    wait: Duration,
    stop: &CancellationToken,
) -> Result<ReadOutcome, ImportError> {
    read_chromium_with(source, wait, stop, discover_endpoint).await
}

/// [`read_chromium`] with the way the endpoint is found passed in.
async fn read_chromium_with(
    source: &Source,
    wait: Duration,
    stop: &CancellationToken,
    discover: impl FnOnce(&Path) -> Option<(u16, String)>,
) -> Result<ReadOutcome, ImportError> {
    let name = source.name.as_str();
    let address = source.debugging_address.as_deref().unwrap_or("chrome://inspect/#remote-debugging");
    let user_data = &source.location;
    // The lock file exists on Windows only; elsewhere a missing port file is the one signal.
    if cfg!(windows) && !user_data.join(RUNNING_FILE).exists() {
        return Err(ImportError::not_running(name));
    }
    let endpoint = discover(user_data);
    // Looking at the data folder can stall (a slow or busy disk). A cancel that came in
    // meanwhile is seen here, immediately before the one connection would be made: nothing
    // is awaited between this check and the connection attempt.
    if stop.is_cancelled() {
        return Err(ImportError::cancelled());
    }
    let Some((port, path)) = endpoint else {
        return Err(ImportError::debugging_off(name, address));
    };
    match fetch_cookies(port, &path, wait, |stream| served_by_the_browser(stream, user_data)).await {
        Ok((cookies, partitioned)) => Ok(ReadOutcome { cookies, skipped: partitioned }),
        // A port file nothing listens behind is left over from an earlier run of the browser.
        Err(FetchFailure::NoListener) => Err(ImportError::debugging_off(name, address)),
        Err(FetchFailure::Refused) => Err(ImportError::declined(name)),
        Err(FetchFailure::TimedOut) => Err(ImportError::timed_out(name)),
        Err(FetchFailure::Garbled) => {
            Err(ImportError::unreadable(name, "the browser's answer was not a list of cookies."))
        }
        Err(FetchFailure::NotTheBrowser) => Err(ImportError::not_the_browser(name)),
    }
}

// --- Firefox route: read its cookie file ----------------------------------------------------

/// A SQLite address for `path` that can only read. With `immutable` SQLite takes no locks
/// and reads the file as it is on disk, ignoring a write-ahead log beside it.
fn sqlite_read_only_uri(path: &Path, immutable: bool) -> String {
    let mut text = String::new();
    for c in path.to_string_lossy().chars() {
        match c {
            '\\' => text.push('/'),
            '%' => text.push_str("%25"),
            '?' => text.push_str("%3f"),
            '#' => text.push_str("%23"),
            other => text.push(other),
        }
    }
    if text.starts_with("//") {
        // A network share: an empty authority, then the path with both slashes.
        text.insert_str(0, "//");
    } else if !text.starts_with('/') {
        text.insert(0, '/');
    }
    // `readonly_shm`: the shared-memory index of a live database is opened for reading only,
    // so it is never created, emptied or rebuilt by this reader.
    format!("file:{text}?mode=ro{}", if immutable { "&immutable=1" } else { "&readonly_shm=1" })
}

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// Firefox stores the expiry in seconds, newer versions in milliseconds. A value this large
/// in seconds would be thousands of years away.
const EXPIRY_IS_MILLISECONDS_ABOVE: i64 = 100_000_000_000;

fn query_firefox(uri: &str, now: i64) -> rusqlite::Result<(Vec<ImportedCookie>, usize)> {
    use rusqlite::OpenFlags;
    let connection = rusqlite::Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    connection.busy_timeout(Duration::from_millis(1500))?;
    let columns: HashSet<String> = connection
        .prepare("PRAGMA table_info(moz_cookies)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<_, _>>()?;
    let optional = |name: &str, fallback: &str| {
        if columns.contains(name) { name.to_string() } else { fallback.to_string() }
    };
    let sql = format!(
        "SELECT name, value, host, path, expiry, isSecure, isHttpOnly, {}, {} FROM moz_cookies",
        optional("sameSite", "NULL"),
        optional("originAttributes", "''"),
    );
    let mut statement = connection.prepare(&sql)?;
    let mut rows = statement.query([])?;
    let mut cookies = Vec::new();
    let mut skipped = 0;
    while let Some(row) = rows.next()? {
        // A cookie of a container tab, a private window or another site's frame carries
        // origin attributes. The pane has one plain cookie store, so those are left out.
        let attributes: Option<String> = row.get(8)?;
        if attributes.is_some_and(|text| !text.is_empty()) {
            skipped += 1;
            continue;
        }
        let expiry: i64 = row.get::<_, Option<i64>>(4)?.unwrap_or(0);
        let expires = if expiry > EXPIRY_IS_MILLISECONDS_ABOVE { expiry / 1000 } else { expiry };
        let cookie = ImportedCookie {
            name: row.get::<_, Option<String>>(0)?.unwrap_or_default(),
            value: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
            domain: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
            path: row.get::<_, Option<String>>(3)?.filter(|path| !path.is_empty()).unwrap_or_else(|| "/".to_string()),
            secure: row.get::<_, Option<i64>>(5)?.unwrap_or(0) != 0,
            http_only: row.get::<_, Option<i64>>(6)?.unwrap_or(0) != 0,
            same_site: match row.get::<_, Option<i64>>(7)? {
                Some(0) => Some(SameSite::None),
                Some(1) => Some(SameSite::Lax),
                Some(2) => Some(SameSite::Strict),
                _ => None,
            },
            // Firefox keeps only lasting cookies in this file, each with an expiry.
            expires: Some(expires),
        };
        if cookie.usable(now) {
            cookies.push(cookie);
        } else {
            skipped += 1;
        }
    }
    Ok((cookies, skipped))
}

/// Length and last change of a file.
type FileStamp = (u64, Option<std::time::SystemTime>);

/// The stamp of a file, `None` when there is no such file. Only "not found" means absent: a
/// file that cannot be examined is an error, because it may hold changes.
fn file_stamp(path: &Path) -> std::io::Result<Option<FileStamp>> {
    match std::fs::metadata(path) {
        Ok(file) => Ok(Some((file.len(), file.modified().ok()))),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

const FIREFOX_NOT_EXAMINED: &str = "a file beside Firefox's cookie file could not be examined, so it \
     is not known whether Firefox has changes pending. Try again, or close Firefox and try again.";
const FIREFOX_NOT_JOINED: &str = "Firefox is using its cookie file and it could not be read alongside. \
     Try again, or close Firefox and try again.";
const FIREFOX_LEFTOVERS: &str = "Firefox has changes that are not in its cookie file yet. Start Firefox, \
     close it again, and try again.";
const FIREFOX_CHANGED: &str = "Firefox changed its cookie file while it was read. Try again.";
const FIREFOX_STOPPED: &str = "the read was cancelled.";

/// Open a file beside the cookie file for as long as the returned handle lives, so that
/// nobody can delete, rename or replace it meanwhile: on Windows it is opened without
/// sharing deletion, which makes every such attempt fail, the database library's included.
/// Reading and writing by others (Firefox) stays allowed. Elsewhere it is a plain open.
fn hold_in_place(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 0x1;
        const FILE_SHARE_WRITE: u32 = 0x2;
        options.share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE);
    }
    options.open(path)
}

#[cfg(test)]
fn read_firefox_file(file: &Path, now: i64) -> Result<ReadOutcome, String> {
    read_firefox_file_with(file, now, &file_stamp, &|| true)
}

/// Read Firefox's cookie file without copying it and without changing it, and only as one
/// consistent state. A read that could show a cookie Firefox has since deleted or replaced
/// is refused: importing it would put an old sign-in over a current one.
///
/// Which files exist beside the cookie file decides how it is read:
///
/// - **A write-ahead log and a shared-memory index** (Firefox has the file open, or left
///   both behind). The latest changes, deletions included, are in the log. The file is opened
///   as a reader of the live database with the index read-only: it sees the log, and creates,
///   empties and rebuilds nothing. Both files are held in place during the read (see
///   [`hold_in_place`]), so neither can be removed, renamed away or made anew under it, by
///   another program or by the database library. If that fails, the read fails.
/// - **An index without a log, or a log with changes without an index.** The files do not
///   belong together. Opening them would make the database library write beside the cookie
///   file, and the file alone may be out of date, so the read fails.
/// - **Neither** (or an empty log alone). Nobody is writing. The file is read as it is on
///   disk, without locks and without creating anything beside it, and the read fails if the
///   file, a log or an index appeared or changed meanwhile.
///
/// A file that cannot be examined counts as none of these: the read fails. So does an empty
/// cookie file: it holds no cookie, and the database library deletes the log of a database
/// without pages.
///
/// Check `proceed` immediately before opening the database, with adjacent files already held.
fn read_firefox_file_with(
    file: &Path,
    now: i64,
    stamp: &dyn Fn(&Path) -> std::io::Result<Option<FileStamp>>,
    proceed: &dyn Fn() -> bool,
) -> Result<ReadOutcome, String> {
    let look = |path: &Path| stamp(path).map_err(|_| FIREFOX_NOT_EXAMINED.to_string());
    let Some(before) = look(file)? else {
        return Err("its cookie file was not found.".to_string());
    };
    if before.0 == 0 {
        return Err("its cookie file is empty.".to_string());
    }
    let log = sibling(file, "-wal");
    let index = sibling(file, "-shm");
    let log_before = look(&log)?;
    match (log_before, look(&index)?) {
        (Some(_), Some(_)) => {
            // Held in place, the two files cannot be deleted, renamed or created anew during
            // the read.
            let _held = (
                hold_in_place(&log).map_err(|_| FIREFOX_NOT_JOINED.to_string())?,
                hold_in_place(&index).map_err(|_| FIREFOX_NOT_JOINED.to_string())?,
            );
            if !proceed() {
                return Err(FIREFOX_STOPPED.to_string());
            }
            let (cookies, skipped) = query_firefox(&sqlite_read_only_uri(file, false), now)
                .map_err(|_| FIREFOX_NOT_JOINED.to_string())?;
            Ok(ReadOutcome { cookies, skipped })
        }
        (None, Some(_)) => Err(FIREFOX_LEFTOVERS.to_string()),
        (Some((length, _)), None) if length > 0 => Err(FIREFOX_LEFTOVERS.to_string()),
        (_, None) => {
            if !proceed() {
                return Err(FIREFOX_STOPPED.to_string());
            }
            // The error text of the database library names the file at most, never its content.
            let (cookies, skipped) = query_firefox(&sqlite_read_only_uri(file, true), now)
                .map_err(|_| "its cookie file could not be opened. Close Firefox and try again.".to_string())?;
            // Every one of these must be seen again, and seen unchanged.
            if look(&index)?.is_some() || look(&log)? != log_before || look(file)? != Some(before) {
                return Err(FIREFOX_CHANGED.to_string());
            }
            Ok(ReadOutcome { cookies, skipped })
        }
    }
}

/// Read the cookie file of a Firefox profile off the async thread. Once `stop` has fired
/// the database is not opened: the work may have waited in a queue before it ran.
async fn read_firefox(source: &Source, stop: &CancellationToken) -> Result<ReadOutcome, ImportError> {
    let file = source.location.clone();
    let name = source.name.clone();
    let now = now_seconds();
    let stopped = stop.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        read_firefox_file_with(&file, now, &file_stamp, &|| !stopped.is_cancelled())
    })
    .await
    .map_err(|_| "the read was interrupted.".to_string())
    .and_then(|outcome| outcome);
    if stop.is_cancelled() {
        return Err(ImportError::cancelled());
    }
    outcome.map_err(|why| ImportError::unreadable(&name, &why))
}

// --- Writing --------------------------------------------------------------------------------

/// The cookie as the engine's cookie API takes it, with the scope it had in the browser it
/// was read from.
fn to_engine_cookie(cookie: &ImportedCookie) -> tauri::webview::Cookie<'static> {
    let (wide, host) = scope_of(&cookie.domain).unwrap_or_else(|| (false, host_of(&cookie.domain)));
    // The cookie type drops one leading dot from a domain when it is read back, and the
    // engine tells a cookie for one host (`example.com`) from a cookie that is also sent to
    // subdomains (`.example.com`) by that dot. A second dot keeps the first one.
    let domain = if wide { format!("..{host}") } else { host };
    let mut builder = tauri::webview::Cookie::build((cookie.name.clone(), cookie.value.clone()))
        .domain(domain)
        .path(cookie.path.clone())
        .secure(cookie.secure)
        .http_only(cookie.http_only);
    // The engine drops a cookie that asks to be sent across sites without being secure.
    // Firefox stores that combination for a cookie that named no rule at all, so such a
    // cookie is written without a rule and gets the engine's default.
    let same_site = cookie.same_site.filter(|rule| cookie.secure || *rule != SameSite::None);
    if let Some(same_site) = same_site {
        builder = builder.same_site(same_site);
    }
    if let Some(expires) = cookie.expires.and_then(|at| OffsetDateTime::from_unix_timestamp(at).ok()) {
        builder = builder.expires(expires);
    }
    builder.build()
}

/// A cookie that expires this soon is not written. The site list can stay open for minutes,
/// and a cookie handed to the engine at or past its expiry is not stored: it deletes the
/// cookie of the same name the pane already has.
const EXPIRY_MARGIN_SECONDS: i64 = crate::browser::COOKIE_EXPIRY_MARGIN_SECONDS;

/// What became of one chosen cookie.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    /// It is in the pane's cookie store.
    Written,
    /// The engine did not take it.
    Refused,
    /// It expired, or was about to, between the read and the write. Not handed to the engine.
    Expired,
    /// A session cookie, and the Browser tab is not open. Not written.
    NeedsOpenTab,
}

/// The cookies that may still be handed to the engine at `now`: for each chosen cookie
/// whether it goes, and the engine's form of those that do, in the same order. This is the
/// first of two checks: the engine can take long to be ready, so each cookie's expiry is
/// checked once more at the moment it is written (`browser::set_cookies_each`).
fn engine_batch(
    chosen: &[ImportedCookie],
    now: i64,
) -> (Vec<bool>, Vec<tauri::webview::Cookie<'static>>) {
    let goes: Vec<bool> =
        chosen.iter().map(|cookie| cookie.usable(now + EXPIRY_MARGIN_SECONDS)).collect();
    let batch = chosen
        .iter()
        .zip(&goes)
        .filter(|(_, goes)| **goes)
        .map(|(cookie, _)| to_engine_cookie(cookie))
        .collect();
    (goes, batch)
}

/// One outcome per chosen cookie: `goes` from [`engine_batch`], `written` the engine's answer
/// for the cookies that went.
fn outcomes(goes: &[bool], written: &[crate::browser::CookieWrite]) -> Vec<Outcome> {
    use crate::browser::CookieWrite;
    let mut written = written.iter();
    goes.iter()
        .map(|goes| match (goes, goes.then(|| written.next()).flatten()) {
            (false, _) => Outcome::Expired,
            (true, Some(CookieWrite::Stored)) => Outcome::Written,
            (true, Some(CookieWrite::NeedsOpenTab)) => Outcome::NeedsOpenTab,
            // Past its expiry by the time the engine was ready for it.
            (true, Some(CookieWrite::Expired)) => Outcome::Expired,
            (true, Some(CookieWrite::NotStored)) | (true, None) => Outcome::Refused,
        })
        .collect()
}

/// What was imported for one site.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SiteResult {
    pub site: String,
    /// Cookies written to the pane's cookie store.
    pub cookies: usize,
    /// Cookies the engine did not take.
    pub failed: usize,
    /// Cookies Iris did not write: expired meanwhile, or session cookies while the Browser
    /// tab was closed.
    pub skipped: usize,
}

/// What an import did. It says which sites' cookies were copied, not that a site is signed
/// in: a site can tie its session to the browser it was created in.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub sites: Vec<SiteResult>,
    pub cookies: usize,
    pub failed: usize,
    /// How many of the written cookies last only until the pane's engine closes.
    pub session_cookies: usize,
    /// Cookies that expired between the read and the write and were not written.
    pub expired: usize,
    /// Session cookies that were not written because the Browser tab was not open.
    pub needs_open_tab: usize,
}

/// Count what became of the chosen cookies, per site. `outcomes[i]` belongs to `cookies[i]`.
fn summarize(cookies: &[ImportedCookie], outcomes: &[Outcome]) -> ImportSummary {
    let mut per_site: BTreeMap<String, SiteResult> = BTreeMap::new();
    let mut summary = ImportSummary::default();
    for (index, cookie) in cookies.iter().enumerate() {
        let site = site_of(&cookie.domain);
        let entry = per_site
            .entry(site.clone())
            .or_insert(SiteResult { site, cookies: 0, failed: 0, skipped: 0 });
        match outcomes.get(index).copied().unwrap_or(Outcome::Refused) {
            Outcome::Written => {
                entry.cookies += 1;
                summary.cookies += 1;
                if cookie.expires.is_none() {
                    summary.session_cookies += 1;
                }
            }
            Outcome::Refused => {
                entry.failed += 1;
                summary.failed += 1;
            }
            Outcome::Expired => {
                entry.skipped += 1;
                summary.expired += 1;
            }
            Outcome::NeedsOpenTab => {
                entry.skipped += 1;
                summary.needs_open_tab += 1;
            }
        }
    }
    summary.sites = per_site.into_values().collect();
    summary
}

// --- Log lines ------------------------------------------------------------------------------

/// The log line of a read: counts only, never a site name, a cookie name or a value.
fn read_log_line(kind: SourceKind, cookies: usize, sites: usize, skipped: usize) -> String {
    let route = match kind {
        SourceKind::Chromium => "a Chromium browser",
        SourceKind::Firefox => "Firefox",
    };
    format!("[browser-import] read {cookies} cookies of {sites} sites from {route} ({skipped} left out)")
}

/// The log line of a write: counts only.
fn write_log_line(summary: &ImportSummary, held: usize) -> String {
    let chosen = summary.cookies + summary.failed + summary.expired + summary.needs_open_tab;
    format!(
        "[browser-import] wrote {} of {} cookies for {} sites ({} refused by the engine, {} expired, \
         {} held back for an open tab, {} not chosen and dropped)",
        summary.cookies,
        chosen,
        summary.sites.len(),
        summary.failed,
        summary.expired,
        summary.needs_open_tab,
        held - chosen,
    )
}

// --- State ----------------------------------------------------------------------------------

struct Held {
    token: u64,
    /// The request whose read produced these cookies.
    request: u64,
    cookies: Vec<ImportedCookie>,
}

/// The read that is in progress.
struct Reading {
    id: u64,
    /// The request number this read was begun under. Cancelling names it.
    request: u64,
    stop: CancellationToken,
}

/// The read in progress, and where the request numbers stand.
///
/// Request numbers are handed out here, in order, one per read the interface is about to
/// ask for. Because they are ordered, "cancelled" needs no list that could overflow or
/// forget: every request up to `cancelled_through` is cancelled for good, and a request
/// older than one whose read has begun is obsolete.
#[derive(Default)]
struct Reads {
    current: Option<Reading>,
    /// The last request number handed out.
    issued: u64,
    /// The newest request whose read has begun.
    begun: u64,
    /// Every request up to this number is cancelled, whether its read has begun or not.
    cancelled_through: u64,
}

/// Why a read did not begin.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReadRefused {
    /// Another read is in progress.
    Busy,
    /// The request was cancelled before its read began.
    Cancelled,
}

/// What one import holds between its steps. Kept as Tauri managed state.
///
/// Where both locks are taken, `reading` is taken first.
#[derive(Default)]
pub struct ImportState {
    /// Numbers reads and held lists.
    next_id: AtomicU64,
    /// The cookies of the last read, until they are written or dropped.
    held: Mutex<Option<Held>>,
    /// The read in progress, if any, and early cancellations.
    reading: Mutex<Reads>,
}

impl ImportState {
    fn held(&self) -> std::sync::MutexGuard<'_, Option<Held>> {
        self.held.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn reading(&self) -> std::sync::MutexGuard<'_, Reads> {
        self.reading.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn next_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// A number for the read the interface is about to ask for.
    fn issue_request(&self) -> u64 {
        let mut reading = self.reading();
        reading.issued += 1;
        reading.issued
    }

    /// Start the read of request `request`. Refused as cancelled when that request was
    /// cancelled, is older than a read that has begun, has begun before, or is no number
    /// that was handed out; refused as busy while another read is in progress. Whatever an
    /// earlier read left is dropped. Returns the read's id and what stops it.
    ///
    /// This is the first thing a read does, before it looks for browsers, so that a cancel
    /// always finds either the read or nothing yet, and what it finds nothing of stays
    /// cancelled however late it begins.
    fn begin_read(&self, request: u64) -> Result<(u64, CancellationToken), ReadRefused> {
        let mut reading = self.reading();
        let known = request != 0 && request <= reading.issued;
        if !known || request <= reading.cancelled_through || request <= reading.begun {
            return Err(ReadRefused::Cancelled);
        }
        if reading.current.is_some() {
            return Err(ReadRefused::Busy);
        }
        reading.begun = request;
        let id = self.next_id();
        let stop = CancellationToken::new();
        reading.current = Some(Reading { id, request, stop: stop.clone() });
        *self.held() = None;
        Ok((id, stop))
    }

    /// The read `id` is over. A newer read's mark is left alone.
    fn end_read(&self, id: u64) {
        let mut reading = self.reading();
        if reading.current.as_ref().is_some_and(|current| current.id == id) {
            reading.current = None;
        }
    }

    /// Keep the cookies read `id` produced and return the token that names them, or drop
    /// them and return `None` when that read was cancelled or is no longer the current one.
    /// Checked and stored in one step, so a cancel can never be followed by a hold.
    fn publish(&self, id: u64, cookies: Vec<ImportedCookie>) -> Option<u64> {
        let mut reading = self.reading();
        let current =
            reading.current.as_ref().is_some_and(|read| read.id == id && !read.stop.is_cancelled());
        if !current {
            return None;
        }
        let request = reading.current.take().map(|read| read.request).unwrap_or_default();
        let token = self.next_id();
        *self.held() = Some(Held { token, request, cookies });
        Some(token)
    }

    /// Hand out the held cookies when `token` names them. Whatever was held is gone
    /// afterwards, also when the token did not match.
    fn take(&self, token: u64) -> Option<Vec<ImportedCookie>> {
        self.held().take().filter(|held| held.token == token).map(|held| held.cookies)
    }

    /// Drop the held cookies if they are still the ones `token` names.
    fn drop_if(&self, token: u64) {
        let mut held = self.held();
        if held.as_ref().is_some_and(|held| held.token == token) {
            *held = None;
        }
    }

    /// Cancel request `request`, wherever its read has got to, and nothing newer: a read and
    /// cookies of a later request are left alone.
    ///
    /// - Its read is in progress: it is stopped.
    /// - Its read is over and its cookies are held: they are dropped.
    /// - Its read has not begun: it never will. Every request up to this number stays
    ///   cancelled, with nothing to remember per request and nothing that could be forgotten.
    fn cancel(&self, request: u64) {
        let mut reading = self.reading();
        if request == 0 || request > reading.issued {
            return;
        }
        reading.cancelled_through = reading.cancelled_through.max(request);
        if reading.current.as_ref().is_some_and(|read| read.request <= request) {
            if let Some(read) = reading.current.take() {
                read.stop.cancel();
            }
        }
        let mut held = self.held();
        if held.as_ref().is_some_and(|held| held.request <= request) {
            *held = None;
        }
    }

    #[cfg(test)]
    fn holds(&self) -> usize {
        self.held().as_ref().map(|held| held.cookies.len()).unwrap_or(0)
    }

    #[cfg(test)]
    fn is_reading(&self) -> bool {
        self.reading().current.is_some()
    }
}

/// Ends its read when the command returns, however it returns.
struct ReadingGuard<'a> {
    state: &'a ImportState,
    id: u64,
}

impl Drop for ReadingGuard<'_> {
    fn drop(&mut self) {
        self.state.end_read(self.id);
    }
}

// --- Commands (main window only) ------------------------------------------------------------

/// What the dialog shows first.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSources {
    pub available: bool,
    /// Why not, when `available` is false.
    pub reason: Option<String>,
    pub sources: Vec<Source>,
}

/// The site list of a read. It carries no cookie.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportListing {
    /// Names the cookies held for this list; the write step sends it back.
    pub token: u64,
    pub source_name: String,
    pub sites: Vec<SiteEntry>,
    pub cookies: usize,
    pub skipped: usize,
    /// Seconds the list stays valid before the held cookies are dropped.
    pub valid_for_seconds: u64,
}

#[tauri::command]
pub fn browser_import_sources() -> ImportSources {
    match unavailable_reason() {
        Some(reason) => ImportSources { available: false, reason: Some(reason), sources: Vec::new() },
        None => ImportSources {
            available: true,
            reason: None,
            sources: detect_sources(&Roots::from_environment()),
        },
    }
}

/// Find the browser and read it, unless `stop` fires first. Once it has fired nothing more
/// is begun: a browser that was not asked yet is not asked.
async fn stoppable_read<Find, Read, Reading>(
    stop: &CancellationToken,
    find: Find,
    read: Read,
) -> Result<(Source, ReadOutcome), ImportError>
where
    Find: std::future::Future<Output = Result<Source, ImportError>>,
    Read: FnOnce(Source) -> Reading,
    Reading: std::future::Future<Output = Result<(Source, ReadOutcome), ImportError>>,
{
    let work = async {
        let source = find.await?;
        // Finding the browser can take a while (a slow folder). Cancelled meanwhile: stop.
        if stop.is_cancelled() {
            return Err(ImportError::cancelled());
        }
        read(source).await
    };
    tokio::select! {
        biased;
        _ = stop.cancelled() => Err(ImportError::cancelled()),
        outcome = work => outcome,
    }
}

/// A request number for the read the dialog is about to ask for. Cancelling names it.
#[tauri::command]
pub fn browser_import_begin(state: tauri::State<'_, ImportState>) -> u64 {
    state.issue_request()
}

/// Read the cookies of one browser and answer with its site list. The cookies stay here.
/// `request_id` comes from [`browser_import_begin`].
#[tauri::command]
pub async fn browser_import_read(
    app: AppHandle,
    state: tauri::State<'_, ImportState>,
    source_id: String,
    request_id: u64,
) -> Result<ImportListing, ImportError> {
    use tauri::Manager;

    if unavailable_reason().is_some() {
        return Err(ImportError::unavailable());
    }
    // Registered before anything else is done, so a cancel cannot miss this read.
    let (read_id, cancel) = state.begin_read(request_id).map_err(|refused| match refused {
        ReadRefused::Busy => ImportError::new("busy", "An import is already waiting for a browser."),
        ReadRefused::Cancelled => ImportError::cancelled(),
    })?;
    let _reading = ReadingGuard { state: &state, id: read_id };

    // The interface names a browser; where its data is comes from detection, never from the
    // interface.
    let find = async {
        tokio::task::spawn_blocking(|| detect_sources(&Roots::from_environment()))
            .await
            .unwrap_or_default()
            .into_iter()
            .find(|source| source.id == source_id)
            .ok_or_else(|| ImportError::new("unknown_source", "That browser was not found on this computer."))
    };
    let stop = cancel.clone();
    let read = |source: Source| async move {
        let outcome = match source.kind {
            SourceKind::Chromium => read_chromium(&source, CONSENT_WAIT, &stop).await,
            SourceKind::Firefox => read_firefox(&source, &stop).await,
        }?;
        Ok((source, outcome))
    };
    let (source, outcome) = stoppable_read(&cancel, find, read).await?;

    let now = now_seconds();
    let read_count = outcome.cookies.len();
    let cookies: Vec<ImportedCookie> =
        outcome.cookies.into_iter().filter(|cookie| cookie.usable(now)).collect();
    let skipped = outcome.skipped + (read_count - cookies.len());
    if cookies.is_empty() {
        return Err(ImportError::no_cookies(&source.name));
    }
    let sites = list_sites(&cookies, &Classifier::built_in());
    let count = cookies.len();
    // A cancel that arrived while the answer was being worked on wins: nothing is held.
    let Some(token) = state.publish(read_id, cookies) else {
        return Err(ImportError::cancelled());
    };
    eprintln!("{}", read_log_line(source.kind, count, sites.len(), skipped));

    // The list does not wait for ever: what is not written in time is dropped.
    let expiry_app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(HOLD_LIMIT).await;
        if let Some(state) = expiry_app.try_state::<ImportState>() {
            state.drop_if(token);
        }
    });

    Ok(ImportListing {
        token,
        source_name: source.name,
        sites,
        cookies: count,
        skipped,
        valid_for_seconds: HOLD_LIMIT.as_secs(),
    })
}

/// Write the cookies of the chosen sites into the pane's cookie store and drop the rest.
#[tauri::command]
pub async fn browser_import_write(
    app: AppHandle,
    state: tauri::State<'_, ImportState>,
    token: u64,
    sites: Vec<String>,
) -> Result<ImportSummary, ImportError> {
    if unavailable_reason().is_some() {
        return Err(ImportError::unavailable());
    }
    let held = state.take(token).ok_or_else(|| {
        ImportError::new(
            "expired",
            "The site list is no longer held. Read the sign-ins again; nothing was imported.",
        )
    })?;
    let held_count = held.len();
    let chosen: HashSet<String> = sites.iter().map(|site| site.trim().to_ascii_lowercase()).collect();
    // Everything that was not chosen is dropped here, before the engine sees anything.
    let selected = filter_to_sites(held, &chosen);
    if selected.is_empty() {
        return Err(ImportError::new("nothing_selected", "No site was selected. Nothing was imported."));
    }
    // Checked again now: the list may have been open for minutes.
    let (goes, engine_cookies) = engine_batch(&selected, now_seconds());
    let written = if engine_cookies.is_empty() {
        Vec::new()
    } else {
        crate::browser::set_cookies_each(&app, engine_cookies).await.map_err(|err| {
            ImportError::new("write_failed", format!("The import did not finish. {err}"))
        })?
    };
    let summary = summarize(&selected, &outcomes(&goes, &written));
    eprintln!("{}", write_log_line(&summary, held_count));
    Ok(summary)
}

/// Cancel request `request_id`: stop its read if it is in progress, drop its cookies if it
/// is over, and keep it from ever beginning if it has not begun. A later request's read and
/// cookies are untouched.
#[tauri::command]
pub fn browser_import_cancel(state: tauri::State<'_, ImportState>, request_id: u64) {
    state.cancel(request_id);
}

/// Drop the cookies held for the site list `token`, if they are still the held ones.
#[tauri::command]
pub fn browser_import_drop(state: tauri::State<'_, ImportState>, token: u64) {
    state.drop_if(token);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// A value no test output may contain.
    const SECRET: &str = "s3cr3t-value-7f1c9e";
    const NOW: i64 = 1_800_000_000;

    fn cookie(domain: &str, name: &str) -> ImportedCookie {
        ImportedCookie {
            name: name.to_string(),
            value: SECRET.to_string(),
            domain: domain.to_string(),
            path: "/".to_string(),
            secure: true,
            http_only: true,
            same_site: Some(SameSite::Lax),
            expires: Some(NOW + 86_400),
        }
    }

    fn invented_classifier() -> Classifier<'static> {
        Classifier {
            banking: &["ledger-co.example"],
            banking_words: &["bank"],
            email: &["postbox.example"],
            sign_in: &["one-login.example"],
        }
    }

    fn chosen(sites: &[&str]) -> HashSet<String> {
        sites.iter().map(|site| site.to_string()).collect()
    }

    // --- Sites and labels ---

    #[test]
    fn a_site_is_the_registrable_domain_of_a_cookie_domain() {
        assert_eq!(site_of(".example.com"), "example.com");
        assert_eq!(site_of("accounts.example.com"), "example.com");
        assert_eq!(site_of("Shop.Example.COM."), "example.com");
        // A public suffix of two parts does not swallow the sites below it.
        assert_eq!(site_of("www.demo-shop.co.uk"), "demo-shop.co.uk");
        assert_ne!(site_of("www.demo-shop.co.uk"), site_of("www.other-shop.co.uk"));
        // Hosts without a registrable domain are their own site.
        assert_eq!(site_of("localhost"), "localhost");
        assert_eq!(site_of("192.168.10.20"), "192.168.10.20");
    }

    #[test]
    fn sites_are_counted_and_sensitive_ones_come_first() {
        let cookies = vec![
            cookie(".zebra-news.example", "a"),
            cookie("www.maple-forum.example", "a"),
            cookie(".maple-forum.example", "b"),
            cookie("one-login.example", "a"),
            cookie("mail.postbox.example", "a"),
            cookie("online.harbor-bank.example", "a"),
            cookie("ledger-co.example", "a"),
        ];
        let sites = list_sites(&cookies, &invented_classifier());
        let rows: Vec<(&str, Option<SiteLabel>, usize)> =
            sites.iter().map(|entry| (entry.site.as_str(), entry.label, entry.cookies)).collect();
        assert_eq!(
            rows,
            vec![
                ("harbor-bank.example", Some(SiteLabel::Banking), 1),
                ("ledger-co.example", Some(SiteLabel::Banking), 1),
                ("postbox.example", Some(SiteLabel::Email), 1),
                ("one-login.example", Some(SiteLabel::SignIn), 1),
                ("maple-forum.example", None, 2),
                ("zebra-news.example", None, 1),
            ]
        );
    }

    #[test]
    fn the_built_in_lists_leave_an_ordinary_site_unlabelled() {
        let classifier = Classifier::built_in();
        assert_eq!(classifier.label("maple-forum.example"), None);
        assert_eq!(classifier.label("harbor-bank.example"), Some(SiteLabel::Banking));
        // The word is looked for in the name, not in the ending.
        assert_eq!(classifier.label("maple.bank-holidays.example"), None);
    }

    #[test]
    fn the_site_list_sent_to_the_interface_has_no_cookie_in_it() {
        let cookies = vec![cookie(".maple-forum.example", "session"), cookie("harbor-bank.example", "auth")];
        let listing = ImportListing {
            token: 1,
            source_name: "Demo Browser".to_string(),
            sites: list_sites(&cookies, &invented_classifier()),
            cookies: 2,
            skipped: 0,
            valid_for_seconds: 600,
        };
        let json = serde_json::to_string(&listing).expect("serialize");
        assert!(!json.contains(SECRET));
        assert!(!json.contains("\"auth\""));
        assert!(json.contains("\"label\":\"banking\""));
        assert!(json.contains("\"sourceName\":\"Demo Browser\""));
        assert!(json.contains("\"validForSeconds\":600"));
    }

    // --- Filter before write ---

    #[test]
    fn only_the_chosen_sites_reach_the_write() {
        let cookies = vec![
            cookie(".maple-forum.example", "a"),
            cookie("www.maple-forum.example", "b"),
            cookie("harbor-bank.example", "c"),
            cookie("maple-forum.example.evil.example", "d"),
            cookie("notmaple-forum.example", "e"),
        ];
        let kept = filter_to_sites(cookies, &chosen(&["maple-forum.example"]));
        let names: Vec<&str> = kept.iter().map(|cookie| cookie.name.as_str()).collect();
        assert_eq!(names, vec!["a", "b"]);
        // What is handed to the engine is built from the filtered list only.
        let engine: Vec<_> = kept.iter().map(to_engine_cookie).collect();
        assert_eq!(engine.len(), 2);
        assert!(engine.iter().all(|cookie| cookie.domain().unwrap().ends_with("maple-forum.example")));
    }

    #[test]
    fn nothing_chosen_means_nothing_kept() {
        let cookies = vec![cookie(".maple-forum.example", "a")];
        assert!(filter_to_sites(cookies, &chosen(&[])).is_empty());
    }

    /// A read that ran to its end and was kept, as the read command does it.
    fn hold(state: &ImportState, cookies: Vec<ImportedCookie>) -> u64 {
        let request = state.issue_request();
        hold_as(state, request, cookies)
    }

    fn hold_as(state: &ImportState, request: u64, cookies: Vec<ImportedCookie>) -> u64 {
        let (id, _stop) = state.begin_read(request).expect("no read is waiting");
        let token = state.publish(id, cookies).expect("the read is current");
        state.end_read(id);
        token
    }

    #[test]
    fn held_cookies_are_handed_out_once_and_only_for_their_token() {
        let state = ImportState::default();
        let first = hold(&state, vec![cookie(".maple-forum.example", "a")]);
        // A newer read replaces what the earlier one left, already when it starts.
        let (id, _stop) = state.begin_read(state.issue_request()).expect("no read is waiting");
        assert_eq!(state.holds(), 0);
        let second = state
            .publish(id, vec![cookie(".maple-forum.example", "a"), cookie("harbor-bank.example", "b")])
            .expect("the read is current");
        assert_ne!(first, second);
        assert_eq!(state.holds(), 2);
        // A stale list gets nothing, and what was held is dropped rather than kept around.
        assert!(state.take(first).is_none());
        assert_eq!(state.holds(), 0);

        let token = hold(&state, vec![cookie(".maple-forum.example", "a")]);
        assert_eq!(state.take(token).map(|cookies| cookies.len()), Some(1));
        assert!(state.take(token).is_none());
    }

    #[test]
    fn cancelling_and_the_time_limit_drop_what_is_held() {
        let state = ImportState::default();
        let token = hold(&state, vec![cookie(".maple-forum.example", "a")]);
        state.drop_if(token + 1);
        assert_eq!(state.holds(), 1, "another list's time limit leaves this one alone");
        state.drop_if(token);
        assert_eq!(state.holds(), 0);

        hold(&state, vec![cookie(".maple-forum.example", "a")]);
        let second = state.issue_request();
        let (_id, stop) = state.begin_read(second).expect("no read is waiting");
        assert_eq!(state.holds(), 0, "a new read drops what the last one left");
        assert_eq!(state.begin_read(state.issue_request()).unwrap_err(), ReadRefused::Busy, "one read at a time");
        state.cancel(second);
        assert!(stop.is_cancelled());
        assert!(!state.is_reading());

        // Cancelling a request whose read is over drops the cookies it left.
        let fourth = state.issue_request();
        hold_as(&state, fourth, vec![cookie(".maple-forum.example", "a")]);
        state.cancel(fourth);
        assert_eq!(state.holds(), 0);
    }

    #[test]
    fn a_cancel_names_one_request_and_touches_no_later_one() {
        let state = ImportState::default();
        // Read A has answered and its cookies are held; the dialog cancelled before the
        // answer reached it, and started read B.
        let a = state.issue_request();
        let stale = hold_as(&state, a, vec![cookie("harbor-bank.example", "old")]);
        state.cancel(a);
        assert_eq!(state.holds(), 0, "A's cookies are dropped by A's cancel");
        let b = state.issue_request();
        let (b_read, b_stop) = state.begin_read(b).expect("B begins");

        // A's answer arrives late: the dialog drops A's list by its token and cancels A again.
        state.drop_if(stale);
        state.cancel(a);
        assert!(state.is_reading(), "B is still waiting");
        assert!(!b_stop.is_cancelled());

        // B finishes; A's leftovers arriving now change nothing either.
        let token = state.publish(b_read, vec![cookie(".maple-forum.example", "a")]).expect("B is current");
        state.drop_if(stale);
        state.cancel(a);
        assert_eq!(state.holds(), 1, "B's cookies are still held");
        assert_eq!(state.take(token).map(|cookies| cookies.len()), Some(1), "and B can be written");
    }

    #[test]
    fn a_request_cancelled_before_its_read_began_never_begins() {
        let state = ImportState::default();
        let early = state.issue_request();
        state.cancel(early);
        assert_eq!(state.begin_read(early).unwrap_err(), ReadRefused::Cancelled);
        assert!(!state.is_reading());
        // A later request is not affected.
        let next = state.issue_request();
        let (id, _stop) = state.begin_read(next).expect("another request begins");
        state.end_read(id);

        // A cancelled read that is delayed stays cancelled however many requests are issued
        // and cancelled while it is on its way: nothing is remembered per request, so
        // nothing can be pushed out.
        let delayed = state.issue_request();
        state.cancel(delayed);
        for _ in 0..1000 {
            let later = state.issue_request();
            state.cancel(later);
        }
        assert_eq!(state.begin_read(delayed).unwrap_err(), ReadRefused::Cancelled);
        assert!(!state.is_reading());

        // A read that arrives after a newer one has begun is obsolete, cancelled or not,
        // and no request begins twice.
        let older = state.issue_request();
        let newer = state.issue_request();
        let (id, _stop) = state.begin_read(newer).expect("the newest request begins");
        state.end_read(id);
        assert_eq!(state.begin_read(older).unwrap_err(), ReadRefused::Cancelled);
        assert_eq!(state.begin_read(newer).unwrap_err(), ReadRefused::Cancelled);

        // Numbers that were never handed out begin nothing and cancel nothing.
        assert_eq!(state.begin_read(0).unwrap_err(), ReadRefused::Cancelled);
        assert_eq!(state.begin_read(newer + 1).unwrap_err(), ReadRefused::Cancelled);
        state.cancel(newer + 50);
        state.cancel(0);
        let fresh = state.issue_request();
        assert!(state.begin_read(fresh).is_ok(), "a made-up cancel does not block the next read");
    }

    fn any_source() -> Source {
        Source {
            id: "demo".to_string(),
            name: "Demo Browser".to_string(),
            kind: SourceKind::Chromium,
            debugging_address: None,
            location: PathBuf::from("/workspace/demo-browser"),
        }
    }

    #[tokio::test]
    async fn a_read_cancelled_while_browsers_are_looked_for_asks_no_browser() {
        use std::sync::atomic::AtomicBool;
        let state = ImportState::default();
        let request = state.issue_request();
        let (id, stop) = state.begin_read(request).expect("registered before detection");
        let (resume, paused) = tokio::sync::oneshot::channel::<()>();
        let asked = AtomicBool::new(false);

        // Detection hangs on a slow folder.
        let find = async {
            let _ = paused.await;
            Ok(any_source())
        };
        let read = |source: Source| {
            asked.store(true, Ordering::SeqCst);
            async move { Ok((source, ReadOutcome { cookies: vec![cookie("harbor-bank.example", "a")], skipped: 0 })) }
        };
        let (outcome, ()) = tokio::join!(stoppable_read(&stop, find, read), async {
            // The person cancels, then the folder answers.
            state.cancel(request);
            let _ = resume.send(());
        });
        assert_eq!(outcome.unwrap_err().kind, "cancelled");
        assert!(!asked.load(Ordering::SeqCst), "no browser was asked after the cancel");
        assert_eq!(state.publish(id, vec![cookie("harbor-bank.example", "a")]), None);
        assert_eq!(state.holds(), 0);
    }

    #[tokio::test]
    async fn a_cancel_seen_only_after_detection_still_stops_before_the_browser() {
        use std::sync::atomic::AtomicBool;
        let stop = CancellationToken::new();
        let asked = AtomicBool::new(false);
        // The cancel lands during detection's last step, with no chance to be polled between.
        let find = async {
            stop.cancel();
            Ok(any_source())
        };
        let read = |source: Source| {
            asked.store(true, Ordering::SeqCst);
            async move { Ok((source, ReadOutcome { cookies: Vec::new(), skipped: 0 })) }
        };
        assert_eq!(stoppable_read(&stop, find, read).await.unwrap_err().kind, "cancelled");
        assert!(!asked.load(Ordering::SeqCst));

        // Not cancelled: the browser is asked, once.
        let stop = CancellationToken::new();
        let read = |source: Source| async move { Ok((source, ReadOutcome { cookies: Vec::new(), skipped: 3 })) };
        let (source, outcome) = stoppable_read(&stop, async { Ok(any_source()) }, read).await.expect("read");
        assert_eq!((source.id.as_str(), outcome.skipped), ("demo", 3));
    }

    #[test]
    fn a_read_cancelled_while_it_finishes_holds_nothing() {
        let state = ImportState::default();
        // The browser has answered; the dialog is closed before the answer is kept.
        let request = state.issue_request();
        let (id, _stop) = state.begin_read(request).expect("no read is waiting");
        state.cancel(request);
        assert_eq!(state.publish(id, vec![cookie(".maple-forum.example", "a")]), None);
        assert_eq!(state.holds(), 0, "a cancel is never followed by a hold");
        state.end_read(id);
        assert_eq!(state.holds(), 0);
    }

    #[test]
    fn a_cancelled_read_cannot_disturb_the_read_started_after_it() {
        let state = ImportState::default();
        let first = state.issue_request();
        let (old, _old_stop) = state.begin_read(first).expect("no read is waiting");
        state.cancel(first);
        // Reopened at once: a new read waits while the old one is still winding down.
        let (new, new_stop) =
            state.begin_read(state.issue_request()).expect("the cancelled read no longer blocks");
        assert_ne!(old, new);
        // The old read finishing late keeps nothing and leaves the new read's mark alone.
        assert_eq!(state.publish(old, vec![cookie("harbor-bank.example", "stale")]), None);
        state.end_read(old);
        assert!(state.is_reading(), "the new read is still the one waiting");
        assert!(!new_stop.is_cancelled());
        assert_eq!(state.holds(), 0);
        assert_eq!(
            state.begin_read(state.issue_request()).unwrap_err(),
            ReadRefused::Busy,
            "and still one read at a time"
        );

        let token = state.publish(new, vec![cookie(".maple-forum.example", "a")]).expect("current");
        assert!(!state.is_reading());
        assert_eq!(state.take(token).map(|cookies| cookies.len()), Some(1));
    }

    // --- Engine cookies ---

    #[test]
    fn a_cookie_keeps_its_scope_and_lifetime_on_the_way_to_the_engine() {
        let mut wide = cookie(".maple-forum.example", "wide");
        wide.same_site = Some(SameSite::Strict);
        let engine = to_engine_cookie(&wide);
        // The cookie type takes one dot away when the engine reads the domain.
        assert_eq!(engine.domain(), Some(".maple-forum.example"));
        assert_eq!(engine.path(), Some("/"));
        assert_eq!(engine.secure(), Some(true));
        assert_eq!(engine.http_only(), Some(true));
        assert_eq!(engine.same_site(), Some(SameSite::Strict));
        assert_eq!(engine.expires_datetime().map(|at| at.unix_timestamp()), Some(NOW + 86_400));

        // Sent across sites but not secure: the engine would drop it, so the rule is left out.
        let mut loose = cookie("www.maple-forum.example", "prefs");
        loose.secure = false;
        loose.same_site = Some(SameSite::None);
        assert_eq!(to_engine_cookie(&loose).same_site(), None);
        loose.secure = true;
        assert_eq!(to_engine_cookie(&loose).same_site(), Some(SameSite::None));

        let mut host_only = cookie("WWW.maple-forum.example", "__Host-session");
        host_only.expires = None;
        host_only.same_site = None;
        let engine = to_engine_cookie(&host_only);
        assert_eq!(engine.domain(), Some("www.maple-forum.example"));
        assert_eq!(engine.expires_datetime(), None);
        assert_eq!(engine.same_site(), None);
    }

    #[test]
    fn a_host_with_a_trailing_dot_is_left_out_and_never_rewritten() {
        // Two different hosts to a browser.
        assert_eq!(scope_of("portal.maple-forum.example"), Some((false, "portal.maple-forum.example".to_string())));
        assert_eq!(scope_of("portal.maple-forum.example."), None);
        assert_eq!(scope_of(".maple-forum.example."), None);
        assert_eq!(scope_of(".Maple-Forum.example"), Some((true, "maple-forum.example".to_string())));
        assert_eq!(scope_of("..maple-forum.example"), None);
        assert_eq!(scope_of(" "), None);

        let dotted = cookie("portal.maple-forum.example.", "a");
        let plain = cookie("portal.maple-forum.example", "a");
        assert!(!dotted.usable(NOW), "not written at all, rather than written to the other host");
        assert!(plain.usable(NOW));
        // The undotted host is written exactly as it is.
        assert_eq!(to_engine_cookie(&plain).domain(), Some("portal.maple-forum.example"));
        // Both still belong to the same site for the list.
        assert_eq!(site_of(&dotted.domain), site_of(&plain.domain));
        // The dotted one never reaches the engine, also when it was somehow held.
        let (goes, batch) = engine_batch(&[dotted, plain], NOW);
        assert_eq!(goes, vec![false, true]);
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0].domain(), Some("portal.maple-forum.example"));
    }

    #[test]
    fn a_cookie_that_expired_while_the_list_was_open_is_not_handed_to_the_engine() {
        let mut brief = cookie(".maple-forum.example", "brief");
        brief.expires = Some(NOW + 30);
        let mut session = cookie("www.maple-forum.example", "tab");
        session.expires = None;
        let chosen = vec![brief, cookie(".maple-forum.example", "lasting"), session];

        // Read at NOW: all three are good.
        assert!(chosen.iter().all(|cookie| cookie.usable(NOW)));
        // Written a minute later: the first one is past its expiry and stays out.
        let (goes, batch) = engine_batch(&chosen, NOW + 60);
        assert_eq!(goes, vec![false, true, true]);
        let names: Vec<&str> = batch.iter().map(|cookie| cookie.name()).collect();
        assert_eq!(names, vec!["lasting", "tab"]);
        // One that is about to expire stays out too: it could pass its expiry on the way.
        let (goes, _) = engine_batch(&chosen, NOW);
        assert_eq!(goes, vec![false, true, true]);
        let (goes, _) = engine_batch(&chosen, NOW - 31);
        assert_eq!(goes, vec![true, true, true]);
    }

    #[test]
    fn each_chosen_cookie_gets_the_outcome_of_its_own_write() {
        use crate::browser::CookieWrite;
        let goes = [true, false, true, true, false];
        // The engine's own answers, including one that expired while the engine was starting.
        assert_eq!(
            outcomes(&[true, true], &[CookieWrite::Stored, CookieWrite::Expired]),
            vec![Outcome::Written, Outcome::Expired]
        );
        let written = [CookieWrite::Stored, CookieWrite::NeedsOpenTab, CookieWrite::NotStored];
        assert_eq!(
            outcomes(&goes, &written),
            vec![Outcome::Written, Outcome::Expired, Outcome::NeedsOpenTab, Outcome::Refused, Outcome::Expired]
        );
        // An answer that is too short never counts a cookie as written.
        assert_eq!(outcomes(&[true, true], &[CookieWrite::Stored]), vec![Outcome::Written, Outcome::Refused]);
        assert_eq!(outcomes(&[false], &[]), vec![Outcome::Expired]);
    }

    #[test]
    fn the_summary_names_sites_and_counts_what_the_engine_took() {
        let mut session = cookie("www.maple-forum.example", "b");
        session.expires = None;
        let cookies = vec![cookie(".maple-forum.example", "a"), session, cookie("harbor-bank.example", "c")];
        let summary = summarize(&cookies, &[Outcome::Written, Outcome::Written, Outcome::Refused]);
        assert_eq!(
            summary.sites,
            vec![
                SiteResult { site: "harbor-bank.example".to_string(), cookies: 0, failed: 1, skipped: 0 },
                SiteResult { site: "maple-forum.example".to_string(), cookies: 2, failed: 0, skipped: 0 },
            ]
        );
        assert_eq!((summary.cookies, summary.failed, summary.session_cookies), (2, 1, 1));
        let json = serde_json::to_string(&summary).expect("serialize");
        assert!(json.contains("\"sessionCookies\":1"));
        assert!(!json.contains(SECRET));
    }

    #[test]
    fn a_site_whose_cookies_were_all_held_back_is_not_reported_as_copied() {
        let mut tab_only = cookie("www.zebra-news.example", "tab");
        tab_only.expires = None;
        let cookies = vec![tab_only, cookie(".maple-forum.example", "gone"), cookie(".maple-forum.example", "kept")];
        let summary = summarize(&cookies, &[Outcome::NeedsOpenTab, Outcome::Expired, Outcome::Written]);
        assert_eq!(
            summary.sites,
            vec![
                SiteResult { site: "maple-forum.example".to_string(), cookies: 1, failed: 0, skipped: 1 },
                SiteResult { site: "zebra-news.example".to_string(), cookies: 0, failed: 0, skipped: 1 },
            ]
        );
        assert_eq!((summary.cookies, summary.expired, summary.needs_open_tab), (1, 1, 1));
        assert_eq!(summary.session_cookies, 0, "a session cookie that was not written is not counted as written");
        let json = serde_json::to_string(&summary).expect("serialize");
        assert!(json.contains("\"needsOpenTab\":1") && json.contains("\"expired\":1"));
    }

    // --- Nothing secret in logs, errors or debug output ---

    #[test]
    fn no_cookie_value_reaches_a_log_line_an_error_or_debug_output() {
        let held = vec![cookie(".maple-forum.example", "session"), cookie("harbor-bank.example", "auth")];
        let debug = format!("{held:?}");
        assert!(!debug.contains(SECRET), "{debug}");
        assert!(debug.contains("maple-forum.example"));

        let summary = summarize(&held, &[Outcome::Written, Outcome::Refused]);
        let lines = [
            read_log_line(SourceKind::Chromium, 2, 2, 1),
            read_log_line(SourceKind::Firefox, 2, 2, 0),
            write_log_line(&summary, 5),
        ];
        for line in &lines {
            assert!(!line.contains(SECRET), "{line}");
            // Counts only: no site and no cookie name either.
            assert!(!line.contains("maple-forum") && !line.contains("harbor-bank"), "{line}");
            assert!(!line.contains("session") && !line.contains("auth"), "{line}");
        }
        assert_eq!(
            lines[2],
            "[browser-import] wrote 1 of 2 cookies for 2 sites (1 refused by the engine, 0 expired, \
             0 held back for an open tab, 3 not chosen and dropped)"
        );

        for error in [
            ImportError::not_running("Demo Browser"),
            ImportError::debugging_off("Demo Browser", "demo://inspect/#remote-debugging"),
            ImportError::declined("Demo Browser"),
            ImportError::timed_out("Demo Browser"),
            ImportError::no_cookies("Demo Browser"),
            ImportError::unreadable("Demo Browser", "the browser's answer was not a list of cookies."),
            ImportError::cancelled(),
        ] {
            let json = serde_json::to_string(&error).expect("serialize");
            assert!(!json.contains(SECRET));
            assert!(json.contains("\"kind\""));
        }
    }

    #[test]
    fn a_garbled_answer_is_reported_without_its_content() {
        // Cut off in the middle of a value.
        let text = format!(r#"{{"id":1,"result":{{"cookies":[{{"name":"session","value":"{SECRET}"#);
        assert!(parse_cdp_message(&text).is_err());
        // The right shape with a field of the wrong type.
        let text = format!(r#"{{"id":1,"result":{{"cookies":[{{"name":"session","value":"{SECRET}","domain":5}}]}}}}"#);
        assert!(parse_cdp_message(&text).is_err());
        // `parse_cdp_message` has no error text at all; the message built from it is fixed.
        let error = ImportError::unreadable("Demo Browser", "the browser's answer was not a list of cookies.");
        assert!(!error.message.contains(SECRET));
    }

    #[test]
    fn this_module_names_no_encrypted_store_and_no_decryption_call() {
        // The needles are put together here so the scan does not find itself.
        let source = include_str!("browser_import.rs");
        for parts in [
            ["Network", "/Cookies"],
            ["Network", "\\\\Cookies"],
            ["encrypted", "_value"],
            ["Local", " State"],
            ["CryptUnprotect", "Data"],
            ["os_", "crypt"],
            ["remote-debugging", "-port"],
            ["Command", "::new"],
        ] {
            let needle = parts.concat();
            assert!(!source.contains(&needle), "browser_import.rs must not contain {needle:?}");
        }
    }

    // --- Chromium: the port file ---

    #[test]
    fn the_port_file_gives_a_port_and_a_browser_endpoint() {
        assert_eq!(
            parse_active_port("9222\n/devtools/browser/0a1b2c3d-4e5f-6789-abcd-ef0123456789\n"),
            Some((9222, "/devtools/browser/0a1b2c3d-4e5f-6789-abcd-ef0123456789".to_string()))
        );
        assert_eq!(
            parse_active_port("51234\r\n/devtools/browser/abc\r\n"),
            Some((51234, "/devtools/browser/abc".to_string()))
        );
        for refused in [
            "",
            "9222",
            "0\n/devtools/browser/abc",
            "99999\n/devtools/browser/abc",
            "port\n/devtools/browser/abc",
            "9222\n/devtools/page/abc",
            "9222\n/devtools/browser/",
            "9222\n/devtools/browser/abc?x=1",
            "9222\n/devtools/browser/abc/../../json",
            "9222\n/devtools/browser/abc def",
            "9222\nhttp://other-host.example/devtools/browser/abc",
        ] {
            assert_eq!(parse_active_port(refused), None, "{refused:?}");
        }
    }

    // --- Chromium: the answer ---

    fn cdp_reply() -> String {
        serde_json::json!({
            "id": 1,
            "result": { "cookies": [
                {
                    "name": "session", "value": SECRET, "domain": ".maple-forum.example", "path": "/",
                    "expires": 1_900_000_000.5, "size": 30, "httpOnly": true, "secure": true,
                    "session": false, "sameSite": "Lax", "priority": "Medium",
                    "sourceScheme": "Secure", "sourcePort": 443
                },
                {
                    "name": "__Host-token", "value": "t", "domain": "www.maple-forum.example",
                    "path": "/", "expires": -1, "httpOnly": false, "secure": true, "session": true
                },
                {
                    "name": "embedded", "value": "e", "domain": ".widgets.example", "path": "/",
                    "expires": 1_900_000_000, "session": false, "sameSite": "None", "secure": true,
                    "partitionKey": { "topLevelSite": "https://maple-forum.example", "hasCrossSiteAncestor": true }
                }
            ]}
        })
        .to_string()
    }

    #[test]
    fn the_answer_becomes_cookies_and_partitioned_ones_are_left_out() {
        let Ok(CdpMessage::Cookies(cookies, partitioned)) = parse_cdp_message(&cdp_reply()) else {
            panic!("the answer should parse");
        };
        assert_eq!(partitioned, 1);
        assert_eq!(cookies.len(), 2);
        assert_eq!(cookies[0].name, "session");
        assert_eq!(cookies[0].value, SECRET);
        assert_eq!(cookies[0].domain, ".maple-forum.example");
        assert_eq!(cookies[0].expires, Some(1_900_000_000));
        assert_eq!(cookies[0].same_site, Some(SameSite::Lax));
        assert!(cookies[0].http_only && cookies[0].secure);
        assert_eq!(cookies[1].domain, "www.maple-forum.example");
        assert_eq!(cookies[1].expires, None, "a session cookie has no expiry");
        assert_eq!(cookies[1].same_site, None);
    }

    #[test]
    fn a_cookie_with_a_partition_the_browser_cannot_spell_out_is_left_out_too() {
        let plain = |name: &str| {
            serde_json::json!({
                "name": name, "value": SECRET, "domain": ".widgets.example", "path": "/",
                "expires": 1_900_000_000, "session": false, "secure": true
            })
        };
        let with = |name: &str, key: &str, value: serde_json::Value| {
            let mut cookie = plain(name);
            cookie[key] = value;
            cookie
        };
        let reply = serde_json::json!({ "id": 1, "result": { "cookies": [
            plain("ordinary"),
            with("opaque-true", "partitionKeyOpaque", serde_json::json!(true)),
            // The marker is there and false: still a partitioned cookie.
            with("opaque-false", "partitionKeyOpaque", serde_json::json!(false)),
            with("keyed", "partitionKey", serde_json::json!({ "topLevelSite": "https://maple-forum.example" })),
            with("keyed-text", "partitionKey", serde_json::json!("https://maple-forum.example")),
        ]}})
        .to_string();
        let Ok(CdpMessage::Cookies(cookies, partitioned)) = parse_cdp_message(&reply) else {
            panic!("the answer should parse");
        };
        let names: Vec<&str> = cookies.iter().map(|cookie| cookie.name.as_str()).collect();
        assert_eq!(names, vec!["ordinary"], "only the unpartitioned cookie may reach the ordinary store");
        assert_eq!(partitioned, 4);
    }

    #[test]
    fn other_messages_are_skipped_and_a_refusal_is_recognised() {
        let event = r#"{"method":"Target.targetCreated","params":{"targetInfo":{"type":"page"}}}"#;
        assert!(matches!(parse_cdp_message(event), Ok(CdpMessage::Other)));
        let other_id = r#"{"id":7,"result":{}}"#;
        assert!(matches!(parse_cdp_message(other_id), Ok(CdpMessage::Other)));
        let refusal = r#"{"id":1,"error":{"code":-32000,"message":"Not allowed"}}"#;
        assert!(matches!(parse_cdp_message(refusal), Ok(CdpMessage::Refused)));
        let empty = r#"{"id":1,"result":{"cookies":[]}}"#;
        assert!(matches!(parse_cdp_message(empty), Ok(CdpMessage::Cookies(cookies, 0)) if cookies.is_empty()));
    }

    // --- Chromium: a stand-in endpoint ---

    #[derive(Clone, Copy)]
    enum Endpoint {
        /// Sends an event, then the answer.
        Answers,
        /// Answers the request with a protocol error.
        RefusesTheCall,
        /// Turns the connection down with an HTTP error, as a declined prompt does.
        Declines,
        /// Accepts the network connection and never says anything.
        Silent,
        /// Closes after the connection was upgraded, before answering.
        HangsUp,
    }

    struct FakeBrowser {
        port: u16,
        connections: Arc<AtomicUsize>,
        requests: Arc<Mutex<Vec<String>>>,
    }

    async fn fake_browser(behaviour: Endpoint) -> FakeBrowser {
        use tokio_tungstenite::tungstenite::Message;
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("address").port();
        let connections = Arc::new(AtomicUsize::new(0));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let (seen, asked) = (connections.clone(), requests.clone());
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { return };
                seen.fetch_add(1, Ordering::SeqCst);
                let asked = asked.clone();
                tokio::spawn(async move {
                    match behaviour {
                        Endpoint::Declines => {
                            let mut request = [0u8; 2048];
                            let _ = stream.read(&mut request).await;
                            let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n").await;
                        }
                        Endpoint::Silent => tokio::time::sleep(Duration::from_secs(30)).await,
                        Endpoint::Answers | Endpoint::RefusesTheCall | Endpoint::HangsUp => {
                            let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else { return };
                            if matches!(behaviour, Endpoint::HangsUp) {
                                return;
                            }
                            while let Some(Ok(message)) = socket.next().await {
                                let Message::Text(text) = message else { continue };
                                asked.lock().unwrap().push(text.as_str().to_string());
                                let event = r#"{"method":"Target.targetCreated","params":{}}"#;
                                let _ = socket.send(Message::text(event)).await;
                                let answer = match behaviour {
                                    Endpoint::RefusesTheCall => {
                                        r#"{"id":1,"error":{"code":-32000,"message":"Not allowed"}}"#.to_string()
                                    }
                                    _ => cdp_reply(),
                                };
                                let _ = socket.send(Message::text(answer)).await;
                            }
                        }
                    }
                });
            }
        });
        FakeBrowser { port, connections, requests }
    }

    const ENDPOINT: &str = "/devtools/browser/0a1b2c3d";

    #[tokio::test]
    async fn one_connection_and_one_call_fetch_the_cookies() {
        let browser = fake_browser(Endpoint::Answers).await;
        let (cookies, partitioned) =
            fetch_cookies(browser.port, ENDPOINT, Duration::from_secs(5), |_| true).await.expect("cookies");
        assert_eq!(cookies.len(), 2);
        assert_eq!(partitioned, 1);
        // Let the endpoint see the close before counting.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(browser.connections.load(Ordering::SeqCst), 1, "one connection per import");
        let requests = browser.requests.lock().unwrap().clone();
        assert_eq!(requests.len(), 1, "one call per import");
        let request: serde_json::Value = serde_json::from_str(&requests[0]).expect("request is JSON");
        assert_eq!(request, serde_json::json!({ "id": 1, "method": "Storage.getCookies" }));
    }

    #[tokio::test]
    async fn the_ways_a_browser_does_not_answer_are_told_apart() {
        let wait = Duration::from_secs(5);
        let declined = fake_browser(Endpoint::Declines).await;
        assert_eq!(fetch_cookies(declined.port, ENDPOINT, wait, |_| true).await.unwrap_err(), FetchFailure::Refused);
        assert_eq!(declined.connections.load(Ordering::SeqCst), 1, "a refusal is not retried");

        let hung_up = fake_browser(Endpoint::HangsUp).await;
        assert_eq!(fetch_cookies(hung_up.port, ENDPOINT, wait, |_| true).await.unwrap_err(), FetchFailure::Refused);

        let refused = fake_browser(Endpoint::RefusesTheCall).await;
        assert_eq!(fetch_cookies(refused.port, ENDPOINT, wait, |_| true).await.unwrap_err(), FetchFailure::Refused);

        let silent = fake_browser(Endpoint::Silent).await;
        assert_eq!(
            fetch_cookies(silent.port, ENDPOINT, Duration::from_millis(200), |_| true).await.unwrap_err(),
            FetchFailure::TimedOut
        );

        // A port nothing listens on: bind one, note it, and let it go.
        let free = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = free.local_addr().expect("address").port();
        drop(free);
        assert_eq!(fetch_cookies(port, ENDPOINT, wait, |_| true).await.unwrap_err(), FetchFailure::NoListener);
    }

    #[tokio::test]
    async fn a_program_that_is_not_the_browser_is_sent_nothing() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("address").port();
        let received = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let mut bytes = Vec::new();
            let _ = stream.read_to_end(&mut bytes).await;
            bytes
        });
        let outcome = fetch_cookies(port, ENDPOINT, Duration::from_secs(5), |_| false).await;
        assert_eq!(outcome.unwrap_err(), FetchFailure::NotTheBrowser);
        assert!(received.await.expect("the listener").is_empty(), "closed without a byte sent");

        let error = ImportError::not_the_browser("Demo Browser");
        assert_eq!(error.kind, "unreadable");
        assert!(error.message.contains("Close Demo Browser completely"), "{}", error.message);
    }

    /// The answer must not depend on how quickly the browser takes the connection.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_listener_of_this_user_is_recognised_before_it_takes_the_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("address").port();
        // Nothing in the folder vouches for the listener, so it is the account that does.
        let folder = tempfile::tempdir().expect("folder");
        for _ in 0..20 {
            let stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.expect("connect");
            assert!(served_by_the_browser(&stream, folder.path()), "waiting to be accepted");
            let (_accepted, _) = listener.accept().await.expect("accept");
            assert!(served_by_the_browser(&stream, folder.path()), "accepted");
        }
    }

    /// The lock file as a running browser has it: open for writing, and gone when it closes.
    #[cfg(windows)]
    fn hold_lock_file(folder: &Path) -> std::fs::File {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 0x1;
        const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;
        std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
            .open(folder.join(RUNNING_FILE))
            .expect("lock file")
    }

    /// A browser that runs as administrator: its account cannot be looked up from Iris.
    #[cfg(windows)]
    #[tokio::test]
    async fn the_browser_that_holds_the_data_folder_is_asked_when_its_account_is_not_known() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let folder = tempfile::tempdir().expect("folder");
        let port_file = folder.path().join(ACTIVE_PORT_FILE);
        std::fs::write(&port_file, format!("{}\n{ENDPOINT}\n", address.port())).expect("port file");
        let stream = tokio::net::TcpStream::connect(address).await.expect("connect");
        let trusted = |known: bool| served_by_the_browser_with(&stream, folder.path(), |_, _| known);

        let held = hold_lock_file(folder.path());
        assert!(trusted(false), "it holds the lock file and published its address");

        // The port file of an earlier run: whoever listens now began after it was written.
        let file = std::fs::OpenOptions::new().write(true).open(&port_file).expect("port file");
        let earlier = std::time::SystemTime::now() - Duration::from_secs(60);
        file.set_modified(earlier).expect("an older port file");
        assert!(!trusted(false), "it did not listen when the address was published");
        assert!(trusted(true), "the account alone is enough");
        file.set_modified(std::time::SystemTime::now()).expect("a current port file");
        assert!(trusted(false));

        // Neither: a lock file nobody holds, and no lock file.
        drop(held);
        assert!(!folder.path().join(RUNNING_FILE).exists());
        assert!(!trusted(false), "no lock file");
        std::fs::write(folder.path().join(RUNNING_FILE), b"").expect("lock file");
        assert!(!trusted(false), "a lock file that is only there");
        assert!(trusted(true));
    }

    #[cfg(windows)]
    #[test]
    fn holding_the_lock_file_vouches_for_the_holder_only() {
        let folder = tempfile::tempdir().expect("folder");
        std::fs::write(folder.path().join(ACTIVE_PORT_FILE), "9222\n").expect("port file");
        let _held = hold_lock_file(folder.path());
        let this = std::process::id();
        assert!(is_browser_of(this, 1, folder.path()));
        // The operating system's own process does not hold it.
        assert!(!is_browser_of(4, 1, folder.path()));
        // A socket of unknown age is not known to be older than the port file.
        assert!(!is_browser_of(this, 0, folder.path()));
        // Without a port file nothing was published.
        std::fs::remove_file(folder.path().join(ACTIVE_PORT_FILE)).expect("remove");
        assert!(!is_browser_of(this, 1, folder.path()));
    }

    /// The time a socket was bound is what tells a process from a later one with its number.
    #[cfg(windows)]
    #[tokio::test]
    async fn the_table_says_which_process_listens_and_since_when() {
        use std::net::SocketAddr;
        use std::time::{SystemTime, UNIX_EPOCH};
        // Steps of 100 nanoseconds since 1601, give or take the system clock's own tick.
        let clock = || {
            let since_1970 = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock").as_nanos() / 100;
            i64::try_from(since_1970).expect("fits") + 116_444_736_000_000_000
        };
        const TICK: i64 = 1_000_000;
        let before = clock() - TICK;
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let after = clock() + TICK;
        tokio::time::sleep(Duration::from_millis(300)).await;
        let stream = tokio::net::TcpStream::connect(listener.local_addr().expect("address")).await.expect("connect");
        let (Ok(SocketAddr::V4(server)), Ok(SocketAddr::V4(client))) = (stream.peer_addr(), stream.local_addr()) else {
            panic!("an IPv4 connection");
        };
        let rows = port_owner::table().expect("table");
        let (pid, since) = port_owner::server_of(&rows, server, client).expect("this listener");
        assert_eq!(pid, std::process::id());
        assert!((before..=after).contains(&since), "{before} <= {since} <= {after}");
    }

    #[cfg(windows)]
    #[test]
    fn a_process_of_another_account_or_younger_than_the_socket_is_not_trusted() {
        use port_owner::runs_as_this_user;
        let this = std::process::id();
        assert!(runs_as_this_user(this, i64::MAX));
        // The number of a process that is gone can go to a process of this user: that one
        // was started after the socket was bound.
        assert!(!runs_as_this_user(this, 1));
        // The operating system's own process, which never runs as a user, and no process.
        assert!(!runs_as_this_user(4, i64::MAX));
        assert!(!runs_as_this_user(0, i64::MAX));
    }

    #[cfg(windows)]
    #[test]
    fn the_server_is_the_process_that_holds_both_the_connection_and_the_listener() {
        use port_owner::{server_of, Row, STATE_LISTEN};
        use std::net::{Ipv4Addr, SocketAddrV4};
        const ESTABLISHED: u32 = 5;
        let at = |port| SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
        let row = |state, local: SocketAddrV4, remote: SocketAddrV4, pid, since| Row {
            state,
            local_ip: u32::from_ne_bytes(local.ip().octets()),
            local_port: u32::from(local.port().to_be()),
            remote_ip: u32::from_ne_bytes(remote.ip().octets()),
            remote_port: u32::from(remote.port().to_be()),
            pid,
            since,
            module: [0; 16],
        };
        let nobody = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0);
        let (server, client) = (at(9222), at(50_000));
        let listening = |local, pid, since| row(STATE_LISTEN, local, nobody, pid, since);
        let served = |pid| row(ESTABLISHED, server, client, pid, 30);
        // Iris's own end of the connection says nothing about the server.
        let own_end = row(ESTABLISHED, client, server, 7, 30);

        assert_eq!(server_of(&[own_end, listening(server, 11, 20), served(11)], server, client), Some((11, 20)));
        // Listening on every address of the computer serves this one too.
        let everywhere = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 9222);
        assert_eq!(server_of(&[listening(everywhere, 11, 20), served(11)], server, client), Some((11, 20)));

        // A listener of one process does not vouch for a connection another one took.
        assert_eq!(server_of(&[listening(everywhere, 11, 20), served(12)], server, client), None);
        assert_eq!(server_of(&[listening(at(9223), 11, 20), served(11)], server, client), None);
        assert_eq!(server_of(&[listening(server, 11, 20)], server, client), None);
        assert_eq!(server_of(&[served(11)], server, client), None);
        // Two listeners under one process number: the older one decides, so a number that was
        // given out again is not hidden behind a new listener.
        let rows = [listening(everywhere, 11, 25), listening(server, 11, 20), served(11)];
        assert_eq!(server_of(&rows, server, client), Some((11, 20)));
    }

    fn chromium_source(folder: &Path) -> Source {
        Source {
            id: "demo".to_string(),
            name: "Demo Browser".to_string(),
            kind: SourceKind::Chromium,
            debugging_address: Some("demo://inspect/#remote-debugging".to_string()),
            location: folder.to_path_buf(),
        }
    }

    #[tokio::test]
    async fn a_cancel_while_the_port_file_is_read_makes_no_connection() {
        let folder = tempfile::tempdir().expect("folder");
        std::fs::write(folder.path().join(RUNNING_FILE), b"").expect("lock file");
        let source = chromium_source(folder.path());
        // A browser that is listening, with a valid port file.
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.expect("listen");
        let port = listener.local_addr().expect("address").port();
        let endpoint = move || Some((port, format!("{BROWSER_ENDPOINT_PREFIX}0a1b2c3d")));

        // Reading the port file stalls; the person cancels; then the file answers.
        let stop = CancellationToken::new();
        let stalled = |_: &Path| {
            stop.cancel();
            endpoint()
        };
        let outcome = read_chromium_with(&source, Duration::from_secs(5), &stop, stalled).await;
        assert_eq!(outcome.unwrap_err().kind, "cancelled");
        assert!(
            tokio::time::timeout(Duration::from_millis(300), listener.accept()).await.is_err(),
            "the browser was not contacted after the cancel"
        );

        // Without a cancel the very same endpoint is contacted, once.
        let stop = CancellationToken::new();
        let (outcome, accepted) = tokio::join!(
            read_chromium_with(&source, Duration::from_millis(400), &stop, |_: &Path| endpoint()),
            listener.accept()
        );
        assert!(accepted.is_ok(), "the connection was made");
        assert!(outcome.is_err(), "nothing answered behind it");
        assert!(tokio::time::timeout(Duration::from_millis(200), listener.accept()).await.is_err());
    }

    #[tokio::test]
    async fn each_state_of_a_chromium_browser_gets_its_own_error() {
        let wait = Duration::from_secs(5);
        let folder = tempfile::tempdir().expect("folder");
        let source = chromium_source(folder.path());
        let kind = |outcome: Result<ReadOutcome, ImportError>| outcome.err().map(|err| err.kind);

        // No lock file: the browser is not running (the file exists on Windows only).
        if cfg!(windows) {
            assert_eq!(kind(read_chromium(&source, wait, &CancellationToken::new()).await), Some("not_running"));
        }
        std::fs::write(folder.path().join(RUNNING_FILE), b"").expect("lock file");

        // Running, no port file: the switch is off.
        let error = read_chromium(&source, wait, &CancellationToken::new()).await.err().expect("error");
        assert_eq!(error.kind, "debugging_off");
        assert!(error.message.contains("demo://inspect/#remote-debugging"));
        assert!(error.message.contains("Iris does not switch it on"));

        // A port file that is not one.
        std::fs::write(folder.path().join(ACTIVE_PORT_FILE), "9222\n/json/version\n").expect("port file");
        assert_eq!(kind(read_chromium(&source, wait, &CancellationToken::new()).await), Some("debugging_off"));

        // A port file left behind: nothing listens.
        let free = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = free.local_addr().expect("address").port();
        drop(free);
        std::fs::write(folder.path().join(ACTIVE_PORT_FILE), format!("{port}\n{ENDPOINT}\n")).expect("port file");
        assert_eq!(kind(read_chromium(&source, wait, &CancellationToken::new()).await), Some("debugging_off"));

        // The prompt was declined.
        let declined = fake_browser(Endpoint::Declines).await;
        std::fs::write(folder.path().join(ACTIVE_PORT_FILE), format!("{}\n{ENDPOINT}\n", declined.port)).expect("port file");
        assert_eq!(kind(read_chromium(&source, wait, &CancellationToken::new()).await), Some("declined"));

        // The prompt was not answered.
        let silent = fake_browser(Endpoint::Silent).await;
        std::fs::write(folder.path().join(ACTIVE_PORT_FILE), format!("{}\n{ENDPOINT}\n", silent.port)).expect("port file");
        assert_eq!(kind(read_chromium(&source, Duration::from_millis(200), &CancellationToken::new()).await), Some("timed_out"));

        // Accepted.
        let browser = fake_browser(Endpoint::Answers).await;
        std::fs::write(folder.path().join(ACTIVE_PORT_FILE), format!("{}\n{ENDPOINT}\n", browser.port)).expect("port file");
        let outcome = read_chromium(&source, wait, &CancellationToken::new()).await.expect("cookies");
        assert_eq!((outcome.cookies.len(), outcome.skipped), (2, 1));
        // Reading changed nothing in the browser's folder.
        let mut names: Vec<String> = std::fs::read_dir(folder.path())
            .expect("list")
            .map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, vec![ACTIVE_PORT_FILE.to_string(), RUNNING_FILE.to_string()]);
    }

    // --- Detection ---

    #[test]
    fn browsers_are_found_by_their_data_folders() {
        let home = tempfile::tempdir().expect("folder");
        let local = home.path().join("Local");
        let roaming = home.path().join("Roaming");
        std::fs::create_dir_all(local.join("Google").join("Chrome").join("User Data")).expect("folder");
        std::fs::create_dir_all(local.join("Microsoft").join("Edge").join("User Data")).expect("folder");
        std::fs::create_dir_all(roaming.join("Opera Software").join("Opera Stable")).expect("folder");
        let firefox = roaming.join("Mozilla").join("Firefox");
        let profile = firefox.join("Profiles").join("abcd1234.default-release");
        std::fs::create_dir_all(&profile).expect("folder");
        std::fs::create_dir_all(firefox.join("Profiles").join("efgh5678.empty")).expect("folder");
        std::fs::write(profile.join(FIREFOX_COOKIE_FILE), b"").expect("cookie file");
        // A profile kept somewhere else, named by its full path.
        let elsewhere = home.path().join("other-disk").join("wxyz9876.elsewhere");
        std::fs::create_dir_all(&elsewhere).expect("folder");
        std::fs::write(elsewhere.join(FIREFOX_COOKIE_FILE), b"").expect("cookie file");
        std::fs::write(
            firefox.join("profiles.ini"),
            format!(
                "[Install0123456789ABCDEF]\nDefault=Profiles/abcd1234.default-release\nLocked=1\n\n\
                 [Profile1]\nName=empty\nIsRelative=1\nPath=Profiles/efgh5678.empty\n\n\
                 [Profile0]\nName=default-release\nIsRelative=1\nPath=Profiles/abcd1234.default-release\nDefault=1\n\n\
                 [Profile2]\nName=elsewhere\nIsRelative=0\nPath={}\n\n\
                 [General]\nStartWithLastProfile=1\nVersion=2\n",
                elsewhere.display()
            ),
        )
        .expect("profiles.ini");

        let roots = Roots { local: Some(local), roaming: Some(roaming) };
        let sources = detect_sources(&roots);
        let found: Vec<(&str, SourceKind)> =
            sources.iter().map(|source| (source.name.as_str(), source.kind)).collect();
        assert_eq!(
            found,
            vec![
                ("Google Chrome", SourceKind::Chromium),
                ("Microsoft Edge", SourceKind::Chromium),
                ("Opera", SourceKind::Chromium),
                // The profile without a cookie file is not offered.
                ("Firefox (default-release)", SourceKind::Firefox),
                ("Firefox (elsewhere)", SourceKind::Firefox),
            ]
        );
        assert_eq!(sources[0].id, "chrome");
        assert_eq!(sources[0].debugging_address.as_deref(), Some("chrome://inspect/#remote-debugging"));
        assert_eq!(sources[1].debugging_address.as_deref(), Some("edge://inspect/#remote-debugging"));
        assert_eq!(sources[3].debugging_address, None);
        assert_eq!(sources[3].location, profile.join(FIREFOX_COOKIE_FILE));
        assert_eq!(sources[4].location, elsewhere.join(FIREFOX_COOKIE_FILE));

        // A Firefox id is opaque, differs per profile, and is the same on the next detection,
        // which is how a read finds the profile again.
        for source in &sources[3..] {
            let digits = source.id.strip_prefix("firefox-").expect("prefix");
            assert!(digits.len() == 16 && digits.chars().all(|c| c.is_ascii_hexdigit()), "{}", source.id);
        }
        assert_ne!(sources[3].id, sources[4].id);
        let again = detect_sources(&roots);
        assert_eq!(again[3].id, sources[3].id);
        assert_eq!(again[4].id, sources[4].id);

        // What the interface is sent names no folder: not a browser's, and not a Firefox
        // profile's, whether the profile list gives it as a relative or as a full path.
        let json = serde_json::to_string(&sources).expect("serialize");
        for private in ["location", "User Data", "Profiles", "abcd1234", "other-disk", "wxyz9876", "cookies.sqlite"] {
            assert!(!json.contains(private), "{private} must not be sent to the interface: {json}");
        }
        let home_text = home.path().to_string_lossy().replace('\\', "\\\\");
        assert!(!json.contains(home_text.as_str()));
        assert!(json.contains("\"debuggingAddress\":\"chrome://inspect/#remote-debugging\""));
        assert!(json.contains("\"kind\":\"firefox\""));

        assert!(detect_sources(&Roots::default()).is_empty());
    }

    #[test]
    fn firefox_profiles_are_read_from_the_profile_list() {
        let profiles = parse_firefox_profiles(
            "[Profile0]\r\nName=work\r\nIsRelative=1\r\nPath=Profiles/aaaa1111.work\r\n\r\n\
             [Profile1]\r\nName=elsewhere\r\nIsRelative=0\r\nPath=D:\\profiles\\bbbb2222.elsewhere\r\n\r\n\
             [Profile2]\r\nName=no-path\r\n\r\n[General]\r\nPath=ignored\r\n",
        );
        assert_eq!(
            profiles,
            vec![
                FirefoxProfile { name: "work".into(), path: "Profiles/aaaa1111.work".into(), relative: true },
                FirefoxProfile {
                    name: "elsewhere".into(),
                    path: "D:\\profiles\\bbbb2222.elsewhere".into(),
                    relative: false
                },
            ]
        );
    }

    // --- Firefox: a generated cookie file ---

    /// The table as Firefox creates it.
    const MOZ_COOKIES: &str = "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, \
        originAttributes TEXT NOT NULL DEFAULT '', name TEXT, value TEXT, host TEXT, path TEXT, \
        expiry INTEGER, lastAccessed INTEGER, creationTime INTEGER, isSecure INTEGER, \
        isHttpOnly INTEGER, inBrowserElement INTEGER DEFAULT 0, sameSite INTEGER DEFAULT 0, \
        schemeMap INTEGER DEFAULT 0, isPartitionedAttributeSet INTEGER DEFAULT 0, \
        CONSTRAINT moz_uniqueid UNIQUE (name, host, path, originAttributes))";

    #[allow(clippy::too_many_arguments)]
    fn add_row(
        db: &rusqlite::Connection,
        attributes: &str,
        name: &str,
        host: &str,
        expiry: i64,
        secure: bool,
        http_only: bool,
        same_site: i64,
    ) {
        db.execute(
            "INSERT INTO moz_cookies (originAttributes, name, value, host, path, expiry, lastAccessed, \
             creationTime, isSecure, isHttpOnly, sameSite) VALUES (?1, ?2, ?3, ?4, '/', ?5, 0, 0, ?6, ?7, ?8)",
            rusqlite::params![attributes, name, SECRET, host, expiry, secure, http_only, same_site],
        )
        .expect("insert");
    }

    fn firefox_file(folder: &Path) -> (PathBuf, rusqlite::Connection) {
        let file = folder.join(FIREFOX_COOKIE_FILE);
        let db = rusqlite::Connection::open(&file).expect("create");
        db.execute(MOZ_COOKIES, []).expect("table");
        add_row(&db, "", "session", ".maple-forum.example", NOW + 3600, true, true, 1);
        add_row(&db, "", "prefs", "www.maple-forum.example", NOW + 3600, false, false, 0);
        add_row(&db, "", "strict", "harbor-bank.example", (NOW + 3600) * 1000, true, true, 2);
        add_row(&db, "", "unset", "zebra-news.example", NOW + 3600, true, false, 256);
        add_row(&db, "", "old", "zebra-news.example", NOW - 10, true, false, 0);
        add_row(&db, "^userContextId=2", "container", ".maple-forum.example", NOW + 3600, true, true, 1);
        add_row(
            &db,
            "^partitionKey=%28https%2Cmaple-forum.example%29",
            "framed",
            ".widgets.example",
            NOW + 3600,
            true,
            true,
            0,
        );
        (file, db)
    }

    fn folder_listing(folder: &Path) -> Vec<(String, u64)> {
        let mut entries: Vec<(String, u64)> = std::fs::read_dir(folder)
            .expect("list")
            .map(|entry| {
                let entry = entry.expect("entry");
                (entry.file_name().to_string_lossy().into_owned(), entry.metadata().expect("metadata").len())
            })
            .collect();
        entries.sort();
        entries
    }

    #[test]
    fn the_firefox_cookie_file_is_read_without_changing_it() {
        let folder = tempfile::tempdir().expect("folder");
        let (file, db) = firefox_file(folder.path());
        drop(db);
        let before = folder_listing(folder.path());

        let outcome = read_firefox_file(&file, NOW).expect("read");
        assert_eq!(outcome.skipped, 3, "expired, container and partitioned cookies are left out");
        let rows: Vec<(&str, &str, Option<i64>, bool, bool, Option<SameSite>)> = outcome
            .cookies
            .iter()
            .map(|c| (c.name.as_str(), c.domain.as_str(), c.expires, c.secure, c.http_only, c.same_site))
            .collect();
        assert_eq!(
            rows,
            vec![
                ("session", ".maple-forum.example", Some(NOW + 3600), true, true, Some(SameSite::Lax)),
                ("prefs", "www.maple-forum.example", Some(NOW + 3600), false, false, Some(SameSite::None)),
                // An expiry in milliseconds is the same moment.
                ("strict", "harbor-bank.example", Some(NOW + 3600), true, true, Some(SameSite::Strict)),
                ("unset", "zebra-news.example", Some(NOW + 3600), true, false, None),
            ]
        );
        assert!(outcome.cookies.iter().all(|cookie| cookie.value == SECRET));
        // No copy, no journal, no lock file: the folder is as it was.
        assert_eq!(folder_listing(folder.path()), before);
    }

    #[test]
    fn firefox_can_be_running_while_its_cookies_are_read() {
        let folder = tempfile::tempdir().expect("folder");
        let (file, db) = firefox_file(folder.path());
        // As Firefox holds it: a write-ahead log with changes that are not in the file yet.
        let mode: String = db.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0)).expect("mode");
        assert_eq!(mode, "wal");
        db.execute_batch("PRAGMA wal_autocheckpoint = 0").expect("no checkpoints");
        add_row(&db, "", "fresh", "new-site.example", NOW + 3600, true, true, 1);
        assert!(std::fs::metadata(sibling(&file, "-wal")).expect("log").len() > 0);

        let outcome = read_firefox_file(&file, NOW).expect("read");
        assert!(
            outcome.cookies.iter().any(|cookie| cookie.name == "fresh"),
            "a cookie that is only in the log is read too"
        );
        assert_eq!(outcome.cookies.len(), 5);
        // The other program still writes afterwards.
        add_row(&db, "", "later", "new-site.example", NOW + 3600, true, true, 1);
    }

    /// A cookie file as Firefox holds it while it runs: in write-ahead mode, with a sign-out
    /// (a deleted cookie) and a replaced value that are only in the log so far.
    fn firefox_file_with_changes_in_the_log(folder: &Path) -> (PathBuf, rusqlite::Connection) {
        let (file, db) = firefox_file(folder);
        let mode: String = db.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0)).expect("mode");
        assert_eq!(mode, "wal");
        db.execute_batch("PRAGMA wal_autocheckpoint = 0").expect("no checkpoints");
        db.execute("DELETE FROM moz_cookies WHERE name = 'session'", []).expect("delete");
        db.execute("UPDATE moz_cookies SET value = 'replaced' WHERE name = 'strict'", []).expect("update");
        assert!(std::fs::metadata(sibling(&file, "-wal")).expect("log").len() > 0);
        (file, db)
    }

    #[test]
    fn a_cookie_firefox_deleted_or_replaced_in_its_log_is_not_offered() {
        let folder = tempfile::tempdir().expect("folder");
        let (file, _firefox) = firefox_file_with_changes_in_the_log(folder.path());
        // The main file alone still holds the old rows.
        let stale = query_firefox(&sqlite_read_only_uri(&file, true), NOW).expect("the file as it is on disk").0;
        assert!(stale.iter().any(|cookie| cookie.name == "session"));

        let outcome = read_firefox_file(&file, NOW).expect("read");
        assert!(
            outcome.cookies.iter().all(|cookie| cookie.name != "session"),
            "a sign-in Firefox has deleted must not come back"
        );
        let strict = outcome.cookies.iter().find(|cookie| cookie.name == "strict").expect("still there");
        assert_eq!(strict.value, "replaced", "the current value, not the superseded one");
    }

    #[test]
    fn a_log_that_cannot_be_read_consistently_is_an_error_not_an_old_answer() {
        let source = tempfile::tempdir().expect("folder");
        let (file, _firefox) = firefox_file_with_changes_in_the_log(source.path());
        // The file and its log without the shared-memory index: Firefox did not close cleanly.
        let folder = tempfile::tempdir().expect("folder");
        let copy = folder.path().join(FIREFOX_COOKIE_FILE);
        std::fs::copy(&file, &copy).expect("copy file");
        std::fs::copy(sibling(&file, "-wal"), sibling(&copy, "-wal")).expect("copy log");
        let before = folder_listing(folder.path());

        let error = read_firefox_file(&copy, NOW).unwrap_err();
        assert!(error.contains("not in its cookie file yet"), "{error}");
        assert!(error.contains("try again"));
        assert!(!error.contains(SECRET));
        // Nothing was created beside the file to get at the log.
        assert_eq!(folder_listing(folder.path()), before);
    }

    /// Every file of a folder with its content.
    fn folder_contents(folder: &Path) -> Vec<(String, Vec<u8>)> {
        let mut entries: Vec<(String, Vec<u8>)> = std::fs::read_dir(folder)
            .expect("list")
            .map(|entry| {
                let entry = entry.expect("entry");
                (entry.file_name().to_string_lossy().into_owned(), std::fs::read(entry.path()).expect("content"))
            })
            .collect();
        entries.sort();
        entries
    }

    /// The cookie file, log and index of a running browser, copied as they are: what is left
    /// when the browser is gone without having closed the file.
    fn firefox_leftovers(folder: &Path) -> PathBuf {
        let source = tempfile::tempdir().expect("folder");
        let (file, _firefox) = firefox_file_with_changes_in_the_log(source.path());
        let copy = folder.join(FIREFOX_COOKIE_FILE);
        for suffix in ["", "-wal", "-shm"] {
            std::fs::copy(sibling(&file, suffix), sibling(&copy, suffix)).expect("copy");
        }
        copy
    }

    #[test]
    fn an_index_left_without_its_log_is_refused_and_nothing_is_written_beside_it() {
        let folder = tempfile::tempdir().expect("folder");
        let file = firefox_leftovers(folder.path());
        std::fs::remove_file(sibling(&file, "-wal")).expect("no log");
        let before = folder_contents(folder.path());
        assert_eq!(before.len(), 2, "the cookie file and a stale index");

        let error = read_firefox_file(&file, NOW).unwrap_err();
        assert!(error.contains("Start Firefox, close it again"), "{error}");
        assert!(!error.contains(SECRET));
        // No log was created, and the index is byte for byte what it was.
        assert_eq!(folder_contents(folder.path()), before);
    }

    #[test]
    fn a_log_and_index_left_behind_are_read_without_being_rebuilt() {
        let folder = tempfile::tempdir().expect("folder");
        let file = firefox_leftovers(folder.path());
        let before = folder_contents(folder.path());
        assert_eq!(before.len(), 3);

        let outcome = read_firefox_file(&file, NOW).expect("the log is read with the index as it is");
        assert!(
            outcome.cookies.iter().all(|cookie| cookie.name != "session"),
            "the deletion in the log is honoured"
        );
        let strict = outcome.cookies.iter().find(|cookie| cookie.name == "strict").expect("still there");
        assert_eq!(strict.value, "replaced");
        // Names, sizes and contents: the reader initialised and created nothing.
        assert_eq!(folder_contents(folder.path()), before);
    }

    #[test]
    fn a_live_read_changes_no_file_beside_the_cookie_file() {
        let folder = tempfile::tempdir().expect("folder");
        let (file, _firefox) = firefox_file_with_changes_in_the_log(folder.path());
        let before = folder_listing(folder.path());
        read_firefox_file(&file, NOW).expect("read");
        assert_eq!(folder_listing(folder.path()), before);
    }

    #[test]
    fn an_empty_cookie_file_is_refused_and_its_log_is_left_alone() {
        let folder = tempfile::tempdir().expect("folder");
        let file = firefox_leftovers(folder.path());
        // A damaged or half-restored profile: no pages in the cookie file, a log beside it.
        std::fs::write(&file, b"").expect("empty the cookie file");
        let before = folder_contents(folder.path());
        assert!(before.iter().any(|(name, content)| name.ends_with("-wal") && !content.is_empty()));

        let error = read_firefox_file(&file, NOW).unwrap_err();
        assert!(error.contains("is empty"), "{error}");
        // The database was never opened: the log, the index and the file are what they were.
        assert_eq!(folder_contents(folder.path()), before);

        // The same without anything beside it.
        let alone = tempfile::tempdir().expect("folder");
        let file = alone.path().join(FIREFOX_COOKIE_FILE);
        std::fs::write(&file, b"").expect("empty file");
        assert!(read_firefox_file(&file, NOW).unwrap_err().contains("is empty"));
        assert_eq!(folder_listing(alone.path()), vec![(FIREFOX_COOKIE_FILE.to_string(), 0)]);
    }

    #[test]
    fn a_live_read_that_fails_leaves_every_file_as_it_was() {
        let folder = tempfile::tempdir().expect("folder");
        let file = firefox_leftovers(folder.path());
        // The cookie file is no database any more; its log and index are real.
        std::fs::write(&file, vec![b'x'; 8192]).expect("damage the cookie file");
        let before = folder_contents(folder.path());

        let error = read_firefox_file(&file, NOW).unwrap_err();
        assert!(error.contains("close Firefox and try again"), "{error}");
        assert!(!error.contains(SECRET));
        assert_eq!(folder_contents(folder.path()), before);
    }

    /// While the files beside the cookie file are held, nobody can take them away: not
    /// another program, and not the database library, which deletes the log of a database
    /// it finds without pages.
    #[cfg(windows)]
    #[test]
    fn the_log_and_index_cannot_be_removed_or_replaced_while_they_are_read() {
        use std::cell::Cell;
        let folder = tempfile::tempdir().expect("folder");
        let file = firefox_leftovers(folder.path());
        let log = sibling(&file, "-wal");
        let index = sibling(&file, "-shm");
        let aside = folder.path().join("moved-aside");
        let before = folder_contents(folder.path());

        // Another program tries to move the log away and delete the index at the worst
        // moment: after Iris has looked at them, before the database is opened.
        let moved = Cell::new(None);
        let deleted = Cell::new(None);
        let meddle = || {
            moved.set(Some(std::fs::rename(&log, &aside).is_ok()));
            deleted.set(Some(std::fs::remove_file(&index).is_ok()));
            true
        };
        let outcome = read_firefox_file_with(&file, NOW, &file_stamp, &meddle).expect("read");
        assert_eq!(moved.get(), Some(false), "the log could not be renamed away");
        assert_eq!(deleted.get(), Some(false), "the index could not be deleted");
        assert!(
            outcome.cookies.iter().all(|cookie| cookie.name != "session"),
            "so the deletion in the log is honoured"
        );
        assert_eq!(folder_contents(folder.path()), before);

        // The cookie file loses its pages at that same moment. The database library would
        // delete the log of such a database; held, the log stays.
        let emptied = || {
            std::fs::write(&file, b"").expect("empty the cookie file");
            true
        };
        let _ = read_firefox_file_with(&file, NOW, &file_stamp, &emptied);
        let after = folder_contents(folder.path());
        let content = |all: &[(String, Vec<u8>)], suffix: &str| {
            all.iter().find(|(name, _)| name.ends_with(suffix)).map(|(_, content)| content.clone())
        };
        assert_eq!(content(&after, "-wal"), content(&before, "-wal"), "the log is byte for byte what it was");
        assert_eq!(content(&after, "-shm"), content(&before, "-shm"));

        // Once the read is over the files are free again.
        std::fs::rename(&log, &aside).expect("released after the read");
    }

    #[test]
    fn a_firefox_read_cancelled_before_it_ran_opens_no_database() {
        // With files beside the cookie file, and without.
        let live = tempfile::tempdir().expect("folder");
        let with_log = firefox_leftovers(live.path());
        let plain = tempfile::tempdir().expect("folder");
        let (alone, db) = firefox_file(plain.path());
        drop(db);
        for (folder, file) in [(live.path(), &with_log), (plain.path(), &alone)] {
            let before = folder_contents(folder);
            let error = read_firefox_file_with(file, NOW, &file_stamp, &|| false).unwrap_err();
            assert!(error.contains("cancelled"), "{error}");
            assert_eq!(folder_contents(folder), before);
        }
    }

    #[tokio::test]
    async fn a_cancelled_firefox_read_answers_cancelled_and_reads_nothing() {
        let folder = tempfile::tempdir().expect("folder");
        let (file, db) = firefox_file(folder.path());
        drop(db);
        let source = Source {
            id: "firefox-0a1b2c3d4e5f6071".to_string(),
            name: "Firefox".to_string(),
            kind: SourceKind::Firefox,
            debugging_address: None,
            location: file,
        };
        // Not cancelled: read.
        let outcome = read_firefox(&source, &CancellationToken::new()).await.expect("read");
        assert!(outcome.cookies.iter().any(|cookie| cookie.name == "session"));
        // Cancelled while the work waited for a thread: the database is not opened.
        let stop = CancellationToken::new();
        stop.cancel();
        assert_eq!(read_firefox(&source, &stop).await.unwrap_err().kind, "cancelled");
    }

    #[test]
    fn a_log_that_cannot_be_examined_is_not_taken_for_a_missing_log() {
        let source = tempfile::tempdir().expect("folder");
        let (live, _firefox) = firefox_file_with_changes_in_the_log(source.path());
        // The file with a pending deletion in its log, no index: Firefox did not close cleanly.
        let folder = tempfile::tempdir().expect("folder");
        let file = folder.path().join(FIREFOX_COOKIE_FILE);
        std::fs::copy(&live, &file).expect("copy file");
        let log = sibling(&file, "-wal");
        std::fs::copy(sibling(&live, "-wal"), &log).expect("copy log");
        let before = folder_contents(folder.path());

        // The log is there, but the file system will not say anything about it.
        let denied = |path: &Path| {
            if path == log {
                Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
            } else {
                file_stamp(path)
            }
        };
        let error = read_firefox_file_with(&file, NOW, &denied, &|| true).unwrap_err();
        assert!(error.contains("could not be examined"), "{error}");
        assert!(error.contains("close Firefox and try again"), "{error}");
        assert_eq!(folder_contents(folder.path()), before);

        // A log that really is missing is a different thing: the file alone is the truth.
        std::fs::remove_file(&log).expect("remove log");
        let outcome = read_firefox_file_with(&file, NOW, &file_stamp, &|| true).expect("read");
        assert!(outcome.cookies.iter().any(|cookie| cookie.name == "session"));
    }

    #[test]
    fn a_file_that_cannot_be_examined_after_the_read_fails_the_read() {
        use std::cell::Cell;
        let folder = tempfile::tempdir().expect("folder");
        let (file, db) = firefox_file(folder.path());
        drop(db);
        let log = sibling(&file, "-wal");
        // Looked at twice: before the read (absent) and after it (no answer).
        let looks = Cell::new(0);
        let denied_later = |path: &Path| {
            if path == log {
                looks.set(looks.get() + 1);
                if looks.get() > 1 {
                    return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
                }
            }
            file_stamp(path)
        };
        let error = read_firefox_file_with(&file, NOW, &denied_later, &|| true).unwrap_err();
        assert!(error.contains("could not be examined"), "{error}");
        assert_eq!(looks.get(), 2);

        // The cookie file itself not answering is no better.
        let no_file = |path: &Path| {
            if path == file {
                Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
            } else {
                file_stamp(path)
            }
        };
        assert!(read_firefox_file_with(&file, NOW, &no_file, &|| true).unwrap_err().contains("could not be examined"));
    }

    #[test]
    fn a_live_cookie_file_that_cannot_be_joined_is_an_error_not_an_old_answer() {
        let folder = tempfile::tempdir().expect("folder");
        let (file, db) = firefox_file(folder.path());
        drop(db);
        // An index beside the file says a browser has it open, but this one is no index.
        std::fs::write(sibling(&file, "-shm"), b"not an index").expect("index");
        std::fs::write(sibling(&file, "-wal"), b"not a log either").expect("log");
        match read_firefox_file(&file, NOW) {
            // Unreadable alongside: refused, with the way out.
            Err(error) => assert!(error.contains("close Firefox and try again"), "{error}"),
            // Or the database library saw through the stray files and read the live state,
            // which is consistent as well. What must not happen is a silent read past them.
            Ok(outcome) => assert_eq!(outcome.cookies.len(), 4),
        }
    }

    #[test]
    fn an_older_firefox_table_without_the_newer_columns_is_read() {
        let folder = tempfile::tempdir().expect("folder");
        let file = folder.path().join(FIREFOX_COOKIE_FILE);
        let db = rusqlite::Connection::open(&file).expect("create");
        db.execute(
            "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, name TEXT, value TEXT, host TEXT, \
             path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER)",
            [],
        )
        .expect("table");
        db.execute(
            "INSERT INTO moz_cookies (name, value, host, path, expiry, isSecure, isHttpOnly) \
             VALUES ('session', ?1, '.maple-forum.example', '/', ?2, 1, 1)",
            rusqlite::params![SECRET, NOW + 60],
        )
        .expect("insert");
        drop(db);
        let outcome = read_firefox_file(&file, NOW).expect("read");
        assert_eq!(outcome.cookies.len(), 1);
        assert_eq!(outcome.cookies[0].same_site, None);
    }

    #[test]
    fn a_file_that_is_not_a_cookie_file_is_an_error_without_content() {
        let folder = tempfile::tempdir().expect("folder");
        let missing = folder.path().join(FIREFOX_COOKIE_FILE);
        assert!(read_firefox_file(&missing, NOW).unwrap_err().contains("not found"));
        std::fs::write(&missing, format!("not a database {SECRET}")).expect("write");
        let error = read_firefox_file(&missing, NOW).unwrap_err();
        assert!(error.contains("could not be opened"));
        assert!(!error.contains(SECRET));
    }

    #[test]
    fn a_path_becomes_a_read_only_database_address() {
        assert_eq!(
            sqlite_read_only_uri(Path::new("C:\\data\\demo profile\\cookies.sqlite"), false),
            "file:/C:/data/demo profile/cookies.sqlite?mode=ro&readonly_shm=1"
        );
        assert_eq!(
            sqlite_read_only_uri(Path::new("/home/demo/100%#1?/cookies.sqlite"), true),
            "file:/home/demo/100%25%231%3f/cookies.sqlite?mode=ro&immutable=1"
        );
        assert_eq!(
            sqlite_read_only_uri(Path::new("\\\\files\\share\\cookies.sqlite"), true),
            "file:////files/share/cookies.sqlite?mode=ro&immutable=1"
        );
    }

    #[test]
    fn a_cookie_that_cannot_be_written_is_not_usable() {
        assert!(cookie(".maple-forum.example", "a").usable(NOW));
        assert!(!cookie(".maple-forum.example", "").usable(NOW));
        assert!(!cookie(".", "a").usable(NOW));
        assert!(!cookie("www.maple-forum.example.", "a").usable(NOW));
        let mut expired = cookie(".maple-forum.example", "a");
        expired.expires = Some(NOW);
        assert!(!expired.usable(NOW));
        let mut session = cookie(".maple-forum.example", "a");
        session.expires = None;
        assert!(session.usable(NOW));
    }

    #[test]
    fn the_messages_say_what_to_do() {
        let off = ImportError::debugging_off("Demo Browser", "demo://inspect/#remote-debugging");
        assert!(off.message.contains("Allow remote debugging"));
        assert!(ImportError::not_running("Demo Browser").message.contains("is not running"));
        assert!(ImportError::declined("Demo Browser").message.contains("Nothing was read"));
        assert!(ImportError::no_cookies("Demo Browser").message.contains("no cookies"));
        if cfg!(windows) {
            assert_eq!(unavailable_reason(), None);
        } else {
            assert!(unavailable_reason().unwrap().contains("not available on macOS"));
        }
    }
}
