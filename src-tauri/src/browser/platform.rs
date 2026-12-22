use tauri::Window;
use wry::{WebView, WebViewBuilder};

#[cfg(target_os = "macos")]
mod macos {
    use std::{cell::RefCell, ffi::c_void, sync::OnceLock};

    use block2::Block;
    use objc2::{
        define_class, msg_send,
        rc::Retained,
        runtime::{AnyObject, ProtocolObject, Sel},
        sel, DefinedClass, MainThreadOnly,
    };
    use objc2_foundation::{
        ns_string, MainThreadMarker, NSBundle, NSError, NSObject, NSObjectProtocol, NSProcessInfo,
        NSString, NSURLErrorCancelled, NSURLErrorDomain, NSURLRequest, NSURL, NSUUID,
    };
    use objc2_web_kit::{
        WKFrameInfo, WKMediaCaptureType, WKNavigation, WKNavigationAction, WKNavigationDelegate,
        WKPermissionDecision, WKSecurityOrigin, WKUIDelegate, WKWebView, WKWebViewConfiguration,
        WKWebsiteDataStore, WKWindowFeatures,
    };
    use wry::{WebView, WebViewExtMacOS};

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "BuzzBrowserPermissionDelegate"]
        #[thread_kind = MainThreadOnly]
        #[ivars = Box<dyn Fn(&str)>]
        pub struct PermissionDelegate;

        unsafe impl NSObjectProtocol for PermissionDelegate {}

        unsafe impl WKUIDelegate for PermissionDelegate {
            // The guest never opens a window of its own: a page it asks to show
            // in one goes to `open_window`, and returning nil cancels the window.
            // A form post is only cancelled, since a plain address loses its data.
            #[unsafe(method_id(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
            fn create_webview(
                &self,
                _webview: &WKWebView,
                _configuration: &WKWebViewConfiguration,
                action: &WKNavigationAction,
                _features: &WKWindowFeatures,
            ) -> Option<Retained<WKWebView>> {
                let request = unsafe { action.request() };
                let get = request
                    .HTTPMethod()
                    .is_none_or(|method| method.to_string() == "GET");
                if let Some(url) = request
                    .URL()
                    .and_then(|url| url.absoluteString())
                    .filter(|_| get)
                {
                    (self.ivars())(&url.to_string());
                }
                None
            }

            #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
            fn media_permission(
                &self,
                _webview: &WKWebView,
                _origin: &WKSecurityOrigin,
                _frame: &WKFrameInfo,
                _capture_type: WKMediaCaptureType,
                decision_handler: &Block<dyn Fn(WKPermissionDecision)>,
            ) {
                decision_handler.call((WKPermissionDecision::Deny,));
            }

            #[unsafe(method(webView:requestDeviceOrientationAndMotionPermissionForOrigin:initiatedByFrame:decisionHandler:))]
            fn motion_permission(
                &self,
                _webview: &WKWebView,
                _origin: &WKSecurityOrigin,
                _frame: &WKFrameInfo,
                decision_handler: &Block<dyn Fn(WKPermissionDecision)>,
            ) {
                decision_handler.call((WKPermissionDecision::Deny,));
            }
        }
    );

    pub fn deny_permissions(
        guest: &WebView,
        open_window: impl Fn(&str) + 'static,
    ) -> Result<Retained<PermissionDelegate>, String> {
        let marker = MainThreadMarker::new()
            .ok_or("Browser permissions must be installed on the UI thread")?;
        let allocated = PermissionDelegate::alloc(marker).set_ivars(Box::new(open_window));
        let delegate: Retained<PermissionDelegate> = unsafe { msg_send![super(allocated), init] };
        // An absent runOpenPanel implementation cancels uploads. Replacing
        // Wry's delegate also removes its unconditional media grant.
        unsafe {
            let view = guest.webview();
            // Only a user's click, not a page on its own, may open a window.
            view.configuration()
                .preferences()
                .setJavaScriptCanOpenWindowsAutomatically(false);
            view.setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        }
        Ok(delegate)
    }

    pub struct NavigationIvars {
        wry: Retained<ProtocolObject<dyn WKNavigationDelegate>>,
        // The load that retries over http if it fails, and the http URL.
        fallback: RefCell<Option<(Retained<WKNavigation>, String)>>,
    }

    define_class!(
        // Wry's navigation delegate reports no failed loads. This one adds
        // that and forwards every message Wry's delegate handles to it.
        #[unsafe(super(NSObject))]
        #[name = "BuzzBrowserNavigationDelegate"]
        #[thread_kind = MainThreadOnly]
        #[ivars = NavigationIvars]
        pub struct NavigationDelegate;

        impl NavigationDelegate {
            #[unsafe(method(respondsToSelector:))]
            fn responds_to_selector(&self, selector: Sel) -> bool {
                let own: bool = unsafe { msg_send![super(self), respondsToSelector: selector] };
                own || self.ivars().wry.respondsToSelector(selector)
            }

            #[unsafe(method(forwardingTargetForSelector:))]
            fn forwarding_target(&self, _selector: Sel) -> *mut AnyObject {
                Retained::as_ptr(&self.ivars().wry) as *mut AnyObject
            }
        }

        unsafe impl NSObjectProtocol for NavigationDelegate {}

        unsafe impl WKNavigationDelegate for NavigationDelegate {
            #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
            fn did_fail_provisional_navigation(
                &self,
                webview: &WKWebView,
                navigation: Option<&WKNavigation>,
                error: &NSError,
            ) {
                let fallback = fallback_after(
                    &mut self.ivars().fallback.borrow_mut(),
                    |load| navigation.is_some_and(|navigation| std::ptr::eq(&**load, navigation)),
                    retries_over_http(error),
                );
                if let Some(url) =
                    fallback.and_then(|url| NSURL::URLWithString(&NSString::from_str(&url)))
                {
                    unsafe {
                        webview.loadRequest(&NSURLRequest::requestWithURL(&url));
                    }
                }
            }
        }
    );

    /// Uses up `pending`'s http URL when its own load fails with `retryable`.
    fn fallback_after<Load>(
        pending: &mut Option<(Load, String)>,
        is_failed_load: impl Fn(&Load) -> bool,
        retryable: bool,
    ) -> Option<String> {
        if !retryable
            || !pending
                .as_ref()
                .is_some_and(|(load, _)| is_failed_load(load))
        {
            return None;
        }
        pending.take().map(|(_, url)| url)
    }

    /// A cancelled load was replaced by another, which owns what loads next.
    fn retries_over_http(error: &NSError) -> bool {
        error.domain().isEqualToString(unsafe { NSURLErrorDomain })
            && error.code() != NSURLErrorCancelled
    }

    pub fn observe_navigation(guest: &WebView) -> Result<Retained<NavigationDelegate>, String> {
        let marker = MainThreadMarker::new()
            .ok_or("Browser navigation must be observed on the UI thread")?;
        let view = guest.webview();
        let wry = unsafe { view.navigationDelegate() }
            .ok_or("Browser navigation delegate is unavailable")?;
        let allocated = NavigationDelegate::alloc(marker).set_ivars(NavigationIvars {
            wry,
            fallback: RefCell::new(None),
        });
        let delegate: Retained<NavigationDelegate> = unsafe { msg_send![super(allocated), init] };
        // WebKit asks which messages a delegate handles only when it is set and
        // allows every navigation whose policy message goes unanswered.
        for selector in [
            sel!(webView:decidePolicyForNavigationAction:decisionHandler:),
            sel!(webView:decidePolicyForNavigationResponse:decisionHandler:),
            sel!(webView:didCommitNavigation:),
            sel!(webView:didFinishNavigation:),
        ] {
            if !delegate.respondsToSelector(selector) {
                return Err(format!(
                    "Browser navigation delegate does not forward {}",
                    selector.name().to_string_lossy()
                ));
            }
        }
        unsafe {
            view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        }
        Ok(delegate)
    }

    /// Loads `url` as Wry's `load_url` does, keeping the load to recognize its failure.
    pub fn load(
        guest: &WebView,
        navigation: &NavigationDelegate,
        url: &url::Url,
        http_fallback: Option<url::Url>,
    ) -> Result<(), String> {
        let target =
            NSURL::URLWithString(&NSString::from_str(url.as_str())).ok_or("Malformed URL")?;
        let load = unsafe {
            guest
                .webview()
                .loadRequest(&NSURLRequest::requestWithURL(&target))
        };
        *navigation.ivars().fallback.borrow_mut() = load
            .zip(http_fallback)
            .map(|(load, url)| (load, url.to_string()));
        Ok(())
    }

    /// Named website data stores exist from macOS 14. Earlier, Wry falls
    /// back to the default store, which the app's own webview also uses.
    fn named_stores() -> bool {
        NSProcessInfo::processInfo()
            .operatingSystemVersion()
            .majorVersion
            >= 14
    }

    /// Safari's desktop user-agent application name (`Version/<ver> Safari/605.1.15`)
    /// for the host macOS, so websites recognize the guest's WebKit engine as Safari.
    fn safari_user_agent() -> &'static str {
        static APPLICATION_NAME: OnceLock<String> = OnceLock::new();
        APPLICATION_NAME.get_or_init(|| {
            let installed = NSBundle::bundleWithPath(ns_string!("/Applications/Safari.app"))
                .and_then(|bundle| {
                    bundle.objectForInfoDictionaryKey(ns_string!("CFBundleShortVersionString"))
                })
                .and_then(|value| value.downcast::<NSString>().ok())
                .map(|value| value.to_string());
            let os = NSProcessInfo::processInfo().operatingSystemVersion();
            super::safari_application_name(installed.as_deref(), (os.majorVersion, os.minorVersion))
        })
    }

    /// Builds the guest's `WKWebViewConfiguration` with an isolated website
    /// data store and Safari's user-agent application name.
    pub fn guest_configuration(
        storage: Option<[u8; 16]>,
    ) -> Result<Retained<WKWebViewConfiguration>, String> {
        let marker = MainThreadMarker::new()
            .ok_or("Browser configuration must be created on the UI thread")?;
        let configuration = unsafe { WKWebViewConfiguration::new(marker) };
        let store = match storage {
            Some(identifier) if named_stores() => {
                let identifier = NSUUID::from_bytes(identifier);
                unsafe { WKWebsiteDataStore::dataStoreForIdentifier(&identifier, marker) }
            }
            _ => unsafe { WKWebsiteDataStore::nonPersistentDataStore(marker) },
        };
        unsafe {
            configuration.setWebsiteDataStore(&store);
            configuration
                .setApplicationNameForUserAgent(Some(&NSString::from_str(safari_user_agent())));
        }
        Ok(configuration)
    }

    fn builderlab_viewer_cookie(
        bootstrap: &super::super::builderlab::Bootstrap,
    ) -> Result<Retained<objc2_foundation::NSHTTPCookie>, String> {
        use objc2_foundation::{ns_string, NSDictionary, NSHTTPCookie, NSString, NSURL};
        let origin = NSURL::URLWithString(&NSString::from_str(&bootstrap.app_origin))
            .ok_or("Invalid Builderlab app origin")?;
        let headers = NSDictionary::from_slices(
            &[ns_string!("Set-Cookie")],
            &[&*NSString::from_str(&bootstrap.cookie)],
        );
        let cookies = NSHTTPCookie::cookiesWithResponseHeaderFields_forURL(&headers, &origin);
        let cookie = cookies
            .firstObject()
            .ok_or("Builderlab viewer cookie is unavailable")?;
        let host =
            url::Url::parse(&bootstrap.app_origin).map_err(|_| "Invalid Builderlab app origin")?;
        if cookies.count() != 1
            || cookie.name().to_string() != "__Secure-bbidentity_hosted_site_session"
            || !cookie.isHTTPOnly()
            || !cookie.isSecure()
            || cookie.expiresDate().is_none()
            || cookie.domain().to_string().trim_start_matches('.') != bootstrap.cookie_domain
            || !host
                .host_str()
                .is_some_and(|value| value.ends_with(&format!(".{}", bootstrap.cookie_domain)))
            || cookie.path().to_string() != "/"
        {
            return Err("Builderlab viewer cookie is unavailable".into());
        }
        Ok(cookie)
    }

    /// Installs only the restricted native viewer cookie; never reads cookies or accepts caller cookie fields.
    pub fn install_builderlab_cookie(
        guest: &WebView,
        bootstrap: &super::super::builderlab::Bootstrap,
    ) -> Result<tokio::sync::mpsc::Receiver<()>, String> {
        let cookie = builderlab_viewer_cookie(bootstrap)?;
        let (sender, receiver) = tokio::sync::mpsc::channel(1);
        let complete = block2::RcBlock::new(move || {
            let _ = sender.try_send(());
        });
        unsafe {
            guest
                .webview()
                .configuration()
                .websiteDataStore()
                .httpCookieStore()
                .setCookie_completionHandler(&cookie, Some(&complete));
        }
        Ok(receiver)
    }

    pub fn loading(guest: &WebView) -> bool {
        unsafe { guest.webview().isLoading() }
    }

    /// Whether WebKit has moved the guest into its own fullscreen window (or is
    /// moving it in or out). WebKit owns its frame and visibility then.
    pub fn fullscreen(guest: &WebView) -> bool {
        in_fullscreen(&guest.webview())
    }

    fn in_fullscreen(view: &WKWebView) -> bool {
        // `fullscreenState` is macOS 13.0+; older WebKit reports no state.
        view.respondsToSelector(sel!(fullscreenState))
            && unsafe { view.fullscreenState() }
                != objc2_web_kit::WKFullscreenState::NotInFullscreen
    }

    /// Asks WebKit to return a fullscreen guest to its window. The exit finishes
    /// later and is reported to the fullscreen observer.
    pub fn leave_fullscreen(guest: &WebView) {
        exit_fullscreen(&guest.webview());
    }

    fn exit_fullscreen(view: &WKWebView) {
        // Every macOS with `fullscreenState` has this (12.0+).
        if in_fullscreen(view) {
            unsafe { view.closeAllMediaPresentationsWithCompletionHandler(None) };
        }
    }

    pub struct FullscreenIvars {
        view: Retained<WKWebView>,
        // Returns false while the guest is not yet back where it can be placed.
        exited: Box<dyn Fn() -> bool>,
        retries: std::cell::Cell<u8>,
        // From a fullscreen change until the guest is back in its window.
        returning: std::cell::Cell<bool>,
    }

    // About two seconds for WebKit to put the guest back after its exit.
    const FULLSCREEN_RETRIES: u8 = 40;

    define_class!(
        // WebKit reports fullscreen changes only through key-value observing.
        #[unsafe(super(NSObject))]
        #[name = "BuzzBrowserFullscreenObserver"]
        #[thread_kind = MainThreadOnly]
        #[ivars = FullscreenIvars]
        pub struct FullscreenObserver;

        impl FullscreenObserver {
            #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
            fn observe_value(
                &self,
                _key_path: Option<&NSString>,
                _object: Option<&AnyObject>,
                _change: Option<&AnyObject>,
                _context: *mut c_void,
            ) {
                self.ivars().returning.set(true);
                // WebKit can report a change from inside a call that holds the
                // session list, such as dropping the guest; answer from the run loop.
                let _: () = unsafe {
                    msg_send![
                        self,
                        performSelectorOnMainThread: sel!(reconcileFullscreen:),
                        withObject: Option::<&AnyObject>::None,
                        waitUntilDone: false
                    ]
                };
            }

            #[unsafe(method(reconcileFullscreen:))]
            fn reconcile(&self, _sender: Option<&AnyObject>) {
                let ivars = self.ivars();
                if in_fullscreen(&ivars.view) {
                    ivars.retries.set(0);
                    return;
                }
                if (ivars.exited)() {
                    ivars.retries.set(0);
                    ivars.returning.set(false);
                    return;
                }
                let retries = ivars.retries.get();
                if retries >= FULLSCREEN_RETRIES {
                    ivars.retries.set(0);
                    ivars.returning.set(false);
                    eprintln!(
                        "Buzz Browser: a page left fullscreen but did not return to the window; \
                         Buzz places it as usual from the next panel update"
                    );
                    return;
                }
                ivars.retries.set(retries + 1);
                self.reconcile_soon();
            }
        }

        unsafe impl NSObjectProtocol for FullscreenObserver {}
    );

    impl FullscreenObserver {
        fn reconcile_soon(&self) {
            let _: () = unsafe {
                msg_send![
                    self,
                    performSelector: sel!(reconcileFullscreen:),
                    withObject: Option::<&AnyObject>::None,
                    afterDelay: 0.05f64
                ]
            };
        }
    }

    const FULLSCREEN_STATE: &str = "fullscreenState";

    /// Observes the guest until dropped. WebKit does not retain its observers.
    pub struct Fullscreen(Option<Retained<FullscreenObserver>>);

    impl Fullscreen {
        /// Whether the guest has changed fullscreen and may not be back in its
        /// window yet.
        pub fn returning(&self) -> bool {
            self.0
                .as_ref()
                .is_some_and(|observer| observer.ivars().returning.get())
        }

        /// Applies held requests once the guest is back in its window.
        pub fn reconcile_soon(&self) {
            if let Some(observer) = &self.0 {
                observer.reconcile_soon();
            }
        }
    }

    impl Drop for Fullscreen {
        fn drop(&mut self) {
            if let Some(observer) = self.0.take() {
                // A closed guest must not leave WebKit's fullscreen window behind.
                // The exit finishes after the guest is gone and may put the view
                // back into the main window, so hide it first.
                let view = &observer.ivars().view;
                if in_fullscreen(view) {
                    view.setHidden(true);
                    exit_fullscreen(view);
                }
                let key = NSString::from_str(FULLSCREEN_STATE);
                let _: () = unsafe {
                    msg_send![&*observer.ivars().view, removeObserver: &*observer, forKeyPath: &*key]
                };
            }
        }
    }

    /// Calls `exited` each time WebKit gives a fullscreen guest back to its
    /// window, and again shortly while it returns false.
    pub fn observe_fullscreen(
        guest: &WebView,
        exited: impl Fn() -> bool + 'static,
    ) -> Result<Fullscreen, String> {
        let marker = MainThreadMarker::new()
            .ok_or("Browser fullscreen must be observed on the UI thread")?;
        let view = guest.webview();
        if !view.respondsToSelector(sel!(fullscreenState)) {
            return Ok(Fullscreen(None));
        }
        let allocated = FullscreenObserver::alloc(marker).set_ivars(FullscreenIvars {
            view: Retained::into_super(view),
            exited: Box::new(exited),
            retries: std::cell::Cell::new(0),
            returning: std::cell::Cell::new(false),
        });
        let observer: Retained<FullscreenObserver> = unsafe { msg_send![super(allocated), init] };
        let key = NSString::from_str(FULLSCREEN_STATE);
        let _: () = unsafe {
            msg_send![
                &*observer.ivars().view,
                addObserver: &*observer,
                forKeyPath: &*key,
                options: 0usize,
                context: std::ptr::null_mut::<c_void>()
            ]
        };
        Ok(Fullscreen(Some(observer)))
    }

    /// Whether the guest is in the host's window, rather than WebKit's
    /// fullscreen window or none.
    pub fn in_host_window(guest: &WebView, host: &tauri::Webview) -> bool {
        // Without a host window to compare, place the guest as before.
        let Ok(host) = host.window().ns_window() else {
            return true;
        };
        guest
            .webview()
            .window()
            .is_some_and(|window| Retained::as_ptr(&window).cast::<c_void>() == host.cast_const())
    }

    pub fn focused(guest: &WebView) -> bool {
        let view = guest.webview();
        let Some(responder) = view.window().and_then(|window| window.firstResponder()) else {
            return false;
        };
        responder
            .downcast_ref::<objc2_app_kit::NSView>()
            .is_some_and(|focused| focused.isDescendantOf(&view))
    }

    pub fn current_url(guest: &WebView) -> Result<Option<String>, String> {
        // WKWebView has no URL before its first navigation; Wry 0.55.1 unwraps it.
        Ok(unsafe {
            guest
                .webview()
                .URL()
                .and_then(|url| url.absoluteString())
                .map(|url| url.to_string())
        })
    }

    pub fn back(guest: &WebView) -> Result<(), String> {
        unsafe {
            guest.webview().goBack();
        }
        Ok(())
    }

    /// Also holds Web Audio, and blocks the page from playing again until resumed.
    pub fn set_media_suspended(guest: &WebView, suspended: bool) -> Result<(), String> {
        unsafe {
            guest
                .webview()
                .setAllMediaPlaybackSuspended_completionHandler(suspended, None);
        }
        Ok(())
    }

    pub fn forward(guest: &WebView) -> Result<(), String> {
        unsafe {
            guest.webview().goForward();
        }
        Ok(())
    }
    #[cfg(test)]
    mod binding_tests {
        use super::*;

        fn error(domain: &NSString, code: isize) -> Retained<NSError> {
            unsafe { NSError::errorWithDomain_code_userInfo(domain, code, None) }
        }

        #[test]
        fn only_the_failed_address_load_falls_back_once() {
            let is_load = |id: u32| move |load: &u32| *load == id;
            let mut pending = Some((1, "http://grugbrain.dev/".to_string()));
            assert_eq!(fallback_after(&mut pending, is_load(2), true), None);
            assert_eq!(fallback_after(&mut pending, is_load(1), false), None);
            assert_eq!(
                fallback_after(&mut pending, is_load(1), true).as_deref(),
                Some("http://grugbrain.dev/")
            );
            assert_eq!(pending, None);
            assert_eq!(fallback_after(&mut pending, is_load(1), true), None);
        }

        #[test]
        fn new_window_requests_reach_buzz() {
            use objc2::ClassType;
            // WebKit cancels a new tab or window silently when its UI delegate
            // does not answer this.
            assert!(PermissionDelegate::class().responds_to(sel!(
                webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:
            )));
        }

        #[test]
        fn only_failed_connections_retry_over_http() {
            let url_errors = unsafe { NSURLErrorDomain };
            // Connection refused, TLS handshake failure and an untrusted certificate.
            for code in [-1004, -1200, -1202] {
                assert!(retries_over_http(&error(url_errors, code)));
            }
            assert!(!retries_over_http(&error(url_errors, NSURLErrorCancelled)));
            // WebKit's "frame load interrupted", as when the navigation policy refuses a URL.
            assert!(!retries_over_http(&error(
                &NSString::from_str("WebKitErrorDomain"),
                102
            )));
        }
        #[test]
        fn viewer_cookie_matches_existing_domain_http_only_secure_and_expiry() {
            // Foundation caps far-future cookies. Use a short future date while asserting exact parsing,
            // rather than testing the engine's unrelated long-term cookie retention policy.
            let expiry = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64
                + 60;
            let date = chrono::DateTime::<chrono::Utc>::from_timestamp(expiry, 0).unwrap();
            let date = date.format("%a, %d %b %Y %H:%M:%S GMT");
            let value = super::super::super::builderlab::Bootstrap {
                app_origin: "https://counter--bpsites.apps.example".into(),
                cookie_domain: "apps.example".into(),
                cookie: zeroize::Zeroizing::new(format!("__Secure-bbidentity_hosted_site_session=viewer; Domain=apps.example; Path=/; Expires={date}; Secure; HttpOnly; SameSite=Lax")),
            };
            let cookie = builderlab_viewer_cookie(&value).unwrap();
            assert_eq!(
                cookie.domain().to_string().trim_start_matches('.'),
                "apps.example"
            );
            assert_eq!(cookie.path().to_string(), "/");
            assert!(cookie.isHTTPOnly());
            assert!(cookie.isSecure());
            assert!(!cookie.isSessionOnly());
            assert_eq!(
                cookie.expiresDate().unwrap().timeIntervalSince1970(),
                expiry as f64
            );
        }

        #[test]
        fn host_safari_user_agent_matches_desktop_safari_token() {
            let token = safari_user_agent();
            let version = token
                .strip_prefix("Version/")
                .and_then(|rest| rest.strip_suffix(" Safari/605.1.15"))
                .expect("expected Version/<version> Safari/605.1.15");
            let mut parts = version.split('.');
            let major: u32 = parts
                .next()
                .and_then(|part| part.parse().ok())
                .expect("expected numeric Safari major version");
            assert!(major >= 14, "unexpected Safari major version: {token}");
            assert!(
                parts.next().is_some_and(
                    |part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())
                ),
                "expected numeric Safari minor version: {token}"
            );
        }
    }
}

/// Formats `WKWebViewConfiguration.applicationNameForUserAgent` (`Version/<ver> Safari/605.1.15`)
/// from the installed Safari marketing version, falling back to the Safari release bundled
/// with the host macOS version.
#[cfg(any(target_os = "macos", test))]
fn safari_application_name(installed: Option<&str>, os_version: (isize, isize)) -> String {
    let version = installed
        .and_then(normalize_safari_version)
        .unwrap_or_else(|| fallback_safari_version(os_version));
    format!("Version/{version} Safari/605.1.15")
}

#[cfg(any(target_os = "macos", test))]
fn normalize_safari_version(raw: &str) -> Option<String> {
    fn is_digits(part: &str) -> bool {
        !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())
    }

    let trimmed = raw.trim();
    let mut parts = trimmed.split('.');
    let major = parts
        .next()
        .filter(|&part| is_digits(part) && part.parse::<u32>().is_ok_and(|value| value > 0))?;
    match (parts.next(), parts.next(), parts.next()) {
        (None, None, None) => Some(format!("{major}.0")),
        (Some(minor), None, None) if is_digits(minor) => Some(trimmed.to_owned()),
        (Some(minor), Some(patch), None) if is_digits(minor) && is_digits(patch) => {
            Some(trimmed.to_owned())
        }
        _ => None,
    }
}

#[cfg(any(target_os = "macos", test))]
fn fallback_safari_version((major, minor): (isize, isize)) -> String {
    let minor = minor.max(0);
    match major {
        26.. => format!("{major}.{minor}"),
        11..=15 => format!("{}.{minor}", major + 3),
        _ => "18.0".to_owned(),
    }
}

#[cfg(target_os = "macos")]
pub(super) fn resize_guest(
    guest: &WebView,
    host: &tauri::Webview,
    bounds: super::BrowserBounds,
) -> Result<(), String> {
    use objc2_web_kit::WKWebView;
    use wry::WebViewExtMacOS;
    let (sender, receiver) = std::sync::mpsc::channel();
    host.with_webview(move |webview| {
        // CSS coordinates start at the top left; AppKit views may be unflipped.
        let host = unsafe { &*webview.inner().cast::<WKWebView>() };
        let viewport = host.bounds();
        let result = bounds
            .clip(viewport.size.width, viewport.size.height)
            .map(|bounds| {
                let mut rectangle = viewport;
                rectangle.origin.x += bounds.x;
                rectangle.origin.y += if host.isFlipped() {
                    bounds.y
                } else {
                    viewport.size.height - bounds.y - bounds.height
                };
                rectangle.size.width = bounds.width;
                rectangle.size.height = bounds.height;
                host.convertRect_toView(rectangle, None)
            });
        let _ = sender.send(result);
    })
    .map_err(|error| error.to_string())?;
    let rectangle = receiver
        .try_recv()
        .map_err(|_| "Browser layout must run on the UI thread")??;
    unsafe {
        let native_guest = guest.webview();
        let parent = native_guest
            .superview()
            .ok_or("Browser content has no parent view")?;
        native_guest.setFrame(parent.convertRect_fromView(rectangle, None));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
pub(super) fn resize_guest(
    guest: &WebView,
    host: &tauri::Webview,
    bounds: super::BrowserBounds,
) -> Result<(), String> {
    let scale = host
        .window()
        .scale_factor()
        .map_err(|error| error.to_string())?;
    let size = host
        .size()
        .map_err(|error| error.to_string())?
        .to_logical::<f64>(scale);
    let position = host
        .position()
        .map_err(|error| error.to_string())?
        .to_logical::<f64>(scale);
    let bounds = bounds.clip(size.width, size.height)?;
    guest
        .set_bounds(wry::Rect {
            position: tauri::LogicalPosition::new(position.x + bounds.x, position.y + bounds.y)
                .into(),
            size: tauri::LogicalSize::new(bounds.width, bounds.height).into(),
        })
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "linux")]
pub(super) fn resize_guest(
    _guest: &WebView,
    _host: &tauri::Webview,
    _bounds: super::BrowserBounds,
) -> Result<(), String> {
    Err("Embedded Buzz Browser is not supported on Linux".into())
}

#[cfg(target_os = "macos")]
pub(super) use macos::{
    back, current_url, deny_permissions, focused, forward, fullscreen, in_host_window,
    install_builderlab_cookie, leave_fullscreen, load, loading, observe_fullscreen,
    observe_navigation, set_media_suspended, Fullscreen,
};
#[cfg(target_os = "macos")]
pub(super) type Permissions = objc2::rc::Retained<macos::PermissionDelegate>;
#[cfg(target_os = "macos")]
pub(super) type Navigation = objc2::rc::Retained<macos::NavigationDelegate>;

#[cfg(not(target_os = "macos"))]
pub(super) struct Permissions;

/// Elsewhere a failed load does not retry over http.
#[cfg(not(target_os = "macos"))]
pub(super) struct Navigation;

#[cfg(not(target_os = "macos"))]
pub(super) fn observe_navigation(_guest: &WebView) -> Result<Navigation, String> {
    Ok(Navigation)
}

#[cfg(not(target_os = "macos"))]
pub(super) fn load(
    guest: &WebView,
    _navigation: &Navigation,
    url: &url::Url,
    _http_fallback: Option<url::Url>,
) -> Result<(), String> {
    guest
        .load_url(url.as_str())
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "macos"))]
pub(super) fn fullscreen(_guest: &WebView) -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
pub(super) fn leave_fullscreen(_guest: &WebView) {}

#[cfg(not(target_os = "macos"))]
pub(super) struct Fullscreen;

#[cfg(not(target_os = "macos"))]
impl Fullscreen {
    pub(super) fn returning(&self) -> bool {
        false
    }

    pub(super) fn reconcile_soon(&self) {}
}

#[cfg(not(target_os = "macos"))]
pub(super) fn observe_fullscreen(
    _guest: &WebView,
    _exited: impl Fn() -> bool + 'static,
) -> Result<Fullscreen, String> {
    Ok(Fullscreen)
}

#[cfg(not(target_os = "macos"))]
pub(super) fn in_host_window(_guest: &WebView, _host: &tauri::Webview) -> bool {
    true
}

#[cfg(not(target_os = "macos"))]
pub(super) fn set_media_suspended(_guest: &WebView, _suspended: bool) -> Result<(), String> {
    Err("Suspending a page's media is supported only on macOS".into())
}

/// Reads the guest's URL from its own handlers, which the guest owns, so
/// this holds it weakly.
#[cfg(target_os = "macos")]
pub(super) fn location(guest: &WebView) -> Box<dyn Fn() -> Option<String>> {
    use wry::WebViewExtMacOS;
    let guest = objc2::rc::Weak::from_retained(&guest.webview());
    Box::new(move || {
        let guest = guest.load()?;
        unsafe { guest.URL() }
            .and_then(|url| url.absoluteString())
            .map(|url| url.to_string())
    })
}

/// Elsewhere the page-load URL stands in.
#[cfg(not(target_os = "macos"))]
pub(super) fn location(_guest: &WebView) -> Box<dyn Fn() -> Option<String>> {
    Box::new(|| None)
}

#[cfg(not(target_os = "macos"))]
pub(super) fn current_url(guest: &WebView) -> Result<Option<String>, String> {
    guest.url().map(Some).map_err(|error| error.to_string())
}

/// Keeps the guest's website storage under `storage` between sessions where
/// the platform can hold it apart from the app's; otherwise it stays private.
/// On macOS this also sets Safari's user-agent application name on the
/// `WKWebViewConfiguration` before the webview is initialized.
#[cfg(target_os = "macos")]
pub(super) fn configure_guest(
    builder: WebViewBuilder<'_>,
    storage: Option<[u8; 16]>,
) -> Result<WebViewBuilder<'_>, String> {
    use wry::WebViewBuilderExtMacos;
    Ok(builder.with_webview_configuration(macos::guest_configuration(storage)?))
}

#[cfg(not(target_os = "macos"))]
pub(super) fn configure_guest(
    builder: WebViewBuilder<'_>,
    _storage: Option<[u8; 16]>,
) -> Result<WebViewBuilder<'_>, String> {
    Ok(builder.with_incognito(true))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(super) fn build_guest(builder: WebViewBuilder<'_>, window: &Window) -> Result<WebView, String> {
    builder
        .build_as_child(window)
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "linux")]
pub(super) fn build_guest(
    _builder: WebViewBuilder<'_>,
    _window: &Window,
) -> Result<WebView, String> {
    Err("Embedded Buzz Browser is not supported on Linux".into())
}

#[cfg(target_os = "linux")]
pub(super) fn deny_permissions(
    guest: &WebView,
    _open_window: impl Fn(&str) + 'static,
) -> Result<Permissions, String> {
    use webkit2gtk::{FileChooserRequestExt, PermissionRequestExt, WebViewExt};
    use wry::WebViewExtUnix;
    let webview = guest.webview();
    webview.connect_enter_fullscreen(|_| true);
    webview.connect_permission_request(|_, request| {
        request.deny();
        true
    });
    webview.connect_run_file_chooser(|_, request| {
        request.cancel();
        true
    });
    Ok(Permissions)
}

#[cfg(target_os = "linux")]
pub(super) fn back(guest: &WebView) -> Result<(), String> {
    use webkit2gtk::WebViewExt;
    use wry::WebViewExtUnix;
    guest.webview().go_back();
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn forward(guest: &WebView) -> Result<(), String> {
    use webkit2gtk::WebViewExt;
    use wry::WebViewExtUnix;
    guest.webview().go_forward();
    Ok(())
}

#[cfg(target_os = "windows")]
pub(super) fn deny_permissions(
    guest: &WebView,
    _open_window: impl Fn(&str) + 'static,
) -> Result<Permissions, String> {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{ICoreWebView2_13, COREWEBVIEW2_PERMISSION_STATE_DENY},
        PermissionRequestedEventHandler,
    };
    use windows_core::Interface;
    use wry::WebViewExtWindows;
    let mut event_token = 0;
    unsafe {
        let profile = guest
            .webview()
            .cast::<ICoreWebView2_13>()
            .and_then(|webview| webview.Profile())
            .map_err(|_| {
                "Buzz Browser requires a WebView2 runtime with private browsing support"
            })?;
        let mut is_private = windows_core::BOOL::default();
        profile
            .IsInPrivateModeEnabled(&mut is_private)
            .map_err(|error| error.to_string())?;
        if !is_private.as_bool() {
            return Err("Buzz Browser could not create a private website session".into());
        }
        guest
            .webview()
            .add_PermissionRequested(
                &PermissionRequestedEventHandler::create(Box::new(|_, arguments| {
                    if let Some(arguments) = arguments {
                        arguments.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                    }
                    Ok(())
                })),
                &mut event_token,
            )
            .map_err(|error| error.to_string())?;
    }
    Ok(Permissions)
}

#[cfg(target_os = "windows")]
pub(super) fn back(guest: &WebView) -> Result<(), String> {
    use wry::WebViewExtWindows;
    unsafe { guest.webview().GoBack().map_err(|error| error.to_string()) }
}

#[cfg(target_os = "windows")]
pub(super) fn forward(guest: &WebView) -> Result<(), String> {
    use wry::WebViewExtWindows;
    unsafe {
        guest
            .webview()
            .GoForward()
            .map_err(|error| error.to_string())
    }
}

#[cfg(not(target_os = "macos"))]
pub(super) fn install_builderlab_cookie(
    _guest: &WebView,
    _bootstrap: &super::builderlab::Bootstrap,
) -> Result<tokio::sync::mpsc::Receiver<()>, String> {
    Err("Builderlab viewer sign-in is supported only on macOS".into())
}

#[cfg(test)]
mod user_agent_tests {
    use super::safari_application_name;

    #[test]
    fn installed_safari_version_formats_desktop_safari_application_name() {
        for (installed, expected) in [
            ("27.3", "Version/27.3 Safari/605.1.15"),
            ("18.3.1", "Version/18.3.1 Safari/605.1.15"),
            (" 26.0 \n", "Version/26.0 Safari/605.1.15"),
            ("26", "Version/26.0 Safari/605.1.15"),
        ] {
            assert_eq!(
                safari_application_name(Some(installed), (15, 0)),
                expected,
                "{installed:?}"
            );
        }
    }

    #[test]
    fn missing_or_malformed_safari_version_falls_back_to_host_macos_release() {
        for installed in [
            None,
            Some(""),
            Some("   "),
            Some("0.0"),
            Some("27."),
            Some(".3"),
            Some("27..3"),
            Some("27.3.1.4"),
            Some("27.3 beta"),
            Some("27.3\r\nX-Injected: 1"),
        ] {
            assert_eq!(
                safari_application_name(installed, (27, 3)),
                "Version/27.3 Safari/605.1.15",
                "{installed:?}"
            );
        }

        for (os_version, expected) in [
            ((26, 0), "Version/26.0 Safari/605.1.15"),
            ((27, 3), "Version/27.3 Safari/605.1.15"),
            ((15, 4), "Version/18.4 Safari/605.1.15"),
            ((14, 6), "Version/17.6 Safari/605.1.15"),
            ((11, 0), "Version/14.0 Safari/605.1.15"),
            ((27, -1), "Version/27.0 Safari/605.1.15"),
            ((10, 15), "Version/18.0 Safari/605.1.15"),
            ((0, 0), "Version/18.0 Safari/605.1.15"),
        ] {
            assert_eq!(
                safari_application_name(None, os_version),
                expected,
                "{os_version:?}"
            );
        }
    }
}
