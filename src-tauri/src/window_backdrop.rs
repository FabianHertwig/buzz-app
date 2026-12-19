//! The see-through Mac window's backdrop: a plain blur of what's behind it.
//!
//! Prototype. Every public window material (`NSVisualEffectView`) adds its own
//! near-opaque wash, so the design's tints (`--material-window`) had almost
//! nothing left to tint. This asks the window server for the blur alone and
//! leaves all colour to the page. `CGSSetWindowBackgroundBlurRadius` is a
//! private call, so shipping it is still an engineering decision.
use tauri::{Runtime, WebviewWindow};

/// How far the window server blurs what's behind the window. The page's
/// tokens decide the tint.
const RADIUS: i32 = 80;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGSMainConnectionID() -> i32;
    fn CGSSetWindowBackgroundBlurRadius(connection: i32, window: i32, radius: i32) -> i32;
}

/// Blurs what's behind `window`. Call on the main thread, on a window built
/// transparent.
pub(crate) fn blur<R: Runtime>(window: &WebviewWindow<R>) {
    let Ok(ns_window) = window.ns_window() else {
        return;
    };
    let ns_window: &objc2_app_kit::NSWindow = unsafe { &*ns_window.cast() };
    let Ok(number) = i32::try_from(ns_window.windowNumber()) else {
        return;
    };
    unsafe {
        CGSSetWindowBackgroundBlurRadius(CGSMainConnectionID(), number, RADIUS);
    }
}
