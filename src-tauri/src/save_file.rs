//! Save text the interface shows (a code block, an exported chat) as a file of the user's choosing.
//!
//! The system's own save dialog decides where the file goes: the interface suggests a file
//! name and hands over the text, and never names a folder. The path the user chose is not
//! returned either, only the name the file was saved under.

use std::path::Path;

use tauri::{AppHandle, Manager};

/// Most text one save takes. An exported chat holds whole tool results and pictures, so a long
/// one can be many megabytes; anything larger is refused instead of being held in memory twice.
pub const MAX_SAVED_TEXT_BYTES: usize = 128 * 1024 * 1024;

const FALLBACK_NAME: &str = "untitled.txt";

/// A suggested name as the save dialog is given it: the last path part only, without the
/// characters no platform accepts in a file name, never empty and never a bare extension.
pub fn clean_file_name(raw: &str) -> String {
    let last = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = last
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        return FALLBACK_NAME.to_string();
    }
    trimmed.chars().take(120).collect()
}

/// The extension of a cleaned name, for the dialog's file-type filter.
fn extension_of(name: &str) -> Option<&str> {
    Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .filter(|ext| !ext.is_empty())
}

async fn pick_target(app: &AppHandle, name: &str) -> Option<std::path::PathBuf> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file().set_title("Save as").set_file_name(name);
    if let Some(ext) = extension_of(name) {
        dialog = dialog.add_filter(format!("{} file", ext.to_uppercase()), &[ext]);
    }
    if let Some(window) = app.get_webview_window(crate::MAIN_LABEL) {
        dialog = dialog.set_parent(&window);
    }
    dialog.save_file(move |picked: Option<tauri_plugin_dialog::FilePath>| {
        let _ = tx.send(picked);
    });
    rx.await.ok().flatten().and_then(|picked| picked.into_path().ok())
}

/// **Save as file**: ask where with the system's save dialog, then write the text there.
/// Answers with the name the file was saved under, or `None` when the dialog was cancelled.
#[tauri::command]
pub async fn save_text_file(
    app: AppHandle,
    suggested_name: String,
    contents: String,
) -> Result<Option<String>, String> {
    if contents.len() > MAX_SAVED_TEXT_BYTES {
        return Err("This text is too large to save as one file.".to_string());
    }
    let name = clean_file_name(&suggested_name);
    let Some(target) = pick_target(&app, &name).await else {
        return Ok(None);
    };
    tokio::fs::write(&target, contents.as_bytes())
        .await
        .map_err(|e| format!("The file could not be saved: {e}"))?;
    Ok(Some(
        target
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or(name),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_an_ordinary_name() {
        assert_eq!(clean_file_name("snippet.ts"), "snippet.ts");
        assert_eq!(clean_file_name("  build notes.md "), "build notes.md");
    }

    #[test]
    fn drops_folders_and_forbidden_characters() {
        assert_eq!(clean_file_name("../../etc/passwd"), "passwd");
        assert_eq!(clean_file_name("C:\\Windows\\system.ini"), "system.ini");
        assert_eq!(clean_file_name("a<b>c:d\"e|f?g*.txt"), "abcdefg.txt");
        assert_eq!(clean_file_name("line\nbreak.txt"), "linebreak.txt");
    }

    #[test]
    fn falls_back_when_nothing_usable_is_left() {
        assert_eq!(clean_file_name(""), FALLBACK_NAME);
        assert_eq!(clean_file_name("..."), FALLBACK_NAME);
        assert_eq!(clean_file_name("folder/"), FALLBACK_NAME);
        assert_eq!(clean_file_name("???"), FALLBACK_NAME);
    }

    #[test]
    fn limits_the_length() {
        assert_eq!(clean_file_name(&"a".repeat(500)).chars().count(), 120);
    }

    #[test]
    fn reads_the_extension_for_the_filter() {
        assert_eq!(extension_of("snippet.ts"), Some("ts"));
        assert_eq!(extension_of("Makefile"), None);
    }
}
