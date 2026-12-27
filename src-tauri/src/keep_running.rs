//! Keeping Iris reachable for paired devices when nobody is looking at its window.
//!
//! While Web and mobile access is on:
//! - closing the main window hides it instead, and Iris stays in the tray (`close_action`,
//!   `watch_close`). The first time, the person is told once what happened and how to quit.
//! - a tray icon offers Open Iris, the access switch and Quit Iris (`sync_tray`).
//! - Iris can start, hidden, when the person signs in to the computer (`start_at_login`),
//!   through the platform's own per-user mechanism. No installer, no administrator rights.
//!
//! While access is off there is no tray icon and closing the window quits, as it always did.

use crate::workspace_settings::apply_and_save;
use crate::AppState;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{CheckMenuItemBuilder, MenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WindowEvent};

/// Given to Iris when it is started at sign-in: it then starts without showing its window.
pub const START_HIDDEN_ARG: &str = "--hidden";
/// Emitted to the main webview (`bool`: shown) when the desktop window hides/minimises or returns.
pub const WINDOW_VISIBLE_EVENT: &str = "iris://window-visible";
const TRAY_ID: &str = "iris";

/// Set once Quit Iris was chosen, so nothing on the way out is mistaken for "close the window".
#[derive(Default)]
pub struct Quitting(AtomicBool);

/// Last visibility value sent to the main webview so resize/focus churn while visible is silent.
pub struct WindowVisibility(AtomicBool);

impl Default for WindowVisibility {
    fn default() -> Self {
        Self(AtomicBool::new(true))
    }
}

impl WindowVisibility {
    pub fn set_initial(&self, shown: bool) {
        self.0.store(shown, Ordering::SeqCst);
    }

    /// Record `shown`, returning `Some(shown)` only when it differs from the previous value.
    pub fn transition(&self, shown: bool) -> Option<bool> {
        let prev = self.0.swap(shown, Ordering::SeqCst);
        (prev != shown).then_some(shown)
    }
}

/// Whether a window is actually shown on screen (not hidden to the tray and not minimised).
/// On Windows, minimising reports a `0x0` inner size alongside `is_minimized() == true`.
pub fn window_is_shown(visible: bool, minimized: bool, size: (u32, u32)) -> bool {
    visible && !minimized && size.0 > 0 && size.1 > 0
}

/// Notify the main webview when the window's shown state flips.
pub fn emit_window_visibility(app: &AppHandle, shown: bool) {
    if let Some(state) = app.try_state::<WindowVisibility>() {
        if state.transition(shown).is_some() {
            let _ = app.emit_to(crate::MAIN_LABEL, WINDOW_VISIBLE_EVENT, shown);
        }
    }
}

/// Watch resize and focus events on the main window so the webview pauses animations when
/// minimised or hidden (WebView2 keeps `document.visibilityState === 'visible'`).
pub fn watch_window_visibility(window: &WebviewWindow, initially_shown: bool) {
    let app = window.app_handle().clone();
    if let Some(state) = app.try_state::<WindowVisibility>() {
        state.set_initial(initially_shown);
    }
    let watched = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Resized(size) => {
            let visible = watched.is_visible().unwrap_or(true);
            let minimized = watched.is_minimized().unwrap_or(false);
            emit_window_visibility(&app, window_is_shown(visible, minimized, (size.width, size.height)));
        }
        WindowEvent::Focused(_) => {
            let visible = watched.is_visible().unwrap_or(true);
            let minimized = watched.is_minimized().unwrap_or(false);
            let size = watched.inner_size().map(|s| (s.width, s.height)).unwrap_or((1, 1));
            emit_window_visibility(&app, window_is_shown(visible, minimized, size));
        }
        _ => {}
    });
}

#[derive(Debug, PartialEq, Eq)]
pub enum CloseAction {
    /// Let the window close; Iris quits with its last window, as it always did.
    Quit,
    /// Keep Iris running without its window. `tell` when the person has not been told yet.
    Hide { tell: bool },
}

/// What closing the main window does.
pub fn close_action(access_on: bool, quitting: bool, told_before: bool) -> CloseAction {
    if access_on && !quitting {
        CloseAction::Hide { tell: !told_before }
    } else {
        CloseAction::Quit
    }
}

/// Bring the main window back: from the tray, or when Iris is started again while running.
pub fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(crate::MAIN_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        emit_window_visibility(app, true);
    }
}

/// Bring the main window back when the person clicked an alert. The page cannot do it itself
/// while the window is minimized or in the tray.
#[tauri::command]
pub fn show_main_window(app: AppHandle) {
    show_window(&app);
}

/// Decide what closing the main window does, each time it is asked to close.
pub fn watch_close(window: &WebviewWindow) {
    let app = window.app_handle().clone();
    let closing = window.clone();
    window.on_window_event(move |event| {
        let WindowEvent::CloseRequested { api, .. } = event else {
            return;
        };
        let state = app.state::<AppState>();
        let Ok(access) = state.snapshot_config().map(|cfg| cfg.web_access) else {
            return;
        };
        let quitting = app.state::<Quitting>().0.load(Ordering::SeqCst);
        let CloseAction::Hide { tell } = close_action(access.enabled, quitting, access.close_notice_shown) else {
            return;
        };
        api.prevent_close();
        let _ = closing.hide();
        emit_window_visibility(&app, false);
        if tell {
            use tauri_plugin_dialog::DialogExt;
            // Remembered first: the notice is for once, even if saving it later fails.
            let _ = apply_and_save(&state.config_path, &state.config, |cfg| {
                cfg.web_access.close_notice_shown = true;
                Ok(())
            });
            let place = if cfg!(target_os = "macos") {
                "in the menu bar at the top of the screen"
            } else if cfg!(windows) {
                "next to the clock on the taskbar (it may be behind the small arrow there)"
            } else {
                "in the system tray"
            };
            app.dialog()
                .message(format!(
                    "Iris is still running, so your phone and other paired devices can reach it.\n\n\
                     To open it again, click the Iris icon {place}. To quit, right-click that icon \
                     and choose Quit Iris.\n\n\
                     This happens while Web and mobile access is on. You will not be told again."
                ))
                .title("Iris is still running")
                .show(|_| {});
        }
    });
}

/// Show the tray icon while access is on and take it away when it is off. A window that was
/// hidden comes back when access is turned off, since nothing else would lead to it.
pub fn sync_tray(app: &AppHandle, access_on: bool) {
    if !access_on {
        if app.remove_tray_by_id(TRAY_ID).is_some() {
            show_window(app);
        }
        return;
    }
    if app.tray_by_id(TRAY_ID).is_some() {
        return;
    }
    let built = CheckMenuItemBuilder::with_id("access", "Web and mobile access")
        .checked(true)
        .build(app)
        .and_then(|access| {
            MenuBuilder::new(app)
                .text("open", "Open Iris")
                .item(&access)
                .separator()
                .text("quit", "Quit Iris")
                .build()
        })
        .and_then(|menu| {
            let mut tray = TrayIconBuilder::with_id(TRAY_ID)
                .tooltip("Iris: on for your paired devices")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show_window(app),
                    "access" => {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = crate::web_access::switch(&app, false, None).await;
                            // An open Settings section follows a change made from the tray.
                            let _ = app.emit_to(crate::MAIN_LABEL, crate::web_access::CHANGED_EVENT, ());
                        });
                    }
                    "quit" => {
                        app.state::<Quitting>().0.store(true, Ordering::SeqCst);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show_window(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)
        });
    if let Err(err) = built {
        eprintln!("Iris could not show its tray icon: {err}");
    }
}

// --- Starting at sign-in ----------------------------------------------------------------

/// Where a platform keeps "start this when I sign in", for the current person only.
#[derive(Debug, PartialEq, Eq)]
pub enum LoginEntry {
    /// Windows: a value named `Iris` under the person's own `Run` key.
    Registry { command: String },
    /// Linux (an XDG autostart entry) and macOS (a launch agent): one small file.
    File { path: PathBuf, body: String },
}

const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "Iris";

/// The entry that starts `exe` hidden at sign-in on `os` (`std::env::consts::OS`). `base`
/// is the person's folder such entries live under: `~/.config` on Linux, `~/Library` on
/// macOS; unused on Windows. `None` on a platform Iris has no mechanism for.
pub fn login_entry(os: &str, base: &Path, exe: &Path) -> Option<LoginEntry> {
    let exe = exe.display().to_string();
    match os {
        "windows" => Some(LoginEntry::Registry { command: format!("\"{exe}\" {START_HIDDEN_ARG}") }),
        "linux" => Some(LoginEntry::File {
            path: base.join("autostart").join("iris.desktop"),
            body: format!(
                "[Desktop Entry]\nType=Application\nName=Iris\nComment=Start Iris for your paired devices\n\
                 Exec=\"{}\" {START_HIDDEN_ARG}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n",
                exe.replace('\\', "\\\\").replace('"', "\\\"")
            ),
        }),
        "macos" => Some(LoginEntry::File {
            path: base.join("LaunchAgents").join("dev.iris.desktop.plist"),
            body: format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
                 <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
                 <plist version=\"1.0\">\n<dict>\n\
                 \t<key>Label</key>\n\t<string>dev.iris.desktop</string>\n\
                 \t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>{}</string>\n\t\t<string>{START_HIDDEN_ARG}</string>\n\t</array>\n\
                 \t<key>RunAtLoad</key>\n\t<true/>\n\
                 </dict>\n</plist>\n",
                exe.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
            ),
        }),
        _ => None,
    }
}

/// Write the entry, or remove it. `reg` runs the Windows registry tool with these
/// arguments; only a `Registry` entry uses it. Removing an entry that is not there is fine.
pub fn write_login_entry(
    entry: &LoginEntry,
    enabled: bool,
    reg: &dyn Fn(&[&str]) -> Result<(), String>,
) -> Result<(), String> {
    match (entry, enabled) {
        (LoginEntry::Registry { command }, true) => {
            reg(&["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", command, "/f"])
        }
        // The tool reports a value that is not there as a failure; that is the wanted state.
        (LoginEntry::Registry { .. }, false) => {
            let _ = reg(&["delete", RUN_KEY, "/v", RUN_VALUE, "/f"]);
            Ok(())
        }
        (LoginEntry::File { path, body }, true) => path
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::write(path, body))
            .map_err(|e| format!("Iris could not write {}: {e}", path.display())),
        (LoginEntry::File { path, .. }, false) => match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                Err(format!("Iris could not remove {}: {e}", path.display()))
            }
            _ => Ok(()),
        },
    }
}

/// Make this copy of Iris start, hidden, when the person signs in to the computer, or stop.
pub fn start_at_login(enabled: bool) -> Result<(), String> {
    let unsupported = || "Iris cannot start by itself at sign-in on this kind of computer.".to_string();
    let dirs = directories::BaseDirs::new().ok_or_else(unsupported)?;
    let base = if cfg!(target_os = "macos") {
        dirs.home_dir().join("Library")
    } else {
        dirs.config_dir().to_path_buf()
    };
    // An AppImage runs from a mount that changes; the file the person keeps is in `APPIMAGE`.
    let exe = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .map_or_else(std::env::current_exe, Ok)
        .map_err(|e| format!("Iris could not find its own program file: {e}"))?;
    let entry = login_entry(std::env::consts::OS, &base, &exe).ok_or_else(unsupported)?;
    write_login_entry(&entry, enabled, &|args| {
        let mut command = std::process::Command::new("reg.exe");
        command.args(args).stdin(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // no console window
        }
        let done = command.output().map_err(|e| format!("Iris could not change the sign-in setting: {e}"))?;
        if done.status.success() {
            Ok(())
        } else {
            Err(format!(
                "Windows did not accept the sign-in setting: {}",
                String::from_utf8_lossy(&done.stderr).trim()
            ))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn closing_hides_only_while_access_is_on_and_nobody_asked_to_quit() {
        // Access off: closing quits, exactly as before, whatever else is true.
        for (quitting, told) in [(false, false), (false, true), (true, false), (true, true)] {
            assert_eq!(close_action(false, quitting, told), CloseAction::Quit);
        }
        // Access on: closing hides.
        assert_eq!(close_action(true, false, true), CloseAction::Hide { tell: false });
        // Quit Iris always quits.
        assert_eq!(close_action(true, true, false), CloseAction::Quit);
        assert_eq!(close_action(true, true, true), CloseAction::Quit);
    }

    #[test]
    fn the_person_is_told_the_first_time_and_never_again() {
        let mut told = false;
        let mut notices = 0;
        for _ in 0..5 {
            if let CloseAction::Hide { tell } = close_action(true, false, told) {
                if tell {
                    notices += 1;
                    told = true; // what `watch_close` saves as `closeNoticeShown`
                }
            }
        }
        assert_eq!(notices, 1);
        // Turning access off and on again later does not bring the notice back.
        assert_eq!(close_action(false, false, told), CloseAction::Quit);
        assert_eq!(close_action(true, false, told), CloseAction::Hide { tell: false });
    }

    #[test]
    fn each_platform_gets_its_own_per_user_entry_that_starts_iris_hidden() {
        let exe = Path::new("/opt/Iris App/iris");
        assert_eq!(
            login_entry("windows", Path::new("unused"), Path::new(r"C:\Program Files\Iris\iris.exe")),
            Some(LoginEntry::Registry { command: r#""C:\Program Files\Iris\iris.exe" --hidden"#.to_string() })
        );

        let Some(LoginEntry::File { path, body }) = login_entry("linux", Path::new("/home/alex/.config"), exe) else {
            panic!("linux has an entry");
        };
        assert_eq!(path, Path::new("/home/alex/.config").join("autostart").join("iris.desktop"));
        assert!(body.starts_with("[Desktop Entry]\nType=Application\nName=Iris\n"), "{body}");
        assert!(body.contains("\nExec=\"/opt/Iris App/iris\" --hidden\n"), "{body}");

        let Some(LoginEntry::File { path, body }) = login_entry("macos", Path::new("/Users/alex/Library"), Path::new("/Applications/Iris & Co/Iris.app/Contents/MacOS/iris")) else {
            panic!("macos has an entry");
        };
        assert_eq!(path, Path::new("/Users/alex/Library").join("LaunchAgents").join("dev.iris.desktop.plist"));
        assert!(body.contains("<string>/Applications/Iris &amp; Co/Iris.app/Contents/MacOS/iris</string>\n\t\t<string>--hidden</string>"), "{body}");
        assert!(body.contains("<key>RunAtLoad</key>\n\t<true/>"), "{body}");
        assert!(body.contains("<string>dev.iris.desktop</string>"), "{body}");

        assert_eq!(login_entry("freebsd", Path::new("/home/alex/.config"), exe), None);
    }

    #[test]
    fn the_file_entry_is_written_and_removed() {
        let home = tempfile::tempdir().unwrap();
        let no_registry = |_: &[&str]| -> Result<(), String> { panic!("a file entry never touches the registry") };
        for os in ["linux", "macos"] {
            let entry = login_entry(os, home.path(), Path::new("/opt/iris/iris")).unwrap();
            let LoginEntry::File { path, body } = &entry else { panic!() };
            assert!(!path.exists());

            write_login_entry(&entry, true, &no_registry).unwrap();
            assert_eq!(&std::fs::read_to_string(path).unwrap(), body);
            // Turning it on twice is the same as once.
            write_login_entry(&entry, true, &no_registry).unwrap();

            write_login_entry(&entry, false, &no_registry).unwrap();
            assert!(!path.exists());
            // Turning it off when it is already off is fine.
            write_login_entry(&entry, false, &no_registry).unwrap();
        }
    }

    #[test]
    fn the_windows_entry_is_one_value_under_the_persons_own_run_key() {
        let ran = RefCell::new(Vec::<Vec<String>>::new());
        let reg = |args: &[&str]| -> Result<(), String> {
            ran.borrow_mut().push(args.iter().map(|a| a.to_string()).collect());
            Ok(())
        };
        let entry = login_entry("windows", Path::new("unused"), Path::new(r"C:\Apps\Iris\iris.exe")).unwrap();
        write_login_entry(&entry, true, &reg).unwrap();
        write_login_entry(&entry, false, &reg).unwrap();
        let run_key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        assert_eq!(
            *ran.borrow(),
            [
                vec!["add", run_key, "/v", "Iris", "/t", "REG_SZ", "/d", r#""C:\Apps\Iris\iris.exe" --hidden"#, "/f"],
                vec!["delete", run_key, "/v", "Iris", "/f"],
            ]
        );
        // Never the key for every person on the computer, which needs administrator rights.
        assert!(ran.borrow().iter().flatten().all(|arg| !arg.to_uppercase().contains("HKLM")));

        // A refusal to add is passed on; a value that is already gone is not a failure.
        let refuses = |_: &[&str]| -> Result<(), String> { Err("Access is denied.".to_string()) };
        assert_eq!(write_login_entry(&entry, true, &refuses), Err("Access is denied.".to_string()));
        assert_eq!(write_login_entry(&entry, false, &refuses), Ok(()));
    }

    #[test]
    fn window_visibility_reports_shown_only_when_visible_unminimised_and_non_empty() {
        assert!(window_is_shown(true, false, (1280, 840)));
        // Minimised on macOS/Linux (size non-zero) or Windows (size 0x0).
        assert!(!window_is_shown(true, true, (1280, 840)));
        assert!(!window_is_shown(true, true, (0, 0)));
        assert!(!window_is_shown(true, false, (0, 0)));
        // Hidden to tray or started with --hidden.
        assert!(!window_is_shown(false, false, (1280, 840)));
        assert!(!window_is_shown(false, true, (0, 0)));
    }

    #[test]
    fn window_visibility_emits_only_on_actual_transitions() {
        let vis = WindowVisibility::default();
        // Repeated resize/focus events while visible produce no transition.
        assert_eq!(vis.transition(true), None);
        assert_eq!(vis.transition(true), None);
        // Minimising or hiding transitions once.
        assert_eq!(vis.transition(false), Some(false));
        assert_eq!(vis.transition(false), None);
        // Restoring transitions once.
        assert_eq!(vis.transition(true), Some(true));
        assert_eq!(vis.transition(true), None);

        // Starting hidden records false without emitting, then showing transitions to true.
        vis.set_initial(false);
        assert_eq!(vis.transition(false), None);
        assert_eq!(vis.transition(true), Some(true));
    }
}
