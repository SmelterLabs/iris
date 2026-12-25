//! The microphone and notification permissions of the Iris page itself.
//!
//! On Windows, WebView2 asks once whether the page may use the microphone and keeps the answer
//! in the webview profile. After a Block every later request is refused without a prompt, so a
//! voice call can never start again. Putting the stored answer for the page's own origin back
//! to its default makes WebView2 ask again on the next request. Nothing is granted here, and no
//! other origin's answer is touched.
//!
//! macOS keeps the answer in System Settings and Linux shows no prompt (Iris answers the request
//! itself, see `lib.rs`), so there is nothing to reset on either: the next request is made anew.
//!
//! Alerts need the opposite: WebView2 refuses the page's request for them without asking anyone,
//! and keeps that as a Block. The app allows them for its own page instead; whether they appear
//! is then up to the person, in Settings.

#[tauri::command]
pub async fn reset_microphone_permission(webview: tauri::Webview) -> Result<(), String> {
    set_permission(webview, false).await
}

#[tauri::command]
pub async fn allow_notifications(webview: tauri::Webview) -> Result<(), String> {
    set_permission(webview, true).await
}

/// Allow notifications, or put the microphone back to being asked for.
async fn set_permission(webview: tauri::Webview, notifications: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Profile4, ICoreWebView2_13, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
            COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
            COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
        };
        use std::cell::RefCell;
        use std::rc::Rc;
        use webview2_com::SetPermissionStateCompletedHandler;
        use windows_core::{Interface, HSTRING};

        let (kind, answer) = if notifications {
            (COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS, COREWEBVIEW2_PERMISSION_STATE_ALLOW)
        } else {
            (COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_DEFAULT)
        };
        let origin = webview.url().map_err(|err| err.to_string())?.origin().ascii_serialization();
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        webview
            .with_webview(move |platform| unsafe {
                // Shared with the completion handler: a call that fails at once never runs it,
                // and its own error is then what is reported.
                let reply = Rc::new(RefCell::new(Some(tx)));
                let completed = Rc::clone(&reply);
                let started = platform
                    .controller()
                    .CoreWebView2()
                    .and_then(|core| core.cast::<ICoreWebView2_13>())
                    .and_then(|core| core.Profile())
                    .and_then(|profile| profile.cast::<ICoreWebView2Profile4>())
                    .and_then(|profile| {
                        profile.SetPermissionState(
                            kind,
                            &HSTRING::from(origin),
                            answer,
                            &SetPermissionStateCompletedHandler::create(Box::new(move |result| {
                                if let Some(tx) = completed.borrow_mut().take() {
                                    let _ = tx.send(result.map_err(|err| err.to_string()));
                                }
                                Ok(())
                            })),
                        )
                    });
                // Taken only when the call failed: on success the handler above answers later.
                if let Err(err) = started {
                    if let Some(tx) = reply.borrow_mut().take() {
                        let _ = tx.send(Err(err.to_string()));
                    }
                }
            })
            .map_err(|err| err.to_string())?;
        rx.await.map_err(|_| "The webview did not answer.".to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = (webview, notifications);
        Ok(())
    }
}
