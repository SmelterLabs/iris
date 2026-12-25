//! Alerts as Windows notifications (toasts), under Iris's own name and icon.
//!
//! Windows shows toasts only for an app it knows. An app without a package is made known by a
//! key for the current person, `HKCU\Software\Classes\AppUserModelId\<app id>`, with its name and
//! the path of its icon. The app id is the bundle identifier, which the installer also puts on
//! the Start menu shortcut. Only the real program writes the key (see
//! `deep_link::iris_program`); the uninstaller removes it (`nsis/hooks.nsh`).
//!
//! A toast carries an `iris://` link and Windows opens that link on a click. This needs no COM
//! server and works for as long as the toast is in the notification center: a running Iris gets
//! the link through the single-instance hand-over, which also brings its window back, and a
//! closed one is started with it.
//!
//! The commands exist on every platform and are only called on Windows; macOS and Linux show
//! alerts through the page's own `Notification`.

#[cfg(any(windows, test))]
fn escape_xml(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            // XML has no way to write these, and one of them would lose the whole toast.
            c if (c.is_control() && !matches!(c, '\n' | '\t')) || matches!(c, '\u{fffe}' | '\u{ffff}') => {
                out.push(' ')
            }
            c => out.push(c),
        }
    }
    out
}

/// The toast's content. A link that is not Iris's own is refused: Windows would open it.
#[cfg(any(windows, test))]
fn toast_xml(title: &str, body: &str, link: &str) -> Result<String, String> {
    if !link.starts_with("iris://") {
        return Err("An alert can only open Iris.".to_string());
    }
    Ok(format!(
        "<toast activationType=\"protocol\" launch=\"{}\"><visual><binding template=\"ToastGeneric\">\
         <text>{}</text><text>{}</text></binding></visual></toast>",
        escape_xml(link),
        escape_xml(title),
        escape_xml(body)
    ))
}

/// Windows allows 64 characters in a tag and run ids have no fixed length, so a digest is used.
#[cfg(any(windows, test))]
fn short_tag(tag: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(tag.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(windows)]
mod system {
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use windows::core::{Result, HSTRING};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ};
    use windows::UI::Notifications::{NotificationSetting, ToastNotification, ToastNotificationManager};

    const ICON: &[u8] = include_bytes!("../icons/128x128.png");
    /// Whether this very program registered itself. The app id alone proves nothing: a renamed
    /// copy has the same one, and would post as the real Iris and clear its alerts.
    static REGISTERED: AtomicBool = AtomicBool::new(false);

    /// Make Iris known to Windows. The icon is a file because Windows reads it from disk.
    pub fn register(app_id: &str, name: &str, folder: &Path) -> std::result::Result<(), String> {
        let icon = folder.join("notification-icon.png");
        std::fs::create_dir_all(folder)
            .and_then(|()| std::fs::write(&icon, ICON))
            .map_err(|e| format!("Iris could not write {}: {e}", icon.display()))?;
        let key = HSTRING::from(format!(r"Software\Classes\AppUserModelId\{app_id}"));
        for (value, data) in [("DisplayName", HSTRING::from(name)), ("IconUri", HSTRING::from(icon.as_path()))] {
            // The size counts the closing zero, which every HSTRING has.
            let size = (data.len() as u32 + 1) * 2;
            unsafe {
                RegSetKeyValueW(
                    HKEY_CURRENT_USER,
                    &key,
                    &HSTRING::from(value),
                    REG_SZ.0,
                    Some(data.as_ptr().cast()),
                    size,
                )
            }
            .ok()
            .map_err(|e| e.to_string())?;
        }
        REGISTERED.store(true, Ordering::SeqCst);
        Ok(())
    }

    pub fn access(app_id: &str) -> &'static str {
        if !REGISTERED.load(Ordering::SeqCst) {
            return "unsupported";
        }
        let setting = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))
            .and_then(|notifier| notifier.Setting());
        match setting {
            Ok(NotificationSetting::DisabledForApplication) => "off-app",
            Ok(NotificationSetting::DisabledForUser) => "off-all",
            Ok(NotificationSetting::DisabledByGroupPolicy) => "off-policy",
            // Windows has no setting for an app before its first toast.
            _ => "ready",
        }
    }

    /// False when nothing was done because this program is not registered.
    pub fn show(app_id: &str, xml: &str, group: &str, tag: &str) -> Result<bool> {
        if !REGISTERED.load(Ordering::SeqCst) {
            return Ok(false);
        }
        let content = XmlDocument::new()?;
        content.LoadXml(&HSTRING::from(xml))?;
        let toast = ToastNotification::CreateToastNotification(&content)?;
        toast.SetGroup(&HSTRING::from(group))?;
        toast.SetTag(&HSTRING::from(tag))?;
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))?.Show(&toast)?;
        Ok(true)
    }

    /// False when nothing was done because this program is not registered.
    pub fn withdraw(app_id: &str, group: &str, tag: Option<&str>) -> Result<bool> {
        if !REGISTERED.load(Ordering::SeqCst) {
            return Ok(false);
        }
        let (app_id, group) = (HSTRING::from(app_id), HSTRING::from(group));
        let history = ToastNotificationManager::History()?;
        match tag {
            Some(tag) => history.RemoveGroupedTagWithId(&HSTRING::from(tag), &group, &app_id)?,
            None => history.RemoveGroupWithId(&group, &app_id)?,
        }
        Ok(true)
    }
}

/// Make Iris known to Windows, from the real program only.
pub fn register(app: &tauri::AppHandle) {
    #[cfg(windows)]
    {
        use tauri::Manager;
        if crate::deep_link::iris_program().is_none() {
            return;
        }
        let done = app.path().app_local_data_dir().map_err(|e| e.to_string()).and_then(|folder| {
            system::register(&app.config().identifier, &app.package_info().name, &folder)
        });
        if let Err(err) = done {
            eprintln!("Iris could not register for Windows notifications: {err}");
        }
    }
    #[cfg(not(windows))]
    let _ = app;
}

/// Whether Windows shows Iris's toasts: `ready`, `off-app` (turned off for Iris), `off-all`
/// (turned off for every app), `off-policy` (by an administrator) or `unsupported`.
#[tauri::command]
pub async fn toast_access(app: tauri::AppHandle) -> &'static str {
    #[cfg(windows)]
    return system::access(&app.config().identifier);
    #[cfg(not(windows))]
    {
        let _ = app;
        "unsupported"
    }
}

/// Show a toast. One with the same group and tag is replaced. A click opens `link`.
#[tauri::command]
pub async fn show_toast(
    app: tauri::AppHandle,
    title: String,
    body: String,
    link: String,
    group: String,
    tag: String,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let xml = toast_xml(&title, &body, &link)?;
        match system::show(&app.config().identifier, &xml, &group, &short_tag(&tag)) {
            Ok(true) => Ok(()),
            Ok(false) => Err("This copy of Iris is not registered for Windows notifications.".to_string()),
            Err(err) => Err(err.to_string()),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (app, title, body, link, group, tag);
        Err("Only Windows has these notifications.".to_string())
    }
}

/// Take a toast off the screen and out of the notification center; without a tag, its whole group.
#[tauri::command]
pub async fn withdraw_toasts(app: tauri::AppHandle, group: String, tag: Option<String>) {
    // Windows reports a toast that is already gone as a failure; that is the wanted state.
    #[cfg(windows)]
    let _ = system::withdraw(&app.config().identifier, &group, tag.as_deref().map(short_tag).as_deref());
    #[cfg(not(windows))]
    let _ = (app, group, tag);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_from_an_agent_cannot_change_the_toast() {
        let xml = toast_xml(
            "Failed · A&B",
            "</text><actions/>\u{1b}[31m \"x\"",
            "iris://session/s%22?agent=a&host=h",
        )
        .unwrap();
        assert!(xml.contains("launch=\"iris://session/s%22?agent=a&amp;host=h\""), "{xml}");
        assert!(xml.contains("<text>Failed · A&amp;B</text>"), "{xml}");
        assert!(xml.contains("<text>&lt;/text&gt;&lt;actions/&gt; [31m &quot;x&quot;</text>"), "{xml}");
    }

    #[test]
    fn a_click_opens_iris_and_nothing_else() {
        for link in ["https://example.com", "file:///C:/demo.exe", "", "IRIS-x://session/1"] {
            assert!(toast_xml("a", "b", link).is_err(), "{link}");
        }
    }

    #[test]
    fn a_tag_of_any_length_fits_and_stays_its_own() {
        let long = "r".repeat(300);
        assert_eq!(short_tag(&long).len(), 64);
        assert_ne!(short_tag(&long), short_tag(&"r".repeat(301)));
    }

    #[cfg(windows)]
    #[test]
    fn a_program_with_another_name_is_not_the_real_one() {
        // This test program is one, so running the tests never registers anything.
        assert_eq!(crate::deep_link::iris_program(), None);
    }

    #[cfg(windows)]
    #[test]
    fn a_program_that_did_not_register_itself_touches_no_notifications() {
        // An invented app id, so that nothing real is touched even if this ever fails.
        let app_id = "dev.iris.unregistered-test";
        let xml = toast_xml("Title", "Text", "iris://open").unwrap();
        assert_eq!(system::show(app_id, &xml, "waiting", "tag"), Ok(false));
        assert_eq!(system::withdraw(app_id, "waiting", Some("tag")), Ok(false));
        assert_eq!(system::withdraw(app_id, "waiting", None), Ok(false));
    }

    #[cfg(windows)]
    #[test]
    fn windows_reads_the_content() {
        let xml = toast_xml("A & B", "line\u{0}one\n<two>", "iris://open?a=1&b=2").unwrap();
        let content = windows::Data::Xml::Dom::XmlDocument::new().unwrap();
        content.LoadXml(&windows::core::HSTRING::from(xml)).unwrap();
        assert_eq!(content.InnerText().unwrap().to_string(), "A & Bline one\n<two>");
    }
}
