//! Pop-out pane windows.
//!
//! The main page opens one with `window.open("about:blank")` and draws the
//! conversation into it from its own page, so identity, the relay and every
//! store stay in main. The window holds a blank document: no capability names
//! it, so it can call no command of its own.
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{
    webview::{NewWindowFeatures, NewWindowResponse},
    AppHandle, Runtime, Url, WebviewUrl, WebviewWindowBuilder,
};

static NEXT: AtomicU64 = AtomicU64::new(1);

/// Answers main's `window.open`: a blank document becomes a pop-out window
/// that shares main's webview configuration, so main can script it. Anything
/// else is refused; links open in the browser through their own path.
pub(crate) fn open<R: Runtime>(
    app: &AppHandle<R>,
    url: Url,
    features: NewWindowFeatures,
) -> NewWindowResponse<R> {
    if url.as_str() != "about:blank" {
        return NewWindowResponse::Deny;
    }
    let label = format!("pane-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let blank = WebviewUrl::External(url);
    let builder = WebviewWindowBuilder::new(app, label, blank)
        .window_features(features)
        .title("Buzz")
        .min_inner_size(360.0, 400.0);
    // See-through like main (`window_backdrop`); the mirrored root attributes
    // carry the tint.
    #[cfg(target_os = "macos")]
    let builder = builder.transparent(true);
    match builder
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&title);
        })
        .build()
    {
        Ok(window) => {
            #[cfg(target_os = "macos")]
            crate::window_backdrop::blur(&window);
            NewWindowResponse::Create { window }
        }
        Err(error) => {
            eprintln!("Could not open a conversation window: {error}");
            NewWindowResponse::Deny
        }
    }
}
