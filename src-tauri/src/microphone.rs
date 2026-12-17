//! The microphone permission of the Iris page itself.
//!
//! On Windows, WebView2 asks once whether the page may use the microphone and keeps the answer
//! in the webview profile. After a Block every later request is refused without a prompt, so a
//! voice call can never start again. Putting the stored answer for the page's own origin back
//! to its default makes WebView2 ask again on the next request. Nothing is granted here, and no
//! other origin's answer is touched.
//!
//! macOS keeps the answer in System Settings and Linux shows no prompt (Iris answers the request
//! itself, see `lib.rs`), so there is nothing to reset on either: the next request is made anew.

#[tauri::command]
pub async fn reset_microphone_permission(webview: tauri::Webview) -> Result<(), String> {
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Profile4, ICoreWebView2_13, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
            COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
        };
        use webview2_com::SetPermissionStateCompletedHandler;
        use windows_core::{Interface, HSTRING};

        let origin = webview.url().map_err(|err| err.to_string())?.origin().ascii_serialization();
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        webview
            .with_webview(move |platform| unsafe {
                let mut tx = Some(tx);
                let started = platform
                    .controller()
                    .CoreWebView2()
                    .and_then(|core| core.cast::<ICoreWebView2_13>())
                    .and_then(|core| core.Profile())
                    .and_then(|profile| profile.cast::<ICoreWebView2Profile4>())
                    .and_then(|profile| {
                        let mut reply = tx.take();
                        profile.SetPermissionState(
                            COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
                            &HSTRING::from(origin),
                            COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
                            &SetPermissionStateCompletedHandler::create(Box::new(move |result| {
                                if let Some(reply) = reply.take() {
                                    let _ = reply.send(result.map_err(|err| err.to_string()));
                                }
                                Ok(())
                            })),
                        )
                    });
                if let (Err(err), Some(tx)) = (started, tx.take()) {
                    let _ = tx.send(Err(err.to_string()));
                }
            })
            .map_err(|err| err.to_string())?;
        rx.await.map_err(|_| "The webview did not answer.".to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = webview;
        Ok(())
    }
}
