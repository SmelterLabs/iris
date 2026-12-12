//! The Browser tab of the workspace rail: one web page shown in a native webview that is a
//! child of the main window.
//!
//! The page is not part of the Iris interface. It runs in a webview of its own (label
//! [`PANE_LABEL`]) with its own engine and its own data folder, so sign-ins made there persist
//! across restarts and never touch the main window's profile or the user's own browser. The
//! webview exists only while the Browser tab is mounted: the tab creates it when it is first
//! shown and destroys it when the rail closes, and with it the engine's processes.
//!
//! Rules a change must keep:
//!
//! - **The page gets no Iris commands.** The webview is listed in no capability, the command
//!   handler in `lib.rs` refuses every webview but `main`, and the pane is not allowed to
//!   navigate to the address the Iris interface itself is served from.
//! - **Only `http://` and `https://` pages.** A page that asks for a new window is shown in the
//!   pane instead; a download is cancelled and reported, never saved silently.
//! - **Engine options are fixed when the engine starts.** Changing them means closing the
//!   webview, waiting for its engine to exit and creating it again ([`restart`]).
//!
//! The functions in the "API for other modules" section are what the extension and sign-in
//! import modules call; they do not need to touch anything else in this file.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, Url};

/// Label of the main window and of its own webview.
pub const MAIN_LABEL: &str = "main";
/// Label of the pane's webview. It appears in no capability file.
pub const PANE_LABEL: &str = "web-pane";
/// Sent to the main webview whenever the page, its title or its history changes.
pub const STATE_EVENT: &str = "iris://browser-state";
/// Sent to the main webview when the pane refused something the user should know about.
pub const NOTICE_EVENT: &str = "iris://browser-notice";
/// What the pane shows before an address was entered.
pub const BLANK_URL: &str = "about:blank";

/// Folder below the browser root that holds everything the engine stores for sites.
const PROFILE_DIR: &str = "profile";
/// Folder name of the browser root inside the Iris data directory.
const ROOT_DIR: &str = "browser";

// --- Engine options -------------------------------------------------------------------------

/// What the engine is started with. Fixed for the lifetime of one webview.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EngineOptions {
    /// Whether the engine starts with extension support. Off unless an extension was added.
    pub extensions_enabled: bool,
    /// Unpacked extension folders to load, each holding a `manifest.json`. Ignored while
    /// `extensions_enabled` is false. An extension the profile still remembers from an
    /// earlier start that is not in this list is removed from the profile.
    pub extension_dirs: Vec<PathBuf>,
}

/// An extension the running engine loaded from one of [`EngineOptions::extension_dirs`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadedExtension {
    /// The folder it was loaded from, as it was given in the options.
    pub dir: PathBuf,
    /// The id the engine gave it: the host of its `chrome-extension://<id>/` pages.
    pub id: String,
}

// --- Geometry -------------------------------------------------------------------------------

/// Where the pane sits inside the main window's client area, in logical (CSS) pixels.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Bounds {
    /// Largest edge a pane is given; a guard against nonsense from a broken layout.
    const MAX_EDGE: f64 = 20_000.0;

    /// Whole, finite, non-negative pixels. A pane is never smaller than one pixel, because
    /// an engine given an empty rectangle keeps its previous size.
    pub fn sanitized(self) -> Bounds {
        let clean = |value: f64, min: f64| {
            if value.is_finite() {
                value.round().clamp(min, Self::MAX_EDGE)
            } else {
                min
            }
        };
        Bounds {
            x: clean(self.x, 0.0),
            y: clean(self.y, 0.0),
            width: clean(self.width, 1.0),
            height: clean(self.height, 1.0),
        }
    }

    fn hidden() -> Bounds {
        Bounds { x: 0.0, y: 0.0, width: 1.0, height: 1.0 }
    }
}

// --- What the interface is told -------------------------------------------------------------

/// The state of the pane as the toolbar shows it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneSnapshot {
    /// Whether a webview exists.
    pub open: bool,
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    /// Set on a closed snapshot when the page was closed for good because its engine could
    /// not be brought up as asked: the reason. A page that is closed only to be started
    /// again reports a closed snapshot without it.
    pub failure: Option<String>,
}

/// Something the pane refused, shown above the page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneNotice {
    /// `download_blocked`, `scheme_blocked` or `own_address_blocked`.
    pub kind: &'static str,
    /// The address the notice is about. For a download it can be opened in the system browser.
    pub url: String,
}

/// Whether this build can show a page at all, and where it keeps the page's data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserSupport {
    pub available: bool,
    /// Why not, in a sentence, when `available` is false.
    pub reason: Option<String>,
    /// Folder that holds cookies, storage and cache of the pane.
    pub data_dir: String,
}

// --- Address rules --------------------------------------------------------------------------

/// What happens to an address a page, or the user, wants the pane to go to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Destination {
    /// Shown in the pane.
    Pane,
    /// Handed to the operating system (a mail or telephone link).
    System,
    /// Refused.
    Refused,
}

/// The origins the Iris interface itself is served from. The pane never goes there: a page
/// loaded from them would count as part of Iris.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AppOrigins {
    /// Development server origin (scheme, host, port), when running against one.
    pub dev: Option<(String, String, Option<u16>)>,
}

impl AppOrigins {
    pub fn of(app: &AppHandle) -> Self {
        let dev = if tauri::is_dev() {
            app.config().build.dev_url.as_ref().and_then(origin_parts)
        } else {
            None
        };
        Self { dev }
    }

    /// Whether `url` is served by Iris itself: the app's own `*.localhost` protocol hosts,
    /// or the development server.
    pub fn contains(&self, url: &Url) -> bool {
        let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
        if host == "tauri.localhost" || host == "ipc.localhost" || host == "asset.localhost" {
            return true;
        }
        if matches!(url.scheme(), "tauri" | "ipc" | "asset") {
            return true;
        }
        match (&self.dev, origin_parts(url)) {
            (Some(dev), Some(candidate)) => *dev == candidate,
            _ => false,
        }
    }
}

fn origin_parts(url: &Url) -> Option<(String, String, Option<u16>)> {
    let host = url.host_str()?.to_ascii_lowercase();
    // `localhost` and the loopback addresses name the same server.
    let host = match host.as_str() {
        "127.0.0.1" | "[::1]" => "localhost".to_string(),
        _ => host,
    };
    Some((url.scheme().to_string(), host, url.port_or_known_default()))
}

/// Where an address goes. `extensions` allows the engine's own extension pages, which exist
/// only while extension support is on.
pub fn destination_for(url: &Url, origins: &AppOrigins, extensions: bool) -> Destination {
    match url.scheme() {
        "http" | "https" => {
            if origins.contains(url) {
                Destination::Refused
            } else {
                Destination::Pane
            }
        }
        "about" if url.as_str() == BLANK_URL => Destination::Pane,
        "chrome-extension" | "extension" if extensions => Destination::Pane,
        "mailto" | "tel" => Destination::System,
        _ => Destination::Refused,
    }
}

/// Where the address of a new-window request goes, or `None` when there is nothing to show.
/// A page that opens an empty window (`window.open('')`, `about:blank`) means to fill it
/// itself; showing that in the pane would replace the page the user is on with nothing.
pub fn new_window_destination(
    url: &Url,
    origins: &AppOrigins,
    extensions: bool,
) -> Option<Destination> {
    if url.as_str() == BLANK_URL {
        return None;
    }
    Some(destination_for(url, origins, extensions))
}

/// Check an address typed into the address field. The interface has already added a scheme;
/// this is the gate that decides, whatever the interface sent.
pub fn parse_address(input: &str, origins: &AppOrigins) -> Result<Url, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("Enter a web address.".to_string());
    }
    if trimmed.len() > 8192 {
        return Err("That address is too long.".to_string());
    }
    let url = Url::parse(trimmed).map_err(|_| "That is not a web address.".to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("The Browser tab opens http:// and https:// addresses only.".to_string());
    }
    if url.host_str().unwrap_or_default().is_empty() {
        return Err("That address has no site name.".to_string());
    }
    if origins.contains(&url) {
        return Err("That address belongs to Iris itself and cannot be opened here.".to_string());
    }
    Ok(url)
}

// --- Data folder ----------------------------------------------------------------------------

/// The browser root: `browser/` beside the config file when a config path was given by hand
/// (a test window with `IRIS_CONFIG_PATH` then keeps its own sign-ins), otherwise `browser/`
/// in the machine-local Iris data directory, so a large cache is never part of a roaming
/// profile.
pub fn browser_root_for(
    config_path: &Path,
    config_path_overridden: bool,
    local_data_dir: Option<PathBuf>,
) -> PathBuf {
    let beside_config = || {
        config_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default()
            .join(ROOT_DIR)
    };
    if config_path_overridden {
        return beside_config();
    }
    match local_data_dir {
        Some(dir) => dir.join(ROOT_DIR),
        None => beside_config(),
    }
}

fn default_browser_root(config_path: &Path) -> PathBuf {
    let overridden = std::env::var(crate::config::CONFIG_PATH_ENV)
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);
    let local = directories::ProjectDirs::from("dev", "iris", "Iris")
        .map(|dirs| dirs.data_local_dir().to_path_buf());
    browser_root_for(config_path, overridden, local)
}

// --- State ----------------------------------------------------------------------------------

type ForbiddenSource = dyn Fn() -> Result<Vec<String>, String> + Send + Sync;

struct Inner {
    webview: Option<tauri::Webview>,
    /// Whether the Browser tab owns the webview or is opening one. A webview that exists
    /// without it was created for one task (clearing data, writing cookies) and is closed
    /// when that task ends.
    attached: bool,
    options: EngineOptions,
    /// What the running engine loaded from `options.extension_dirs`. Empty without a webview.
    loaded_extensions: Vec<LoadedExtension>,
    /// The folders the running engine was asked to load, once it has answered for all of
    /// them. `None` without a webview and while a new one is still loading them.
    asked_extensions: Option<Vec<PathBuf>>,
    /// Whether the running engine is known to run exactly the wanted extensions. Until then
    /// it goes nowhere but the blank page.
    verified: bool,
    /// Told the finished load result of every engine, as it arrives.
    loaded_listener: Option<std::sync::Arc<dyn Fn(&LoadedExtension) + Send + Sync>>,
    /// An address asked for while the running engine was not verified yet. It belongs to
    /// that engine only, unlike `target`, which is remembered across engines.
    held: Option<Url>,
    /// Asked, as each engine starts, which engine ids must not run.
    forbidden_source: Option<std::sync::Arc<ForbiddenSource>>,
    /// The finished load result of the engine that answered last, kept after that engine is
    /// closed: what it refused is still true of those extensions, and nothing else may have
    /// read it while the engine ran.
    last_extension_load: Option<ExtensionLoad>,
    /// Counts the engines of this run of the app. An answer about extensions carries the
    /// number of the engine it is about and is dropped when another engine runs by then.
    engine_run: u64,
    bounds: Bounds,
    visible: bool,
    /// Whether keyboard focus is inside the page.
    focused: bool,
    /// Where the pane is, or where it goes the next time it is created.
    target: Option<Url>,
    snapshot: PaneSnapshot,
}

/// The pane's state, kept as Tauri managed state.
pub struct BrowserPane {
    root: PathBuf,
    /// Serialises creating and destroying the webview, so an engine is never started while
    /// the previous one on the same data folder is still shutting down.
    lifecycle: tokio::sync::Mutex<()>,
    inner: Mutex<Inner>,
}

impl BrowserPane {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            lifecycle: tokio::sync::Mutex::new(()),
            inner: Mutex::new(Inner {
                webview: None,
                attached: false,
                options: EngineOptions::default(),
                loaded_extensions: Vec::new(),
                asked_extensions: None,
                verified: false,
                loaded_listener: None,
                held: None,
                forbidden_source: None,
                last_extension_load: None,
                engine_run: 0,
                bounds: Bounds::hidden(),
                visible: false,
                focused: false,
                target: None,
                snapshot: PaneSnapshot::default(),
            }),
        }
    }

    /// The pane's state for an Iris whose config file is at `config_path`.
    pub fn beside_config(config_path: &Path) -> Self {
        Self::new(default_browser_root(config_path))
    }

    /// Folder that holds everything Iris keeps for the Browser tab. The engine's own data is
    /// in [`Self::data_dir`] below it; anything else in it is left alone by Clear browsing data.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The engine's data folder: cookies, site storage, cache.
    pub fn data_dir(&self) -> PathBuf {
        self.root.join(PROFILE_DIR)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// A new engine starts: nothing is known yet about what it loads. Returns its number.
    fn begin_engine_run(&self) -> u64 {
        let mut inner = self.lock();
        inner.engine_run += 1;
        inner.loaded_extensions.clear();
        inner.asked_extensions = None;
        inner.held = None;
        inner.engine_run
    }

    /// Engine `run` loaded an extension. The listener is told at once and whatever engine
    /// it was: the extension is in the profile under that id from now on, also when this
    /// engine is closed before it has answered for the others, or was closed already.
    fn extension_loaded(&self, run: u64, loaded: LoadedExtension) {
        let listener = {
            let mut inner = self.lock();
            if inner.engine_run == run {
                inner.loaded_extensions.push(loaded.clone());
            }
            inner.loaded_listener.clone()
        };
        // Outside the lock.
        if let Some(listener) = listener {
            listener(&loaded);
        }
    }

    /// The engine ids that must not run, asked for now.
    fn forbidden_now(&self, extensions: bool) -> Result<std::collections::HashSet<String>, String> {
        if !extensions {
            return Ok(Default::default());
        }
        let source = self.lock().forbidden_source.clone()
            .ok_or_else(|| "The list of extensions is unavailable.".to_string())?;
        Ok(source()?.into_iter().collect())
    }

    /// A failed replacement leaves the tab mounted but without an engine. A later
    /// maintenance task must own its own blank page until the user retries.
    fn finish_restart(&self, result: &Result<(), String>) -> Option<PaneSnapshot> {
        let mut inner = self.lock();
        let closed = restart_failure(result, inner.webview.is_some())?;
        inner.attached = false;
        inner.snapshot = closed.clone();
        Some(closed)
    }

    /// Engine `run` has answered for every folder of `asked`. This is recorded whenever the
    /// last answer arrives, also after whoever started the engine stopped waiting for it.
    fn extensions_settled(&self, run: u64, asked: Vec<PathBuf>) {
        let mut inner = self.lock();
        if inner.engine_run == run {
            inner.last_extension_load =
                Some(ExtensionLoad { asked: asked.clone(), loaded: inner.loaded_extensions.clone() });
            inner.asked_extensions = Some(asked);
        }
    }

    fn set_verified(&self, verified: bool) {
        self.lock().verified = verified;
    }

    /// Whether the engine may go to `target` now. While it is not verified it may only show
    /// the blank page; any other address is held as the one to open once it is, so that no
    /// page loads while an extension that must not run may still be in the profile. An
    /// engine that runs without the Browser tab (for a moment, to clear data or write
    /// cookies) shows the blank page and nothing else, verified or not, and holds nothing.
    fn pass_or_hold(&self, target: &Url) -> bool {
        let mut inner = self.lock();
        if target.as_str() == BLANK_URL {
            return true;
        }
        if !inner.attached {
            return false;
        }
        if inner.verified {
            return true;
        }
        inner.held = Some(target.clone());
        false
    }

    /// The engine is verified. Returns where the Browser tab's page goes now: the address
    /// held since the engine started, or else `start`; nowhere for the blank page, and
    /// nowhere for an engine that runs without the tab.
    fn verified_destination(&self, start: Url) -> Option<Url> {
        let mut inner = self.lock();
        inner.verified = true;
        let held = inner.held.take();
        if !inner.attached {
            return None;
        }
        Some(held.unwrap_or(start)).filter(|go| go.as_str() != BLANK_URL)
    }

    /// The engine is closed: answers still on their way from it are about nothing any more.
    /// Its finished result, if it had one, stays in `last_extension_load`.
    fn end_engine_run(&self) {
        let mut inner = self.lock();
        inner.engine_run += 1;
        inner.loaded_extensions.clear();
        inner.asked_extensions = None;
        inner.verified = false;
        inner.held = None;
    }

    fn last_extension_load(&self) -> Option<ExtensionLoad> {
        self.lock().last_extension_load.clone()
    }

    fn extension_load(&self) -> Option<ExtensionLoad> {
        let inner = self.lock();
        inner.asked_extensions.clone().map(|asked| ExtensionLoad {
            asked,
            loaded: inner.loaded_extensions.clone(),
        })
    }

    fn snapshot(&self) -> PaneSnapshot {
        self.lock().snapshot.clone()
    }

    fn webview(&self) -> Option<tauri::Webview> {
        self.lock().webview.clone()
    }
}

fn pane(app: &AppHandle) -> Result<tauri::State<'_, BrowserPane>, String> {
    app.try_state::<BrowserPane>()
        .ok_or_else(|| "The Browser tab is not available in this build.".to_string())
}

fn emit_state(app: &AppHandle, snapshot: &PaneSnapshot) {
    let _ = app.emit_to(MAIN_LABEL, STATE_EVENT, snapshot);
}

/// The notice for an address the pane refused to go to.
fn refusal_kind(url: &Url, origins: &AppOrigins) -> &'static str {
    if origins.contains(url) {
        "own_address_blocked"
    } else {
        "scheme_blocked"
    }
}

fn emit_notice(app: &AppHandle, kind: &'static str, url: &str) {
    let notice = PaneNotice { kind, url: url.to_string() };
    let _ = app.emit_to(MAIN_LABEL, NOTICE_EVENT, notice);
}

/// Why this build has no Browser tab, or `None` when it has one.
pub fn unavailable_reason() -> Option<String> {
    if cfg!(windows) {
        None
    } else {
        Some(
            "The Browser tab is available in Iris for Windows. It is not available on macOS \
             and Linux yet."
                .to_string(),
        )
    }
}

/// Only the open pane's session cookies need to cross an extension restart. The profile
/// already keeps persistent cookies. Keep the engine's exact domain (including a leading
/// dot), optional SameSite and partition key. A cookie with an opaque partition cannot
/// be recreated safely and must never be turned into an unpartitioned cookie.
#[cfg(any(windows, test))]
fn session_for_restart(reply: &str) -> Option<Vec<serde_json::Value>> {
    let mut reply: serde_json::Value = serde_json::from_str(reply).ok()?;
    let cookies = reply.get_mut("cookies")?.as_array_mut()?;
    let mut session = Vec::new();
    for mut cookie in cookies.drain(..) {
        let fields = cookie.as_object_mut()?;
        if !fields.get("session")?.as_bool()?
            || fields.get("partitionKeyOpaque").is_some_and(|v| v != false)
        {
            continue;
        }
        // A CookieParam without an expiry is a session cookie, even after restoring it.
        fields.retain(|key, _| matches!(key.as_str(),
            "name" | "value" | "domain" | "path" | "secure" | "httpOnly" | "sameSite"
            | "priority" | "sourceScheme" | "sourcePort" | "partitionKey"
        ));
        session.push(cookie);
    }
    Some(session)
}

// --- Engine (Windows) -----------------------------------------------------------------------

#[cfg(windows)]
mod engine {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashSet;
    use std::rc::Rc;
    use std::time::Duration;
    use tauri::webview::{DownloadEvent, NewWindowResponse, WebviewBuilder};
    use tauri::{LogicalPosition, LogicalSize, WebviewUrl};
    use tokio::sync::oneshot;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2BrowserExtension, ICoreWebView2Environment,
        ICoreWebView2Environment5, ICoreWebView2Profile2, ICoreWebView2Profile7,
        ICoreWebView2Settings4, ICoreWebView2_13,
    };
    use webview2_com::{
        take_pwstr, BrowserExtensionRemoveCompletedHandler, BrowserProcessExitedEventHandler,
        CallDevToolsProtocolMethodCompletedHandler, ClearBrowsingDataCompletedHandler,
        DocumentTitleChangedEventHandler,
        FocusChangedEventHandler, HistoryChangedEventHandler, NavigationCompletedEventHandler,
        NavigationStartingEventHandler, ProfileAddBrowserExtensionCompletedHandler,
        ProfileGetBrowserExtensionsCompletedHandler, SourceChangedEventHandler,
    };
    use windows_core::{Interface, BOOL, HSTRING, PWSTR};

    /// How long a closed engine is given to exit before the next one may start.
    const ENGINE_EXIT_WAIT: Duration = Duration::from_secs(5);
    /// How long one engine task (clearing data, loading extensions) may take.
    const ENGINE_TASK_WAIT: Duration = Duration::from_secs(20);

    thread_local! {
        // Environments of closed webviews, kept until their engine has exited: the exit
        // event is only delivered while the environment object is alive. Main thread only.
        static CLOSING: RefCell<Vec<ICoreWebView2Environment>> = const { RefCell::new(Vec::new()) };
    }

    /// `WEBVIEW2_USER_DATA_FOLDER` makes every webview of the process use one data folder,
    /// whatever folder it asked for. It is set for some test windows. The pane must never
    /// share a folder with the Iris window, so the variable is taken away while the pane's
    /// engine is created and put back afterwards. `add_child` returns once the engine
    /// exists, so nothing else is created in between.
    struct DataFolderOverride(Option<std::ffi::OsString>);

    impl DataFolderOverride {
        const NAME: &'static str = "WEBVIEW2_USER_DATA_FOLDER";

        fn lift() -> Self {
            let saved = std::env::var_os(Self::NAME);
            if saved.is_some() {
                std::env::remove_var(Self::NAME);
            }
            Self(saved)
        }
    }

    impl Drop for DataFolderOverride {
        fn drop(&mut self) {
            if let Some(saved) = self.0.take() {
                std::env::set_var(Self::NAME, saved);
            }
        }
    }

    fn engine_error(what: &str, err: impl std::fmt::Display) -> String {
        format!("{what}: {err}")
    }

    unsafe fn read_text(read: impl FnOnce(*mut PWSTR) -> windows_core::Result<()>) -> String {
        let mut text = PWSTR::null();
        match read(&mut text) {
            Ok(()) => take_pwstr(text),
            Err(_) => String::new(),
        }
    }

    unsafe fn read_flag(read: impl FnOnce(*mut BOOL) -> windows_core::Result<()>) -> bool {
        let mut flag = BOOL::default();
        read(&mut flag).is_ok() && flag.as_bool()
    }

    /// Read the page's address, title and history from the engine and tell the interface.
    /// `loading` is set by the navigation events and kept otherwise. Main thread only.
    fn publish(app: &AppHandle, core: &ICoreWebView2, loading: Option<bool>) {
        let Some(pane) = app.try_state::<BrowserPane>() else {
            return;
        };
        let (url, title, back, forward) = unsafe {
            (
                read_text(|out| core.Source(out)),
                read_text(|out| core.DocumentTitle(out)),
                read_flag(|out| core.CanGoBack(out)),
                read_flag(|out| core.CanGoForward(out)),
            )
        };
        let snapshot = {
            let mut inner = pane.lock();
            if inner.webview.is_none() {
                return;
            }
            if let Ok(parsed) = Url::parse(&url) {
                if parsed.as_str() != BLANK_URL {
                    inner.target = Some(parsed);
                }
            }
            let next = PaneSnapshot {
                open: true,
                url,
                title,
                loading: loading.unwrap_or(inner.snapshot.loading),
                can_go_back: back,
                can_go_forward: forward,
                failure: None,
            };
            if next == inner.snapshot {
                return;
            }
            inner.snapshot = next.clone();
            next
        };
        emit_state(app, &snapshot);
    }

    /// Settings and event handlers of a new webview. Runs on the main thread.
    unsafe fn configure(app: &AppHandle, platform: &tauri::webview::PlatformWebview) {
        let controller = platform.controller();
        let Ok(core) = controller.CoreWebView2() else {
            return;
        };

        // The engine's own "save password?" prompt stays off: Iris has no place to manage
        // what it would store.
        if let Ok(settings) = core.Settings().and_then(|s| s.cast::<ICoreWebView2Settings4>()) {
            let _ = settings.SetIsPasswordAutosaveEnabled(false);
        }

        let mut token = 0i64;

        let handle = app.clone();
        let _ = core.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |core, args| {
                // The navigation rules ran before this handler and may have cancelled the
                // navigation (a link to another app, a refused address). A cancelled
                // navigation never completes, so it must not be reported as loading.
                let mut cancelled = BOOL::default();
                if let Some(args) = args {
                    let _ = args.Cancel(&mut cancelled);
                }
                if let (Some(core), false) = (core, cancelled.as_bool()) {
                    publish(&handle, &core, Some(true));
                }
                Ok(())
            })),
            &mut token,
        );
        let handle = app.clone();
        let _ = core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |core, _| {
                if let Some(core) = core {
                    publish(&handle, &core, Some(false));
                }
                Ok(())
            })),
            &mut token,
        );
        let handle = app.clone();
        let _ = core.add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(move |core, _| {
                if let Some(core) = core {
                    publish(&handle, &core, None);
                }
                Ok(())
            })),
            &mut token,
        );
        let handle = app.clone();
        let _ = core.add_HistoryChanged(
            &HistoryChangedEventHandler::create(Box::new(move |core, _| {
                if let Some(core) = core {
                    publish(&handle, &core, None);
                }
                Ok(())
            })),
            &mut token,
        );
        let handle = app.clone();
        let _ = core.add_DocumentTitleChanged(
            &DocumentTitleChangedEventHandler::create(Box::new(move |core, _| {
                if let Some(core) = core {
                    publish(&handle, &core, None);
                }
                Ok(())
            })),
            &mut token,
        );

        for focused in [true, false] {
            let handle = app.clone();
            let handler = FocusChangedEventHandler::create(Box::new(move |_, _| {
                if let Some(pane) = handle.try_state::<BrowserPane>() {
                    pane.lock().focused = focused;
                }
                Ok(())
            }));
            let _ = if focused {
                controller.add_GotFocus(&handler, &mut token)
            } else {
                controller.add_LostFocus(&handler, &mut token)
            };
        }
    }

    #[derive(Default)]
    struct Progress {
        pending: usize,
        wanted: HashSet<String>,
        failures: Vec<String>,
        /// Why the profile could not be brought down to the wanted extensions.
        cleanup_failures: Vec<String>,
        /// Engine ids that must not be left in the profile.
        forbidden: HashSet<String>,
        /// Removals that have not answered yet, plus one while they are being started.
        removing: usize,
        done: Option<Box<dyn FnOnce(Result<(), SyncFailure>)>>,
    }

    impl Progress {
        /// A successful addition may have no readable id. Remember the verification
        /// failure before deciding whether the profile can safely be cleaned.
        fn added(&mut self, label: &str, id: &str) -> bool {
            if id.is_empty() {
                self.cleanup_failures.push(unidentified_load(label));
                return false;
            }
            self.wanted.insert(id.to_string());
            true
        }
    }

    fn report(progress: &RefCell<Progress>) {
        let mut state = progress.borrow_mut();
        if let Some(done) = state.done.take() {
            let outcome = sync_outcome(&state.failures, &state.cleanup_failures);
            drop(state);
            done(outcome);
        }
    }

    // `id` is the extension that could not be removed, or `None` when the profile could
    // not be gone through at all.
    fn cleanup_failed(
        progress: &RefCell<Progress>,
        id: Option<&str>,
        what: &str,
        err: impl std::fmt::Display,
    ) {
        let mut state = progress.borrow_mut();
        if let Some(line) = cleanup_failure(&state.forbidden, id, what, err) {
            state.cleanup_failures.push(line);
        }
    }

    /// Decide and account for a removal before the COM callback can answer.
    fn start_removal(progress: &RefCell<Progress>, id: &str) -> bool {
        // End the read borrow before any arm records a failure or a pending removal.
        let entry = profile_entry(id, &progress.borrow().wanted);
        match entry {
            ProfileEntry::Wanted => false,
            ProfileEntry::Unidentified => {
                cleanup_failed(progress, None, "an extension in the profile could not be identified", "its id could not be read");
                false
            }
            ProfileEntry::Unwanted => {
                progress.borrow_mut().removing += 1;
                true
            }
        }
    }

    /// All additions answered. If a successful addition has no readable id, the
    /// wanted set is incomplete. Even a readable profile entry could be that extension.
    fn begin_cleanup(progress: &RefCell<Progress>) -> bool {
        if progress.borrow().cleanup_failures.is_empty() {
            return true;
        }
        report(progress);
        false
    }

    #[cfg(test)]
    mod callback_tests {
        use super::*;

        #[test]
        fn unreadable_profile_entry_never_panics_or_starts_a_removal() {
            for restricted in [false, true] {
                let progress = Rc::new(RefCell::new(Progress::default()));
                if restricted {
                    progress.borrow_mut().forbidden.insert("off".into());
                }
                assert!(progress.borrow_mut().added("enabled", "wanted"));
                assert!(begin_cleanup(&progress));
                let shared = Rc::clone(&progress);
                shared.borrow_mut().removing = 1;
                assert!(!start_removal(&shared, ""));
                assert!(!start_removal(&shared, "wanted"));
                assert_eq!(shared.borrow().removing, 1);
                assert_eq!(shared.borrow().cleanup_failures.len(), usize::from(restricted));
                assert!(start_removal(&shared, "off"));
                assert_eq!(shared.borrow().removing, 2);
            }
        }

        #[test]
        fn unidentified_addition_reports_failure_before_any_profile_removal() {
            let (tx, mut rx) = oneshot::channel();
            let progress = RefCell::new(Progress {
                done: Some(Box::new(move |outcome| tx.send(outcome).unwrap())),
                ..Progress::default()
            });
            assert!(!progress.borrow_mut().added("first", ""));
            assert!(progress.borrow_mut().added("second", "second-id"));
            // Enumeration would now return a readable id for the first extension.
            if begin_cleanup(&progress) {
                start_removal(&progress, "first-id");
            }
            assert_eq!(progress.borrow().removing, 0);
            let failure = rx.try_recv().unwrap().unwrap_err();
            assert!(failure.message.contains("first"));
            assert!(matches!(sync_verdict(Ok(Err(failure))), SyncVerdict::Close(_)));
        }

        #[tokio::test]
        async fn an_interrupted_setup_is_distinct_from_a_timeout() {
            let (tx, rx) = oneshot::channel();
            drop(tx);
            let interrupted = answered(rx, ENGINE_TASK_WAIT, "Setting up the page").await;
            assert_eq!(sync_verdict(interrupted), SyncVerdict::Close("Setting up the page was interrupted.".into()));

            let (_tx, rx) = oneshot::channel();
            let expired = answered(rx, Duration::ZERO, "Loading extensions").await;
            assert_eq!(sync_verdict(expired), SyncVerdict::Close("Loading extensions took too long.".into()));
        }
    }

    /// Make the profile hold exactly the extensions of `dirs`: add each folder, then remove
    /// whatever else the profile still remembers. Reports once everything has settled.
    /// Runs on the main thread; every callback arrives there too.
    unsafe fn sync_extensions(
        app: &AppHandle,
        platform: &tauri::webview::PlatformWebview,
        dirs: Vec<PathBuf>,
        run: u64,
        forbidden: HashSet<String>,
        done: oneshot::Sender<Result<(), SyncFailure>>,
    ) {
        let profile = platform
            .controller()
            .CoreWebView2()
            .and_then(|core| core.cast::<ICoreWebView2_13>())
            .and_then(|core| core.Profile())
            .and_then(|profile| profile.cast::<ICoreWebView2Profile7>());
        let profile = match profile {
            Ok(profile) => profile,
            Err(err) => {
                // Nothing can be loaded: that is the whole answer. Nothing could be looked
                // at either, which matters when something must not run.
                if let Some(pane) = app.try_state::<BrowserPane>() {
                    pane.extensions_settled(run, dirs.clone());
                }
                let _ = done.send(Err(profile_unavailable(
                    &forbidden,
                    engine_error("Extensions are not supported by this engine", err),
                )));
                return;
            }
        };

        let handle = app.clone();
        let asked = dirs.clone();
        let progress = Rc::new(RefCell::new(Progress {
            pending: dirs.len(),
            forbidden,
            done: Some(Box::new(move |outcome| {
                // Keep the result even if the caller has stopped waiting for it.
                if let Some(pane) = handle.try_state::<BrowserPane>() {
                    pane.extensions_settled(run, asked);
                }
                let _ = done.send(outcome);
            })),
            ..Progress::default()
        }));

        // One removal has answered, or the loop that starts them is over.
        fn removal_answered(progress: &Rc<RefCell<Progress>>) {
            let all_answered = {
                let mut state = progress.borrow_mut();
                state.removing = state.removing.saturating_sub(1);
                state.removing == 0
            };
            if all_answered {
                report(progress);
            }
        }

        // Called when every folder was answered: take out of the profile what is not wanted
        // any more (the profile keeps an extension until it is removed), and report only
        // once every removal has answered. The profile also holds extensions of the engine
        // itself, which cannot be removed and are none of Iris's business; what counts is an
        // extension Iris loaded before and that is switched off or removed now (`forbidden`).
        // If one of those could not be removed, or the profile could not be gone through
        // while there are any, that is a failure: it may still be running.
        fn finish(profile: &ICoreWebView2Profile7, progress: &Rc<RefCell<Progress>>) {
            if !begin_cleanup(progress) {
                return;
            }
            let shared = Rc::clone(progress);
            let listed = ProfileGetBrowserExtensionsCompletedHandler::create(Box::new(
                move |result, list| {
                    let list = match (result, list) {
                        (Ok(()), Some(list)) => list,
                        (Err(err), _) => {
                            cleanup_failed(&shared, None, "the extensions in the profile could not be listed", err);
                            report(&shared);
                            return Ok(());
                        }
                        (Ok(()), None) => {
                            cleanup_failed(&shared, None, "the extensions in the profile could not be listed", "no list");
                            report(&shared);
                            return Ok(());
                        }
                    };
                    let mut count = 0u32;
                    if let Err(err) = unsafe { list.Count(&mut count) } {
                        cleanup_failed(&shared, None, "the extensions in the profile could not be counted", err);
                        report(&shared);
                        return Ok(());
                    }
                    // Held until the loop is over, so that a removal that answers at once
                    // cannot report before the others were started.
                    shared.borrow_mut().removing = 1;
                    for index in 0..count {
                        let extension = match unsafe { list.GetValueAtIndex(index) } {
                            Ok(extension) => extension,
                            Err(err) => {
                                cleanup_failed(&shared, None, "an extension in the profile could not be read", err);
                                continue;
                            }
                        };
                        let id = unsafe { read_text(|out| extension.Id(out)) };
                        if !start_removal(&shared, &id) {
                            continue;
                        }
                        let answered = Rc::clone(&shared);
                        let removed_id = id.clone();
                        let removed = BrowserExtensionRemoveCompletedHandler::create(Box::new(
                            move |result: windows_core::Result<()>| {
                                if let Err(err) = result {
                                    cleanup_failed(&answered, Some(&removed_id), "an extension that is not wanted could not be removed", err);
                                }
                                removal_answered(&answered);
                                Ok(())
                            },
                        ));
                        if let Err(err) = unsafe { extension.Remove(&removed) } {
                            cleanup_failed(&shared, Some(&id), "an extension that is not wanted could not be removed", err);
                            removal_answered(&shared);
                        }
                    }
                    removal_answered(&shared);
                    Ok(())
                },
            ));
            if let Err(err) = unsafe { profile.GetBrowserExtensions(&listed) } {
                cleanup_failed(progress, None, "the extensions in the profile could not be listed", err);
                report(progress);
            }
        }

        if dirs.is_empty() {
            finish(&profile, &progress);
            return;
        }
        for dir in dirs {
            let shared = Rc::clone(&progress);
            let owner = profile.clone();
            let label = dir.display().to_string();
            let failed_label = label.clone();
            let handle = app.clone();
            let folder = dir.clone();
            let added = ProfileAddBrowserExtensionCompletedHandler::create(Box::new(
                move |result, extension: Option<ICoreWebView2BrowserExtension>| {
                    {
                        let mut state = shared.borrow_mut();
                        match (result, extension) {
                            (Ok(()), extension) => {
                                let id = extension
                                    .map(|extension| unsafe { read_text(|out| extension.Id(out)) })
                                    .unwrap_or_default();
                                if state.added(&label, &id) {
                                    if let Some(pane) = handle.try_state::<BrowserPane>() {
                                        pane.extension_loaded(run, LoadedExtension { dir: folder.clone(), id });
                                    }
                                }
                            }
                            (Err(err), _) => state.failures.push(format!("{label}: {err}")),
                        }
                        state.pending -= 1;
                        if state.pending > 0 {
                            return Ok(());
                        }
                    }
                    finish(&owner, &shared);
                    Ok(())
                },
            ));
            if let Err(err) = profile.AddBrowserExtension(&HSTRING::from(dir.as_path()), &added) {
                let all_answered = {
                    let mut state = progress.borrow_mut();
                    state.failures.push(format!("{failed_label}: {err}"));
                    state.pending -= 1;
                    state.pending == 0
                };
                if all_answered {
                    finish(&profile, &progress);
                }
            }
        }
    }

    /// Wait for something that answers from the main thread.
    async fn answered<T>(rx: oneshot::Receiver<T>, wait: Duration, what: &str) -> Result<T, String> {
        match tokio::time::timeout(wait, rx).await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(_)) => Err(format!("{what} was interrupted.")),
            Err(_) => Err(format!("{what} took too long.")),
        }
    }

    /// WebView2's in-process API for this pane only. No debugging port or connection to
    /// another browser. The ordinary webview cookie type drops scope information on read.
    /// Neither the arguments nor the reply may appear in an error, log or frontend event.
    async fn session_call(
        webview: &tauri::Webview,
        method: &'static str,
        params: String,
    ) -> Result<String, String> {
        let (tx, rx) = oneshot::channel();
        let failure = "The Browser tab could not keep session sign-ins during the restart.";
        webview
            .with_webview(move |platform| unsafe {
                let Ok(core) = platform.controller().CoreWebView2() else { return };
                let mut reply = Some(tx);
                let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                    move |result, value| {
                        if let Some(tx) = reply.take() {
                            let _ = tx.send(result.ok().map(|_| value));
                        }
                        Ok(())
                    },
                ));
                let _ = core.CallDevToolsProtocolMethod(
                    &HSTRING::from(method), &HSTRING::from(params), &handler,
                );
            })
            .map_err(|_| failure.to_string())?;
        answered(rx, ENGINE_TASK_WAIT, "Keeping session sign-ins").await?
            .ok_or_else(|| failure.to_string())
    }

    pub(super) async fn session(webview: &tauri::Webview) -> Result<Vec<serde_json::Value>, String> {
        let reply = session_call(webview, "Storage.getCookies", "{}".into()).await?;
        session_for_restart(&reply)
            .ok_or_else(|| "The Browser tab could not read its session sign-ins.".to_string())
    }

    /// Create the webview. The caller holds the lifecycle lock and has checked that none exists.
    pub(super) async fn create(
        app: &AppHandle,
        bounds: Bounds,
        visible: bool,
        url: Url,
        session: Vec<serde_json::Value>,
    ) -> Result<(), String> {
        let pane = pane(app)?;
        let window = app
            .get_window(MAIN_LABEL)
            .ok_or_else(|| "The Iris window is not open.".to_string())?;
        let options = pane.lock().options.clone();
        let data_dir = pane.data_dir();
        std::fs::create_dir_all(&data_dir)
            .map_err(|err| engine_error("The browser's data folder could not be created", err))?;

        let origins = AppOrigins::of(app);
        let extensions = options.extensions_enabled;
        // The previous engine has exited and the caller holds the lifecycle lock. Check
        // the list before creating a webview that could run extensions from the profile.
        let forbidden = pane.forbidden_now(extensions)?;
        // Hold all navigation until extensions are verified and sign-ins are restored,
        // including when the last extension is removed.
        let defer_page = extensions || !session.is_empty();
        let first_url = if defer_page { blank() } else { url.clone() };
        pane.set_verified(!defer_page);
        let nav_app = app.clone();
        let nav_origins = origins.clone();
        let window_app = app.clone();
        let window_origins = origins.clone();
        let download_app = app.clone();
        let builder = WebviewBuilder::new(PANE_LABEL, WebviewUrl::External(first_url))
            .data_directory(data_dir)
            .browser_extensions_enabled(extensions)
            .on_navigation(move |target| {
                // Every way to an address ends here: the address field, a link, a window a
                // page or an extension wanted to open. None of them goes anywhere before the
                // engine is known to run the wanted extensions only; the address is kept.
                if nav_app.try_state::<BrowserPane>().is_some_and(|pane| !pane.pass_or_hold(target)) {
                    return false;
                }
                match destination_for(target, &nav_origins, extensions) {
                    Destination::Pane => true,
                    Destination::System => {
                        let _ = crate::provider_auth::open_in_system_browser(target.as_str());
                        false
                    }
                    Destination::Refused => {
                        emit_notice(&nav_app, refusal_kind(target, &nav_origins), target.as_str());
                        false
                    }
                }
            })
            // A page never gets a second window: what it wanted to open is shown in the pane.
            .on_new_window(move |target, _features| {
                match new_window_destination(&target, &window_origins, extensions) {
                    // An empty window the page means to fill itself: nothing to show.
                    None => {}
                    Some(Destination::Pane) => {
                        if let Some(webview) = window_app.get_webview(PANE_LABEL) {
                            let _ = webview.navigate(target);
                        }
                    }
                    Some(Destination::System) => {
                        let _ = crate::provider_auth::open_in_system_browser(target.as_str());
                    }
                    Some(Destination::Refused) => {
                        let kind = refusal_kind(&target, &window_origins);
                        emit_notice(&window_app, kind, target.as_str());
                    }
                }
                NewWindowResponse::Deny
            })
            // Downloads are cancelled and reported; nothing is written to disk.
            .on_download(move |_webview, event| {
                if let DownloadEvent::Requested { url, .. } = event {
                    emit_notice(&download_app, "download_blocked", url.as_str());
                }
                false
            });

        let placed = if visible { bounds.sanitized() } else { Bounds::hidden() };
        let webview = {
            let _own_folder = DataFolderOverride::lift();
            window
                .add_child(
                    builder,
                    LogicalPosition::new(placed.x, placed.y),
                    LogicalSize::new(placed.width, placed.height),
                )
                .map_err(|err| engine_error("The page could not be started", err))?
        };
        if !visible {
            let _ = webview.hide();
        }

        {
            let mut inner = pane.lock();
            inner.webview = Some(webview.clone());
            inner.bounds = bounds;
            inner.visible = visible;
            inner.focused = false;
            inner.snapshot = PaneSnapshot {
                open: true,
                url: url.to_string(),
                loading: url.as_str() != BLANK_URL,
                ..PaneSnapshot::default()
            };
        }

        let run = pane.begin_engine_run();
        if !extensions {
            pane.extensions_settled(run, Vec::new());
        }
        let configure_app = app.clone();
        let (ready_tx, ready_rx) = oneshot::channel::<Result<(), SyncFailure>>();
        let dirs = options.extension_dirs.clone();
        let set_up = webview.with_webview(move |platform| unsafe {
            configure(&configure_app, &platform);
            if extensions {
                sync_extensions(&configure_app, &platform, dirs, run, forbidden, ready_tx);
            } else {
                let _ = ready_tx.send(Ok(()));
            }
        });
        let answer = match set_up {
            Ok(()) => {
                let what = if extensions { "Loading extensions" } else { "Setting up the page" };
                answered(ready_rx, ENGINE_TASK_WAIT, what).await
            }
            // An engine that could not be set up is not left behind unverified.
            Err(err) => Err(engine_error("The page could not be set up", err)),
        };
        match sync_verdict(answer) {
            // No page is opened while it is not certain which extensions run: the engine is
            // closed again, and opening the Browser tab once more tries afresh.
            SyncVerdict::Close(reason) => {
                destroy(app).await;
                Err(reason)
            }
            // A folder that failed to load does not stop the pane; the caller is told.
            SyncVerdict::Keep(result) => {
                // Even when removing the last extension, restore before the first request.
                if !session.is_empty() {
                    let params = serde_json::json!({ "cookies": session }).to_string();
                    if let Err(reason) = session_call(&webview, "Storage.setCookies", params).await {
                        destroy(app).await;
                        return Err(reason);
                    }
                }
                // The address asked for at the start, or one that was asked for since. An
                // engine that runs without the tab stays on the blank page.
                let go = pane.verified_destination(url);
                if defer_page {
                    if let Some(go) = go {
                        let _ = webview.navigate(go);
                    }
                }
                emit_state(app, &pane.snapshot());
                result
            }
        }
    }

    /// Close the webview and wait until its engine has exited. The caller holds the
    /// lifecycle lock.
    pub(super) async fn destroy(app: &AppHandle) {
        let Ok(pane) = pane(app) else {
            return;
        };
        let webview = {
            let mut inner = pane.lock();
            inner.visible = false;
            inner.focused = false;
            inner.snapshot = PaneSnapshot::default();
            inner.webview.take()
        };
        pane.end_engine_run();
        let Some(webview) = webview else {
            return;
        };
        let (exit_tx, exit_rx) = oneshot::channel::<()>();
        let registered = webview.with_webview(move |platform| unsafe {
            let environment = platform.environment();
            let Ok(watcher) = environment.cast::<ICoreWebView2Environment5>() else {
                return;
            };
            let mut exit_tx = Some(exit_tx);
            let mut token = 0i64;
            let handler = BrowserProcessExitedEventHandler::create(Box::new(move |environment, _| {
                if let Some(environment) = environment {
                    CLOSING.with(|closing| {
                        closing.borrow_mut().retain(|kept| kept.as_raw() != environment.as_raw());
                    });
                }
                if let Some(tx) = exit_tx.take() {
                    let _ = tx.send(());
                }
                Ok(())
            }));
            if watcher.add_BrowserProcessExited(&handler, &mut token).is_ok() {
                CLOSING.with(|closing| closing.borrow_mut().push(environment));
            }
        });
        let _ = webview.close();
        if registered.is_ok() {
            let _ = tokio::time::timeout(ENGINE_EXIT_WAIT, exit_rx).await;
        }
        emit_state(app, &PaneSnapshot::default());
    }

    pub(super) fn history(webview: &tauri::Webview, step: HistoryStep) -> Result<(), String> {
        webview
            .with_webview(move |platform| unsafe {
                let Ok(core) = platform.controller().CoreWebView2() else {
                    return;
                };
                let _ = match step {
                    HistoryStep::Back => core.GoBack(),
                    HistoryStep::Forward => core.GoForward(),
                    HistoryStep::Stop => core.Stop(),
                };
            })
            .map_err(|err| engine_error("The page did not respond", err))
    }

    /// Delete everything the engine stored for sites, and wait until it has.
    pub(super) async fn clear_data(webview: &tauri::Webview) -> Result<(), String> {
        let (tx, rx) = oneshot::channel::<Result<(), String>>();
        webview
            .with_webview(move |platform| unsafe {
                let mut tx = Some(tx);
                let profile = platform
                    .controller()
                    .CoreWebView2()
                    .and_then(|core| core.cast::<ICoreWebView2_13>())
                    .and_then(|core| core.Profile())
                    .and_then(|profile| profile.cast::<ICoreWebView2Profile2>());
                let started = profile.and_then(|profile| {
                    let mut reply = tx.take();
                    profile.ClearBrowsingDataAll(&ClearBrowsingDataCompletedHandler::create(
                        Box::new(move |result| {
                            if let Some(reply) = reply.take() {
                                let _ = reply.send(
                                    result.map_err(|err| engine_error("Clearing failed", err)),
                                );
                            }
                            Ok(())
                        }),
                    ))
                });
                if let (Err(err), Some(tx)) = (started, tx.take()) {
                    let _ = tx.send(Err(engine_error("Browsing data could not be cleared", err)));
                }
            })
            .map_err(|err| engine_error("The page did not respond", err))?;
        answered(rx, ENGINE_TASK_WAIT, "Clearing browsing data").await?
    }
}

#[cfg(not(windows))]
mod engine {
    use super::*;

    fn unavailable() -> String {
        unavailable_reason().unwrap_or_else(|| "The Browser tab is not available.".to_string())
    }

    pub(super) async fn create(
        _app: &AppHandle,
        _bounds: Bounds,
        _visible: bool,
        _url: Url,
        _session: Vec<serde_json::Value>,
    ) -> Result<(), String> {
        Err(unavailable())
    }

    pub(super) async fn session(_webview: &tauri::Webview) -> Result<Vec<serde_json::Value>, String> {
        Err(unavailable())
    }

    pub(super) async fn destroy(_app: &AppHandle) {}

    pub(super) fn history(_webview: &tauri::Webview, _step: HistoryStep) -> Result<(), String> {
        Err(unavailable())
    }

    pub(super) async fn clear_data(_webview: &tauri::Webview) -> Result<(), String> {
        Err(unavailable())
    }
}

#[derive(Debug, Clone, Copy)]
enum HistoryStep {
    Back,
    Forward,
    Stop,
}

fn blank() -> Url {
    Url::parse(BLANK_URL).expect("about:blank is a valid address")
}

/// Run `task` against a live webview. When the Browser tab is not mounted, a hidden webview
/// on the same data folder and with the same engine options is created for the task and
/// closed after it, so the engine is not left running.
async fn with_engine<T, F, Fut>(app: &AppHandle, task: F) -> Result<T, String>
where
    F: FnOnce(tauri::Webview) -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    if let Some(reason) = unavailable_reason() {
        return Err(reason);
    }
    let pane = pane(app)?;
    let _guard = pane.lifecycle.lock().await;
    let temporary = pane.webview().is_none();
    // An error from `create` can come after the webview exists (an extension folder that
    // did not load, a setup step that failed). The task still runs against that webview,
    // and the temporary webview is closed below whatever happened.
    let created = if temporary {
        engine::create(app, Bounds::hidden(), false, blank(), Vec::new()).await
    } else {
        Ok(())
    };
    let outcome = match (pane.webview(), created) {
        (Some(webview), _) => task(webview).await,
        (None, Err(err)) => Err(err),
        (None, Ok(())) => Err("The page could not be started.".to_string()),
    };
    // The lifecycle lock prevents the tab from adopting a temporary page.
    if temporary {
        engine::destroy(app).await;
    }
    outcome
}

// --- API for other modules ------------------------------------------------------------------

/// Folder that holds everything Iris keeps for the Browser tab. A module that stores its own
/// files for the pane (unpacked extensions, for example) puts them in a folder of its own
/// here, beside `profile/`: Clear browsing data empties the engine's profile only.
pub fn browser_root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(pane(app)?.root().to_path_buf())
}

/// The pane's data folder (cookies, site storage, cache).
pub fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(pane(app)?.data_dir())
}

/// The options the engine is, or will next be, started with.
pub fn engine_options(app: &AppHandle) -> Result<EngineOptions, String> {
    Ok(pane(app)?.lock().options.clone())
}

/// The extensions the running engine loaded, with the ids it gave them. Empty while no
/// webview exists, and for a folder the engine refused.
pub fn loaded_extensions(app: &AppHandle) -> Result<Vec<LoadedExtension>, String> {
    Ok(pane(app)?.lock().loaded_extensions.clone())
}

/// Why the extensions of an engine are not the ones it was asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) struct SyncFailure {
    pub(crate) message: String,
    /// The profile could not be brought down to the wanted extensions, so one that is
    /// switched off or was removed may still run. Without this, the failure is only that a
    /// wanted extension did not load.
    pub(crate) unenforced: bool,
}

/// Whether a failure while cleaning the profile leaves an extension running that must not
/// run, and if so the line that says it. `id` is the extension that could not be removed,
/// `None` when the profile could not be gone through at all. The profile also holds
/// extensions of the engine itself; those cannot be removed and do not count.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn cleanup_failure(
    forbidden: &std::collections::HashSet<String>,
    id: Option<&str>,
    what: &str,
    err: impl std::fmt::Display,
) -> Option<String> {
    let matters = match id {
        Some(id) => forbidden.contains(id),
        None => !forbidden.is_empty(),
    };
    matters.then(|| format!("{what}: {err}"))
}

/// The failure when the engine's profile could not be reached at all. Nothing was loaded
/// and nothing was looked at: that leaves an extension running that must not run exactly
/// when there is one that must not.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn profile_unavailable(
    forbidden: &std::collections::HashSet<String>,
    message: String,
) -> SyncFailure {
    SyncFailure { message, unenforced: !forbidden.is_empty() }
}

/// What an extension found in the profile is to the engine that is starting.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ProfileEntry {
    /// Loaded by this engine: it stays.
    Wanted,
    /// Its id could not be read. It is left alone, because it may be a wanted one, and the
    /// profile counts as not gone through, because it may be one that must not run.
    Unidentified,
    /// Not loaded by this engine: it is removed.
    Unwanted,
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn profile_entry(id: &str, wanted: &std::collections::HashSet<String>) -> ProfileEntry {
    if id.is_empty() {
        ProfileEntry::Unidentified
    } else if wanted.contains(id) {
        ProfileEntry::Wanted
    } else {
        ProfileEntry::Unwanted
    }
}

/// The failure when the engine loaded a folder and its id could not be read. It is not
/// recorded as loaded; it runs unnamed, which the engine is closed for.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn unidentified_load(folder: &str) -> String {
    format!("{folder}: the engine loaded it, and which extension it is could not be read")
}

/// What the Browser tab is told when a restart ended without a page: a closed snapshot with
/// the reason, whatever stopped it (no webview could be created, it could not be set up,
/// its extensions could not be confirmed). `None` when a page runs, also when a wanted
/// extension did not load, and when the restart succeeded.
pub(crate) fn restart_failure(result: &Result<(), String>, page_exists: bool) -> Option<PaneSnapshot> {
    match result {
        Err(reason) if !page_exists => {
            Some(PaneSnapshot { failure: Some(reason.clone()), ..PaneSnapshot::default() })
        }
        _ => None,
    }
}

/// What loading the extensions came to, from what failed on the way. A profile that could
/// not be cleaned outweighs a folder that did not load.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn sync_outcome(load_failures: &[String], cleanup_failures: &[String]) -> Result<(), SyncFailure> {
    if !cleanup_failures.is_empty() {
        return Err(SyncFailure { message: cleanup_failures.join("; "), unenforced: true });
    }
    if !load_failures.is_empty() {
        return Err(SyncFailure { message: load_failures.join("; "), unenforced: false });
    }
    Ok(())
}

/// What to do with a new engine once its extensions were dealt with, or the wait for that
/// ran out.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) enum SyncVerdict {
    /// The engine runs exactly the wanted extensions that loaded. An error names the ones
    /// that did not.
    Keep(Result<(), String>),
    /// It is not known which extensions the engine runs: it is closed, with this reason.
    Close(String),
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn sync_verdict(answer: Result<Result<(), SyncFailure>, String>) -> SyncVerdict {
    match answer {
        Ok(Ok(())) => SyncVerdict::Keep(Ok(())),
        Ok(Err(failure)) if !failure.unenforced => SyncVerdict::Keep(Err(failure.message)),
        Ok(Err(failure)) => SyncVerdict::Close(format!(
            "The browser engine could not confirm which extensions it runs ({}). The page was \
             closed so that no page is opened with an extension that is switched off or removed. \
             Open the Browser tab again to retry.",
            failure.message
        )),
        // Both setup and the wait for its answer can fail. Only the timer reports a timeout.
        Err(reason) => SyncVerdict::Close(reason),
    }
}

/// What a running engine made of the extensions it was started with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtensionLoad {
    /// The folders it was asked to load.
    pub asked: Vec<PathBuf>,
    /// The ones it loaded, with the ids it gave them.
    pub loaded: Vec<LoadedExtension>,
}

/// The finished result of the running engine's extension loading: `None` while no webview
/// exists and while a new one has not yet answered for every folder, so a folder missing
/// from `loaded` was refused and is not merely still loading. The result is recorded when
/// the engine's last answer arrives, however late that is.
pub fn extension_load(app: &AppHandle) -> Result<Option<ExtensionLoad>, String> {
    Ok(pane(app)?.extension_load())
}

/// The finished load result of the engine that answered last in this run of the app, also
/// after that engine was closed. `None` until an engine has answered for every folder.
pub fn last_extension_load(app: &AppHandle) -> Result<Option<ExtensionLoad>, String> {
    Ok(pane(app)?.last_extension_load())
}

/// The address the pane is on, or opens on the next time it is created. `None` before any
/// address was opened in this run.
pub fn remembered_address(app: &AppHandle) -> Result<Option<Url>, String> {
    Ok(pane(app)?.lock().target.clone())
}

/// Be told every extension an engine loads, with its id, the moment the engine says so, on
/// the main thread: before the engine has answered for the others, and whether or not
/// anything asks for the result later. One listener; a later call replaces it.
pub fn set_extension_loaded_listener(
    app: &AppHandle,
    listener: impl Fn(&LoadedExtension) + Send + Sync + 'static,
) -> Result<(), String> {
    pane(app)?.lock().loaded_listener = Some(std::sync::Arc::new(listener));
    Ok(())
}

/// Tell the pane how to learn which extensions must not run: the engine ids of extensions
/// Iris loaded before and that are switched off or removed now. `source` is asked as each
/// engine starts, after the engine before it has exited, so it sees every id that engine
/// was given. An error prevents a start with extension support. An engine that cannot
/// take one of these extensions out of its profile is closed again.
pub fn set_forbidden_extension_source(
    app: &AppHandle,
    source: impl Fn() -> Result<Vec<String>, String> + Send + Sync + 'static,
) -> Result<(), String> {
    pane(app)?.lock().forbidden_source = Some(std::sync::Arc::new(source));
    Ok(())
}

/// Set the options for the next engine start without touching a running pane. Call this at
/// startup; use [`restart`] when the options change while Iris runs.
pub fn set_engine_options(app: &AppHandle, options: EngineOptions) -> Result<(), String> {
    pane(app)?.lock().options = options;
    Ok(())
}

/// Send the pane to `url`. Unlike the address field, this accepts any address the engine can
/// show, including an extension's own pages; the caller is trusted. Returns `false` when no
/// pane is open: the address is then where the pane starts the next time it is shown.
pub fn navigate(app: &AppHandle, url: Url) -> Result<bool, String> {
    let pane = pane(app)?;
    let webview = {
        let mut inner = pane.lock();
        inner.target = Some(url.clone());
        if inner.attached { inner.webview.clone() } else { None }
    };
    match webview {
        Some(webview) => webview
            .navigate(url)
            .map(|()| true)
            .map_err(|err| format!("The page could not be opened: {err}")),
        None => Ok(false),
    }
}

/// Close the pane's webview, wait for its engine to exit, and create it again with
/// `options`, on the page it was showing. With no pane open the options are only stored.
/// An `Err` after the pane was recreated names the extension folders that did not load.
pub async fn restart(app: &AppHandle, options: EngineOptions) -> Result<(), String> {
    let pane = pane(app)?;
    let _guard = pane.lifecycle.lock().await;
    let (webview, attached, bounds, visible, target) = {
        let mut inner = pane.lock();
        inner.options = options;
        (
            inner.webview.clone(),
            inner.attached,
            inner.bounds,
            inner.visible,
            inner.target.clone(),
        )
    };
    let Some(webview) = webview else {
        return Ok(());
    };
    // The lifecycle lock excludes import, clear and rail close for this entire handoff.
    // Even if reading fails, never leave a removed extension running.
    let session = engine::session(&webview).await;
    drop(webview);
    engine::destroy(app).await;
    if !attached {
        return Ok(());
    }
    let restarted = match session {
        Ok(session) => engine::create(app, bounds, visible, target.unwrap_or_else(blank), session).await,
        Err(reason) => Err(reason),
    };
    // The tab saw its page close for the restart. When none came back, it must not go on
    // looking as if it had one.
    if let Some(closed) = pane.finish_restart(&restarted) {
        emit_state(app, &closed);
    }
    restarted
}

/// Write cookies into the pane's cookie store through the engine's own cookie API. Works
/// whether or not the Browser tab is open. Returns how many were written.
pub async fn set_cookies(
    app: &AppHandle,
    cookies: Vec<tauri::webview::Cookie<'static>>,
) -> Result<usize, String> {
    with_engine(app, |webview| async move {
        let mut written = 0;
        for cookie in cookies {
            webview
                .set_cookie(cookie)
                .map_err(|err| format!("A cookie could not be written: {err}"))?;
            written += 1;
        }
        Ok(written)
    })
    .await
}

/// What became of one cookie handed to [`set_cookies_each`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CookieWrite {
    /// The cookie is in the store.
    Stored,
    /// The engine did not take it.
    NotStored,
    /// A session cookie, and the Browser tab is not open. It was not written.
    NeedsOpenTab,
    /// At or close to its expiry at the moment of the write. It was not written.
    Expired,
}

/// A cookie this close to its expiry is not written. The engine does not store a cookie that
/// is past its expiry: it deletes the cookie of the same name it already has.
pub const COOKIE_EXPIRY_MARGIN_SECONDS: i64 = 60;

/// Why one cookie is not written at the moment `now`, immediately before it would be;
/// `None` when it is to be written.
fn write_decision(
    cookie: &tauri::webview::Cookie<'_>,
    lasting_engine: bool,
    now: tauri::webview::cookie::time::OffsetDateTime,
) -> Option<CookieWrite> {
    use tauri::webview::cookie::time::Duration;
    if let Some(expires) = cookie.expires_datetime() {
        if expires <= now + Duration::seconds(COOKIE_EXPIRY_MARGIN_SECONDS) {
            return Some(CookieWrite::Expired);
        }
    } else if is_session_cookie(cookie) && !lasting_engine {
        return Some(CookieWrite::NeedsOpenTab);
    }
    None
}

/// Write each cookie that may still be written, deciding and writing in one step per cookie:
/// `clock` is read immediately before `write` is called for that cookie, with nothing queued
/// in between. `Ok` carries whether the engine took the call, `Err` why it was not made.
fn write_each_now(
    cookies: &[tauri::webview::Cookie<'static>],
    lasting_engine: bool,
    clock: impl Fn() -> tauri::webview::cookie::time::OffsetDateTime,
    mut write: impl FnMut(&tauri::webview::Cookie<'static>) -> bool,
) -> Vec<Result<bool, CookieWrite>> {
    cookies
        .iter()
        .map(|cookie| match write_decision(cookie, lasting_engine, clock()) {
            Some(left_out) => Err(left_out),
            None => Ok(write(cookie)),
        })
        .collect()
}

/// Like [`set_cookies`], but a cookie the engine does not take does not stop the rest.
/// Returns what became of each cookie, in the order given.
///
/// - **The store is read back.** The engine answers a write before it has stored the cookie,
///   and drops a cookie it does not accept without an error. Reading the store waits until
///   the writes have arrived (a webview that exists only for this task is otherwise closed
///   too early and the cookies are lost), and it alone decides which cookies count as
///   stored. When the store cannot be read the call fails: some cookies may have been
///   written, and none is reported as stored.
/// - **A session cookie is written only into the open Browser tab.** It lasts until the
///   engine closes. Written through a webview that exists only for this task it would be
///   gone a moment later, after having replaced a lasting cookie of the same name.
/// - **The expiry is checked on the engine's own thread, at each write.** Getting there can
///   take long: the lifecycle lock, starting a webview, a computer that slept meanwhile. A
///   write issued from another thread is queued for the main thread and carried out later, so
///   a check made before queueing says nothing about the moment of the write. The whole batch
///   is therefore run on the main thread, where the engine takes a cookie at once, and each
///   cookie's expiry is compared with the clock immediately before its own write. A cookie
///   that is at or near its expiry then is not written; see [`COOKIE_EXPIRY_MARGIN_SECONDS`].
pub async fn set_cookies_each(
    app: &AppHandle,
    cookies: Vec<tauri::webview::Cookie<'static>>,
) -> Result<Vec<CookieWrite>, String> {
    with_engine(app, |webview| async move {
        // The lifecycle lock is held, so this cannot change while the task runs: a webview
        // the tab does not own is closed when the task ends.
        let lasting_engine = pane(app)?.lock().attached;
        let (done, attempted) = tokio::sync::oneshot::channel();
        let engine = webview.clone();
        let batch = cookies.clone();
        app.run_on_main_thread(move || {
            // On the main thread the engine is handed each cookie inside `set_cookie`, not
            // later from a queue: the clock is read and the cookie written in one step.
            let attempted = write_each_now(
                &batch,
                lasting_engine,
                tauri::webview::cookie::time::OffsetDateTime::now_utc,
                |cookie| engine.set_cookie(cookie.clone()).is_ok(),
            );
            let _ = done.send(attempted);
        })
        .map_err(|err| format!("The Browser tab's engine could not be reached ({err}). No cookie was written."))?;
        let attempted: Vec<Result<bool, CookieWrite>> = attempted.await.map_err(|_| {
            "The Browser tab's engine closed before the cookies were written. Some cookies may \
             have been written."
                .to_string()
        })?;
        let stored = webview.cookies().map_err(|err| {
            format!(
                "The Browser tab's cookie store could not be read back ({err}), so what was stored is not known. Some cookies may have been written."
            )
        })?;
        Ok(cookies
            .iter()
            .zip(attempted)
            .map(|(cookie, attempted)| match attempted {
                Err(left_out) => left_out,
                Ok(true) if stored.iter().any(|kept| same_cookie(kept, cookie)) => {
                    CookieWrite::Stored
                }
                Ok(_) => CookieWrite::NotStored,
            })
            .collect())
    })
    .await
}

/// Whether the cookie lasts only until the engine closes: it names no expiry and no age.
fn is_session_cookie(cookie: &tauri::webview::Cookie<'_>) -> bool {
    cookie.expires_datetime().is_none() && cookie.max_age().is_none()
}

/// Whether `stored` is the cookie `wanted` was written as: same name, value, host and path.
fn same_cookie(stored: &tauri::webview::Cookie<'_>, wanted: &tauri::webview::Cookie<'_>) -> bool {
    let host = |cookie: &tauri::webview::Cookie<'_>| {
        cookie.domain().unwrap_or_default().trim_start_matches('.').to_ascii_lowercase()
    };
    stored.name() == wanted.name()
        && stored.value() == wanted.value()
        && host(stored) == host(wanted)
        && stored.path().unwrap_or("/") == wanted.path().unwrap_or("/")
}

/// Every cookie in the pane's cookie store. Works whether or not the Browser tab is open.
pub async fn cookies(app: &AppHandle) -> Result<Vec<tauri::webview::Cookie<'static>>, String> {
    with_engine(app, |webview| async move {
        webview
            .cookies()
            .map_err(|err| format!("The cookies could not be read: {err}"))
    })
    .await
}

/// Delete everything the engine stored for sites: cookies, site storage, cache. Every site is
/// signed out. Only the engine's profile is touched; other folders in [`browser_root`] stay.
pub async fn clear_browsing_data(app: &AppHandle) -> Result<(), String> {
    with_engine(app, |webview| async move {
        engine::clear_data(&webview).await?;
        // A page on screen would keep showing its signed-in state until it is loaded again.
        let _ = webview.reload();
        Ok(())
    })
    .await
}

// --- Commands (main window only) ------------------------------------------------------------

#[tauri::command]
pub fn browser_support(app: AppHandle) -> Result<BrowserSupport, String> {
    let pane = pane(&app)?;
    let reason = unavailable_reason();
    Ok(BrowserSupport {
        available: reason.is_none(),
        reason,
        data_dir: pane.data_dir().display().to_string(),
    })
}

/// The Browser tab was mounted: create the page, or take over one that exists.
#[tauri::command]
pub async fn browser_open(
    app: AppHandle,
    bounds: Bounds,
    visible: bool,
) -> Result<PaneSnapshot, String> {
    if let Some(reason) = unavailable_reason() {
        return Err(reason);
    }
    let pane = pane(&app)?;
    let _guard = pane.lifecycle.lock().await;
    let (exists, target) = {
        let mut inner = pane.lock();
        inner.attached = true;
        (inner.webview.is_some(), inner.target.clone())
    };
    if exists {
        place(&pane, Some(bounds), visible);
    } else if let Err(err) =
        engine::create(&app, bounds, visible, target.unwrap_or_else(blank), Vec::new()).await
    {
        if pane.webview().is_none() {
            pane.lock().attached = false;
            return Err(err);
        }
        // The page runs; only an extension folder failed to load.
    }
    Ok(pane.snapshot())
}

/// The Browser tab was unmounted (the rail closed): destroy the page and its engine.
#[tauri::command]
pub async fn browser_close(app: AppHandle) -> Result<(), String> {
    let pane = pane(&app)?;
    let _guard = pane.lifecycle.lock().await;
    pane.lock().attached = false;
    engine::destroy(&app).await;
    Ok(())
}

fn place(pane: &BrowserPane, bounds: Option<Bounds>, visible: bool) {
    let (webview, bounds, was_visible, had_focus) = {
        let mut inner = pane.lock();
        if !inner.attached {
            return;
        }
        if let Some(bounds) = bounds {
            inner.bounds = bounds;
        }
        let was_visible = inner.visible;
        inner.visible = visible;
        let had_focus = inner.focused;
        if !visible {
            inner.focused = false;
        }
        (inner.webview.clone(), inner.bounds, was_visible, had_focus)
    };
    let Some(webview) = webview else {
        return;
    };
    if visible {
        let rect = bounds.sanitized();
        let _ = webview.set_bounds(tauri::Rect {
            position: tauri::LogicalPosition::new(rect.x, rect.y).into(),
            size: tauri::LogicalSize::new(rect.width, rect.height).into(),
        });
        if !was_visible {
            let _ = webview.show();
        }
    } else if was_visible {
        let _ = webview.hide();
        // A hidden page must not keep the keyboard: hand it back to the Iris interface.
        if had_focus {
            if let Some(main) = webview.app_handle().get_webview(MAIN_LABEL) {
                let _ = main.set_focus();
            }
        }
    }
}

/// Move, show or hide the page. `bounds` is the placeholder's rectangle in the window.
#[tauri::command]
pub async fn browser_place(
    app: AppHandle,
    bounds: Option<Bounds>,
    visible: bool,
) -> Result<(), String> {
    let pane = pane(&app)?;
    place(&pane, bounds, visible);
    Ok(())
}

#[tauri::command]
pub async fn browser_navigate(app: AppHandle, url: String) -> Result<(), String> {
    let address = parse_address(&url, &AppOrigins::of(&app))?;
    if navigate(&app, address)? {
        Ok(())
    } else {
        Err("The Browser tab is not open.".to_string())
    }
}

fn attached_webview(app: &AppHandle) -> Result<tauri::Webview, String> {
    let pane = pane(app)?;
    let inner = pane.lock();
    match (&inner.webview, inner.attached) {
        (Some(webview), true) => Ok(webview.clone()),
        _ => Err("The Browser tab is not open.".to_string()),
    }
}

#[tauri::command]
pub async fn browser_back(app: AppHandle) -> Result<(), String> {
    engine::history(&attached_webview(&app)?, HistoryStep::Back)
}

#[tauri::command]
pub async fn browser_forward(app: AppHandle) -> Result<(), String> {
    engine::history(&attached_webview(&app)?, HistoryStep::Forward)
}

#[tauri::command]
pub async fn browser_stop(app: AppHandle) -> Result<(), String> {
    engine::history(&attached_webview(&app)?, HistoryStep::Stop)
}

#[tauri::command]
pub async fn browser_reload(app: AppHandle) -> Result<(), String> {
    attached_webview(&app)?
        .reload()
        .map_err(|err| format!("The page could not be reloaded: {err}"))
}

/// Open an address in the system browser: the page on screen, or the address of a notice.
#[tauri::command]
pub async fn browser_open_external(app: AppHandle, url: Option<String>) -> Result<(), String> {
    let address = match url {
        Some(url) => url,
        None => pane(&app)?.snapshot().url,
    };
    let address = parse_address(&address, &AppOrigins::of(&app))
        .map_err(|_| "There is no page to open in the system browser.".to_string())?;
    crate::provider_auth::open_in_system_browser(address.as_str())
}

#[tauri::command]
pub async fn browser_clear_data(app: AppHandle) -> Result<(), String> {
    clear_browsing_data(&app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).expect("test address parses")
    }

    fn dev_origins() -> AppOrigins {
        AppOrigins { dev: Some(("http".to_string(), "localhost".to_string(), Some(1420))) }
    }

    #[test]
    fn the_address_field_opens_web_pages_only() {
        let origins = AppOrigins::default();
        assert_eq!(
            parse_address("  https://example.com/docs?q=1  ", &origins).unwrap().as_str(),
            "https://example.com/docs?q=1"
        );
        assert!(parse_address("http://localhost:6901/", &origins).is_ok());
        for refused in [
            "",
            "   ",
            "example.com",
            "file:///workspace/demo-app/notes.txt",
            "javascript:alert(1)",
            "data:text/html,<p>hello</p>",
            "about:blank",
            "chrome-extension://abcdefghijklmnop/popup.html",
            "ftp://example.com/file",
            "https://",
        ] {
            assert!(parse_address(refused, &origins).is_err(), "{refused} should be refused");
        }
        assert!(parse_address(&format!("https://example.com/{}", "a".repeat(9000)), &origins).is_err());
    }

    #[test]
    fn the_pane_never_opens_the_address_iris_is_served_from() {
        let origins = dev_origins();
        for own in [
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
            "http://ipc.localhost/get_app_bootstrap",
            "http://localhost:1420/",
            "http://127.0.0.1:1420/dev-checks/chat-width.html",
        ] {
            assert!(parse_address(own, &origins).is_err(), "{own} should be refused");
            assert_eq!(destination_for(&url(own), &origins, false), Destination::Refused);
        }
        // Another port on this computer is an ordinary site.
        assert!(parse_address("http://localhost:6901/", &origins).is_ok());
        assert_eq!(
            destination_for(&url("http://localhost:1421/"), &origins, false),
            Destination::Pane
        );
        // Without a development server only the app's own hosts are refused.
        assert!(parse_address("http://localhost:1420/", &AppOrigins::default()).is_ok());
    }

    #[test]
    fn a_page_can_only_send_the_pane_to_web_pages() {
        let origins = AppOrigins::default();
        let go = |text: &str, extensions: bool| destination_for(&url(text), &origins, extensions);
        assert_eq!(go("https://example.com/", false), Destination::Pane);
        assert_eq!(go("http://example.com/", false), Destination::Pane);
        assert_eq!(go("about:blank", false), Destination::Pane);
        assert_eq!(go("mailto:someone@example.com", false), Destination::System);
        assert_eq!(go("tel:+15550100", false), Destination::System);
        for refused in [
            "file:///workspace/demo-app/notes.txt",
            "javascript:alert(1)",
            "data:text/html,<p>hello</p>",
            "about:srcdoc",
            "demo-app://open",
            "edge://settings",
        ] {
            assert_eq!(go(refused, false), Destination::Refused, "{refused}");
        }
    }

    #[test]
    fn an_empty_new_window_leaves_the_page_where_it_is() {
        let origins = AppOrigins::default();
        let open = |text: &str| new_window_destination(&url(text), &origins, false);
        assert_eq!(open("about:blank"), None);
        assert_eq!(open("https://example.com/next"), Some(Destination::Pane));
        assert_eq!(open("mailto:someone@example.com"), Some(Destination::System));
        assert_eq!(open("demo-app://open"), Some(Destination::Refused));
        // A navigation of the page itself to the blank page is still allowed.
        assert_eq!(
            destination_for(&url("about:blank"), &origins, false),
            Destination::Pane
        );
    }

    #[test]
    fn extension_pages_open_only_while_extension_support_is_on() {
        let origins = AppOrigins::default();
        let page = url("chrome-extension://abcdefghijklmnop/popup/index.html");
        assert_eq!(destination_for(&page, &origins, false), Destination::Refused);
        assert_eq!(destination_for(&page, &origins, true), Destination::Pane);
    }

    #[test]
    fn bounds_are_whole_pixels_inside_sane_limits() {
        let clean = Bounds { x: 10.4, y: 20.6, width: 300.5, height: 0.0 }.sanitized();
        assert_eq!(clean, Bounds { x: 10.0, y: 21.0, width: 301.0, height: 1.0 });
        let broken = Bounds { x: f64::NAN, y: -5.0, width: f64::INFINITY, height: 1e9 }.sanitized();
        assert_eq!(broken, Bounds { x: 0.0, y: 0.0, width: 1.0, height: 20_000.0 });
    }

    #[test]
    fn the_data_folder_is_local_by_default_and_beside_a_config_given_by_hand() {
        let config = Path::new("/workspace/iris-config/config.json");
        let local = Some(PathBuf::from("/workspace/local-data"));
        assert_eq!(
            browser_root_for(config, false, local.clone()),
            Path::new("/workspace/local-data").join("browser")
        );
        assert_eq!(
            browser_root_for(config, true, local),
            Path::new("/workspace/iris-config").join("browser")
        );
        assert_eq!(
            browser_root_for(config, false, None),
            Path::new("/workspace/iris-config").join("browser")
        );
    }

    #[test]
    fn the_engine_profile_is_one_folder_inside_the_browser_root() {
        let pane = BrowserPane::new(PathBuf::from("/workspace/local-data/browser"));
        assert_eq!(pane.root(), Path::new("/workspace/local-data/browser"));
        assert_eq!(pane.data_dir(), Path::new("/workspace/local-data/browser").join("profile"));
        assert!(pane.data_dir().starts_with(pane.root()));
        assert_ne!(pane.data_dir(), pane.root());
    }

    #[test]
    fn an_extension_answer_that_comes_late_is_still_recorded_for_its_engine() {
        let pane = BrowserPane::new(PathBuf::from("/workspace/local-data/browser"));
        let refused = PathBuf::from("/workspace/local-data/browser/extensions/aaaa");
        let slow = PathBuf::from("/workspace/local-data/browser/extensions/bbbb");
        assert_eq!(pane.extension_load(), None);

        // An engine starts with two folders. It refuses the first at once (no extension is
        // recorded for it) and takes longer over the second than anyone waits: until that
        // answer there is no finished result, so nothing is called refused.
        let run = pane.begin_engine_run();
        assert_eq!(pane.extension_load(), None);

        // The delayed answer arrives: the second folder loaded, and everything is answered.
        pane.extension_loaded(run, LoadedExtension { dir: slow.clone(), id: "slow-id".to_string() });
        assert_eq!(pane.extension_load(), None);
        pane.extensions_settled(run, vec![refused.clone(), slow.clone()]);
        let load = pane.extension_load().expect("the late result is recorded");
        assert_eq!(load.asked, vec![refused.clone(), slow.clone()]);
        assert_eq!(load.loaded, vec![LoadedExtension { dir: slow.clone(), id: "slow-id".to_string() }]);

        // Another engine runs by now: what the earlier one still says is about nothing.
        let next = pane.begin_engine_run();
        assert_eq!(pane.extension_load(), None);
        pane.extension_loaded(run, LoadedExtension { dir: refused.clone(), id: "stale".to_string() });
        pane.extensions_settled(run, vec![refused.clone()]);
        assert_eq!(pane.extension_load(), None);
        pane.extensions_settled(next, Vec::new());
        assert_eq!(pane.extension_load(), Some(ExtensionLoad { asked: Vec::new(), loaded: Vec::new() }));
    }

    #[test]
    fn a_finished_extension_result_outlives_the_engine_it_came_from() {
        let pane = BrowserPane::new(PathBuf::from("/workspace/local-data/browser"));
        let refused = PathBuf::from("/workspace/local-data/browser/extensions/aaaa");
        assert_eq!(pane.last_extension_load(), None);

        // The Browser tab is opened, the engine refuses the extension, and the tab is closed
        // again. Nothing read the result in between.
        let run = pane.begin_engine_run();
        pane.extensions_settled(run, vec![refused.clone()]);
        pane.end_engine_run();

        // The running engine's result is gone with it; the finished one is still there.
        assert_eq!(pane.extension_load(), None);
        let kept = pane.last_extension_load().expect("the finished result is kept");
        assert_eq!(kept, ExtensionLoad { asked: vec![refused.clone()], loaded: Vec::new() });

        // An engine that was closed before it answered leaves the earlier result in place,
        // and its late answers change nothing.
        let unfinished = pane.begin_engine_run();
        pane.end_engine_run();
        pane.extensions_settled(unfinished, Vec::new());
        assert_eq!(pane.last_extension_load(), Some(kept));

        // The next engine that answers replaces it.
        let next = pane.begin_engine_run();
        pane.extension_loaded(next, LoadedExtension { dir: refused.clone(), id: "engine-id".to_string() });
        pane.extensions_settled(next, vec![refused.clone()]);
        assert_eq!(pane.last_extension_load().unwrap().loaded.len(), 1);
    }

    #[test]
    fn an_engine_goes_nowhere_before_its_extensions_are_confirmed() {
        let pane = BrowserPane::new(PathBuf::from("/workspace/local-data/browser"));
        let blank = url(BLANK_URL);
        let first = url("https://example.com/first");
        let second = url("https://example.org/welcome");

        // A new engine with extension support: only the blank page. What is asked for
        // meanwhile (the address field, a window an extension opens) is kept, the latest last.
        pane.lock().attached = true;
        pane.lock().target = Some(first.clone());
        pane.begin_engine_run();
        pane.set_verified(false);
        assert!(pane.pass_or_hold(&blank));
        assert!(!pane.pass_or_hold(&second));
        // What is held belongs to this engine; the remembered address is not rewritten.
        assert_eq!(pane.lock().held, Some(second.clone()));
        assert_eq!(pane.lock().target, Some(first.clone()));

        // Verified: the held address is where the page goes, and everything passes.
        assert_eq!(pane.verified_destination(first.clone()), Some(second.clone()));
        assert!(pane.pass_or_hold(&first));
        assert_eq!(pane.lock().held, None);

        // The engine is closed, as after a failed check: the next one starts unverified
        // and with nothing held. With nothing asked meanwhile it opens where it started.
        pane.end_engine_run();
        assert!(!pane.pass_or_hold(&second));
        pane.begin_engine_run();
        assert!(pane.pass_or_hold(&blank));
        assert_eq!(pane.verified_destination(first.clone()), Some(first.clone()));
        pane.end_engine_run();
        pane.begin_engine_run();
        assert_eq!(pane.verified_destination(blank.clone()), None);
    }

    #[test]
    fn an_engine_that_runs_without_the_tab_stays_on_the_blank_page() {
        // A site was visited with an extension switched on, and the rail was closed. Data
        // is cleared or sign-ins are imported: an engine runs hidden for a moment.
        let pane = BrowserPane::new(PathBuf::from("/workspace/local-data/browser"));
        let blank = url(BLANK_URL);
        let site = url("https://example.com/account");
        pane.lock().target = Some(site.clone());
        pane.begin_engine_run();
        pane.set_verified(false);
        assert!(pane.pass_or_hold(&blank));
        // A window an extension wants to open: not shown, and not kept for later either.
        assert!(!pane.pass_or_hold(&url("https://example.org/welcome")));
        assert_eq!(pane.lock().held, None);
        // Verified: it goes nowhere, not to the remembered site and not to anything else.
        assert_eq!(pane.verified_destination(blank.clone()), None);
        assert_eq!(pane.verified_destination(site.clone()), None);
        assert!(!pane.pass_or_hold(&site));
        assert!(pane.pass_or_hold(&blank));
        // The site is still where the Browser tab opens the next time.
        pane.end_engine_run();
        assert_eq!(pane.lock().target, Some(site.clone()));
        pane.lock().attached = true;
        pane.begin_engine_run();
        assert_eq!(pane.verified_destination(site.clone()), Some(site));
    }

    #[test]
    fn a_failed_restart_detaches_before_a_temporary_engine_and_preserves_the_retry_address() {
        let pane = BrowserPane::new(PathBuf::from("/workspace/browser"));
        let site = url("https://example.com/account");
        pane.lock().target = Some(site.clone());
        pane.lock().attached = true;
        pane.end_engine_run();
        let error = "The page could not be set up: engine unavailable".to_string();
        let SyncVerdict::Close(reason) = sync_verdict(Err(error.clone())) else {
            panic!("the unverified engine must close");
        };
        let closed = pane.finish_restart(&Err(reason)).unwrap();
        assert_eq!(closed.failure, Some(error));
        assert!(!closed.open);
        assert!(!pane.lock().attached);

        // A clear or import before Try again owns a hidden, temporary engine.
        pane.begin_engine_run();
        assert!(!pane.pass_or_hold(&url("https://example.org/welcome")));
        assert_eq!(pane.verified_destination(blank()), None);
        assert!(!pane.pass_or_hold(&site));
        pane.end_engine_run();

        pane.lock().attached = true;
        let retry = pane.lock().target.clone().unwrap_or_else(blank);
        pane.begin_engine_run();
        assert_eq!(pane.verified_destination(retry), Some(site));
    }

    #[test]
    fn every_loaded_extension_is_told_at_once() {
        let pane = BrowserPane::new(PathBuf::from("/workspace/local-data/browser"));
        let heard = std::sync::Arc::new(Mutex::new(Vec::<LoadedExtension>::new()));
        let sink = std::sync::Arc::clone(&heard);
        pane.lock().loaded_listener =
            Some(std::sync::Arc::new(move |loaded: &LoadedExtension| sink.lock().unwrap().push(loaded.clone())));
        let first = LoadedExtension {
            dir: PathBuf::from("/workspace/local-data/browser/extensions/aaaa"),
            id: "engine-first".to_string(),
        };
        let second = LoadedExtension {
            dir: PathBuf::from("/workspace/local-data/browser/extensions/bbbb"),
            id: "engine-second".to_string(),
        };

        // The first of two loads; the second never answers, the wait runs out and the
        // engine is closed. The first id was told before that.
        let run = pane.begin_engine_run();
        pane.extension_loaded(run, first.clone());
        assert_eq!(*heard.lock().unwrap(), vec![first.clone()]);
        assert_eq!(pane.extension_load(), None);
        pane.end_engine_run();
        assert_eq!(pane.last_extension_load(), None);

        // An answer that arrives after its engine was closed is not this engine's result,
        // and the extension is in the profile all the same: it is still told.
        pane.extension_loaded(run, second.clone());
        assert_eq!(*heard.lock().unwrap(), vec![first, second]);
        assert!(pane.lock().loaded_extensions.is_empty());
    }

    #[test]
    fn what_must_not_run_is_asked_as_each_engine_starts() {
        // Two extensions load for the first time. While they do, one is switched off: the
        // restart waits for its turn, and the first engine goes on loading meanwhile.
        let pane = BrowserPane::new(PathBuf::from("/workspace/local-data/browser"));
        assert!(pane.forbidden_now(false).unwrap().is_empty());
        assert!(pane.forbidden_now(true).is_err());
        pane.lock().forbidden_source = Some(std::sync::Arc::new(|| Err("damaged index".into())));
        assert_eq!(pane.forbidden_now(true).unwrap_err(), "damaged index");
        assert!(pane.forbidden_now(false).unwrap().is_empty());
        let recorded = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let (sink, read) = (std::sync::Arc::clone(&recorded), std::sync::Arc::clone(&recorded));
        pane.lock().loaded_listener =
            Some(std::sync::Arc::new(move |loaded: &LoadedExtension| sink.lock().unwrap().push(loaded.id.clone())));
        pane.lock().forbidden_source = Some(std::sync::Arc::new(move || Ok(read.lock().unwrap().clone())));

        let run = pane.begin_engine_run();
        // The change is made here: nothing is known about the extension yet.
        let at_the_change = pane.forbidden_now(true).unwrap();
        assert!(at_the_change.is_empty());
        // The first engine finishes loading it while the restart waits.
        pane.extension_loaded(run, LoadedExtension {
            dir: PathBuf::from("/workspace/local-data/browser/extensions/aaaa"),
            id: "engine-first".to_string(),
        });
        pane.end_engine_run();
        // The replacement engine asks as it starts, and is held to it.
        let forbidden = pane.forbidden_now(true).unwrap();
        assert!(forbidden.contains("engine-first"));
        assert_eq!(cleanup_failure(&at_the_change, Some("engine-first"), "could not be removed", "busy"), None);
        let line = cleanup_failure(&forbidden, Some("engine-first"), "could not be removed", "busy").unwrap();
        assert!(matches!(sync_verdict(Ok(Err(sync_outcome(&[], &[line]).unwrap_err()))), SyncVerdict::Close(_)));
    }

    #[test]
    fn a_restart_that_left_no_page_tells_the_tab_why() {
        // The replacement webview could not be created at all: nothing was verified yet.
        let failed = Err("The page could not be started: no window".to_string());
        let closed = restart_failure(&failed, false).expect("the tab is told");
        assert!(!closed.open);
        assert_eq!(closed.failure.as_deref(), Some("The page could not be started: no window"));
        // The same for an engine that was closed because its extensions were not confirmed.
        assert!(restart_failure(&Err("The page was closed.".to_string()), false).is_some());
        // A page runs and a wanted extension did not load: that is not the end of the page.
        assert_eq!(restart_failure(&Err("demo: not loaded".to_string()), true), None);
        assert_eq!(restart_failure(&Ok(()), true), None);
        assert_eq!(restart_failure(&Ok(()), false), None);
    }

    #[test]
    fn a_page_closed_for_good_says_why() {
        let closed = serde_json::to_value(PaneSnapshot::default()).unwrap();
        assert_eq!(closed["open"], false);
        assert!(closed["failure"].is_null());
        let failed = serde_json::to_value(PaneSnapshot {
            failure: Some("The engine was closed.".to_string()),
            ..PaneSnapshot::default()
        })
        .unwrap();
        assert_eq!(failed["open"], false);
        assert_eq!(failed["failure"], "The engine was closed.");
    }

    #[test]
    fn an_engine_whose_extensions_are_not_confirmed_is_closed() {
        let lines = |items: &[&str]| items.iter().map(|item| item.to_string()).collect::<Vec<_>>();
        // Everything loaded and the profile holds nothing else.
        assert_eq!(sync_outcome(&[], &[]), Ok(()));
        assert_eq!(sync_verdict(Ok(Ok(()))), SyncVerdict::Keep(Ok(())));

        // A wanted extension did not load: the page stays, and the caller is told which.
        let refused = sync_outcome(&lines(&["demo: not loaded"]), &[]).unwrap_err();
        assert!(!refused.unenforced);
        assert_eq!(sync_verdict(Ok(Err(refused))), SyncVerdict::Keep(Err("demo: not loaded".to_string())));

        // The profile could not be listed, or an extension that is switched off could not be
        // removed from it: it may still run, so the engine is closed and the reason says so.
        for cleanup in [
            "the extensions in the profile could not be listed: access denied",
            "an extension that is not wanted could not be removed: busy",
        ] {
            let failure = sync_outcome(&lines(&["demo: not loaded"]), &lines(&[cleanup])).unwrap_err();
            assert!(failure.unenforced);
            assert_eq!(failure.message, cleanup);
            match sync_verdict(Ok(Err(failure))) {
                SyncVerdict::Close(reason) => {
                    assert!(reason.contains(cleanup), "{reason}");
                    assert!(reason.contains("Open the Browser tab again to retry"), "{reason}");
                }
                other => panic!("the engine was kept: {other:?}"),
            }
        }

        // Only an extension Iris loaded before counts. The engine's own extensions cannot be
        // removed, and a profile that could not be listed harms nobody while nothing is
        // forbidden.
        let forbidden: std::collections::HashSet<String> = ["retired-id".to_string()].into_iter().collect();
        let none = std::collections::HashSet::new();
        assert_eq!(cleanup_failure(&forbidden, Some("built-in-id"), "could not be removed", "E_FAIL"), None);
        assert_eq!(
            cleanup_failure(&forbidden, Some("retired-id"), "could not be removed", "E_FAIL").as_deref(),
            Some("could not be removed: E_FAIL")
        );
        assert!(cleanup_failure(&forbidden, None, "could not be listed", "E_FAIL").is_some());
        assert_eq!(cleanup_failure(&none, None, "could not be listed", "E_FAIL"), None);
        assert_eq!(cleanup_failure(&none, Some("built-in-id"), "could not be removed", "E_FAIL"), None);

        // The profile could not be reached at all, so nothing was looked at. With an
        // extension that must not run, the engine is closed; with none, it is merely an
        // engine without extensions.
        let unreachable = profile_unavailable(&forbidden, "no profile".to_string());
        assert!(unreachable.unenforced);
        assert!(matches!(sync_verdict(Ok(Err(unreachable))), SyncVerdict::Close(_)));
        let harmless = profile_unavailable(&none, "no profile".to_string());
        assert!(!harmless.unenforced);
        assert_eq!(sync_verdict(Ok(Err(harmless))), SyncVerdict::Keep(Err("no profile".to_string())));

        // An extension in the profile whose id could not be read is never removed: it may
        // be one this engine just loaded. It may also be one that must not run, so with any
        // of those the profile counts as not gone through.
        let wanted: std::collections::HashSet<String> = ["loaded-id".to_string()].into_iter().collect();
        assert_eq!(profile_entry("loaded-id", &wanted), ProfileEntry::Wanted);
        assert_eq!(profile_entry("retired-id", &wanted), ProfileEntry::Unwanted);
        assert_eq!(profile_entry("", &wanted), ProfileEntry::Unidentified);
        assert_eq!(profile_entry("", &none), ProfileEntry::Unidentified);
        let unreadable = cleanup_failure(&forbidden, None, "could not be identified", "its id could not be read");
        let failure = sync_outcome(&[], &[unreadable.expect("it counts")]).unwrap_err();
        assert!(matches!(sync_verdict(Ok(Err(failure))), SyncVerdict::Close(_)));
        assert_eq!(cleanup_failure(&none, None, "could not be identified", "its id could not be read"), None);

        // A folder the engine loaded without an id is not a loaded extension: it runs
        // unnamed, and the engine is closed whatever else is forbidden.
        let unnamed = sync_outcome(&[], &[unidentified_load("demo")]).unwrap_err();
        assert!(unnamed.message.contains("demo"));
        assert!(matches!(sync_verdict(Ok(Err(unnamed))), SyncVerdict::Close(_)));

        // The wait ran out before the engine had answered: nothing is confirmed either.
        match sync_verdict(Err("Loading extensions took too long.".to_string())) {
            SyncVerdict::Close(reason) => assert_eq!(reason, "Loading extensions took too long."),
            other => panic!("the engine was kept: {other:?}"),
        }
    }

    #[test]
    fn a_new_pane_is_closed_and_starts_without_extension_support() {
        let pane = BrowserPane::new(PathBuf::from("/workspace/local-data/browser"));
        assert_eq!(pane.snapshot(), PaneSnapshot::default());
        assert!(!pane.snapshot().open);
        let options = pane.lock().options.clone();
        assert!(!options.extensions_enabled);
        assert!(options.extension_dirs.is_empty());
    }

    #[test]
    fn the_state_sent_to_the_interface_is_camel_case() {
        let json = serde_json::to_value(PaneSnapshot {
            open: true,
            url: "https://example.com/".to_string(),
            title: "Example".to_string(),
            loading: false,
            can_go_back: true,
            can_go_forward: false,
            failure: None,
        })
        .expect("serialize");
        assert_eq!(json["canGoBack"], true);
        assert_eq!(json["canGoForward"], false);
        let support = serde_json::to_value(BrowserSupport {
            available: false,
            reason: Some("Not here".to_string()),
            data_dir: "/workspace/local-data/browser/profile".to_string(),
        })
        .expect("serialize");
        assert_eq!(support["dataDir"], "/workspace/local-data/browser/profile");
    }

    #[test]
    fn a_stored_cookie_is_matched_by_name_value_host_and_path() {
        use tauri::webview::Cookie;
        let wanted = Cookie::build(("session", "abc")).domain("..example.com").path("/").build();
        let stored = Cookie::build(("session", "abc")).domain(".example.com").path("/").build();
        assert!(same_cookie(&stored, &wanted));
        for other in [
            Cookie::build(("session", "abc")).domain("www.example.com").path("/").build(),
            Cookie::build(("session", "other")).domain(".example.com").path("/").build(),
            Cookie::build(("other", "abc")).domain(".example.com").path("/").build(),
            Cookie::build(("session", "abc")).domain(".example.com").path("/account").build(),
        ] {
            assert!(!same_cookie(&other, &wanted), "{other:?}");
        }
    }

    #[test]
    fn a_cookie_is_checked_against_the_clock_at_the_moment_of_its_write() {
        use tauri::webview::cookie::time::{Duration, OffsetDateTime};
        use tauri::webview::Cookie;
        let prepared = OffsetDateTime::from_unix_timestamp(1_900_000_000).expect("a moment");
        // Good for another 90 seconds when the batch was put together.
        let brief = Cookie::build(("session", "abc"))
            .domain("example.com")
            .expires(prepared + Duration::seconds(90))
            .build();
        assert_eq!(write_decision(&brief, false, prepared), None);
        // The engine took two minutes to start (the computer slept): the cookie is past its
        // expiry and must not be handed over, with the tab open or closed.
        let dispatched = prepared + Duration::seconds(120);
        assert_eq!(write_decision(&brief, false, dispatched), Some(CookieWrite::Expired));
        assert_eq!(write_decision(&brief, true, dispatched), Some(CookieWrite::Expired));
        // About to expire counts as expired; exactly at the margin too.
        assert_eq!(write_decision(&brief, true, prepared + Duration::seconds(30)), Some(CookieWrite::Expired));
        assert_eq!(write_decision(&brief, true, prepared + Duration::seconds(29)), None);

        let session = Cookie::build(("tab", "abc")).domain("example.com").build();
        assert_eq!(write_decision(&session, false, dispatched), Some(CookieWrite::NeedsOpenTab));
        assert_eq!(write_decision(&session, true, dispatched), None);
    }

    #[test]
    fn a_write_that_waited_in_a_queue_is_checked_when_it_runs_not_when_it_was_queued() {
        use std::cell::{Cell, RefCell};
        use tauri::webview::cookie::time::{Duration, OffsetDateTime};
        use tauri::webview::Cookie;
        let queued_at = OffsetDateTime::from_unix_timestamp(1_900_000_000).expect("a moment");
        let batch = vec![
            Cookie::build(("brief", "a")).domain("example.com").expires(queued_at + Duration::seconds(90)).build(),
            Cookie::build(("lasting", "b")).domain("example.com").expires(queued_at + Duration::days(30)).build(),
            Cookie::build(("tab", "c")).domain("example.com").build(),
        ];
        let clock = Cell::new(queued_at);
        let handed_over = RefCell::new(Vec::new());
        // The operation as it is queued for the engine's thread: it reads the clock itself.
        let queued = || {
            write_each_now(&batch, true, || clock.get(), |cookie| {
                handed_over.borrow_mut().push((cookie.name().to_string(), clock.get()));
                true
            })
        };
        // The computer sleeps for two minutes between queueing and execution.
        clock.set(queued_at + Duration::seconds(120));
        let attempted = queued();
        assert_eq!(attempted, vec![Err(CookieWrite::Expired), Ok(true), Ok(true)]);
        let names: Vec<String> = handed_over.borrow().iter().map(|(name, _)| name.clone()).collect();
        assert_eq!(names, vec!["lasting", "tab"], "the expired cookie never reaches the engine");

        // Run without delay, all three are written; the clock is read once per cookie.
        clock.set(queued_at);
        handed_over.borrow_mut().clear();
        let reads = Cell::new(0);
        let attempted = write_each_now(
            &batch,
            true,
            || {
                reads.set(reads.get() + 1);
                clock.get()
            },
            |_| true,
        );
        assert_eq!(attempted, vec![Ok(true), Ok(true), Ok(true)]);
        assert_eq!(reads.get(), 3);
        // A cookie that passes its expiry while earlier ones are written stays out as well.
        let ticking = Cell::new(queued_at);
        let attempted = write_each_now(
            &[batch[1].clone(), batch[0].clone()],
            true,
            || ticking.get(),
            |_| {
                ticking.set(queued_at + Duration::seconds(120));
                true
            },
        );
        assert_eq!(attempted, vec![Ok(true), Err(CookieWrite::Expired)]);
    }

    #[test]
    fn extension_restart_keeps_only_session_cookies_with_their_original_scope() {
        use serde_json::json;
        let scoped = json!({
            "name": "example", "value": "demo", "domain": ".example.test", "path": "/app",
            "secure": true, "httpOnly": true, "sameSite": "Strict",
            "partitionKey": { "topLevelSite": "https://shop.test", "hasCrossSiteAncestor": true }
        });
        let mut session = scoped.clone();
        session["session"] = json!(true);
        session["expires"] = json!(-1);
        session["size"] = json!(11);
        let reply = json!({ "cookies": [
            session,
            { "session": false, "expires": 1234567890 },
            { "session": true, "partitionKeyOpaque": true },
            { "session": true, "domain": "host.example.test", "name": "id", "value": "test" }
        ]});
        let kept = session_for_restart(&reply.to_string()).unwrap();
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0], scoped);
        assert_eq!(kept[1]["domain"], "host.example.test");
        assert!(kept[1].get("sameSite").is_none());
        assert!(session_for_restart(r#"{"cookies":[{}]}"#).is_none());
        assert!(session_for_restart("{}").is_none());
    }

    #[test]
    fn a_cookie_without_an_expiry_is_a_session_cookie() {
        use tauri::webview::cookie::time::{Duration, OffsetDateTime};
        use tauri::webview::Cookie;
        assert!(is_session_cookie(&Cookie::build(("session", "abc")).domain("example.com").build()));
        let dated = Cookie::build(("session", "abc")).expires(OffsetDateTime::now_utc()).build();
        assert!(!is_session_cookie(&dated));
        let aged = Cookie::build(("session", "abc")).max_age(Duration::hours(1)).build();
        assert!(!is_session_cookie(&aged));
    }

    #[test]
    fn the_pane_webview_is_not_the_main_webview() {
        assert_ne!(PANE_LABEL, MAIN_LABEL);
        // The capability file grants to the main webview by label and names nothing else.
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).expect("capability");
        assert_eq!(capability["webviews"], serde_json::json!([MAIN_LABEL]));
        assert!(capability.get("windows").is_none());
        assert!(capability.get("remote").is_none());
    }
}
