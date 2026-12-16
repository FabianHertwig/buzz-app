//! The OS input mute for the person's own Huddle. On macOS 14+ AirPods and
//! Beats mute gestures and the Huddle button both go through
//! `AVAudioApplication`, so the button, the menu bar indicator and the
//! headset's chimes agree. Elsewhere `start` returns `None` and Huddles keep
//! only their own mute.
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::ipc::Channel;

static TOKENS: AtomicU64 = AtomicU64::new(0);

/// Takes the OS input mute for one call, replacing any earlier holder.
/// `microphone` names the Huddle's chosen input, or is `None` for the
/// system default.
#[tauri::command]
pub(crate) fn input_mute_start(changes: Channel<bool>, microphone: Option<String>) -> Option<u64> {
    let token = TOKENS.fetch_add(1, Ordering::SeqCst) + 1;
    platform::start(token, microphone, move |muted| {
        let _ = changes.send(muted);
    })
    .is_ok()
    .then_some(token)
}

#[tauri::command]
pub(crate) fn input_mute_set(muted: bool) -> Result<(), String> {
    platform::set(muted)
}

/// The Huddle switched microphones.
#[tauri::command]
pub(crate) fn input_mute_device(token: u64, microphone: Option<String>) {
    platform::device(token, microphone);
}

/// Releases the OS input mute if `token` still holds it.
#[tauri::command]
pub(crate) fn input_mute_stop(token: u64) {
    platform::stop(Some(token));
}

/// The main document went away, so no call can still hold the mute.
pub(crate) fn release() {
    platform::stop(None);
}

#[cfg(target_os = "macos")]
mod platform {
    use block2::{Block, RcBlock};
    use objc2::{
        available, exception,
        rc::Retained,
        runtime::{Bool, ProtocolObject},
    };
    use objc2_avf_audio::{
        AVAudioApplication, AVAudioApplicationRecordPermission, AVAudioEngine,
        AVAudioEngineConfigurationChangeNotification, AVAudioPCMBuffer, AVAudioTime,
    };
    use objc2_foundation::{
        NSError, NSNotification, NSNotificationCenter, NSObjectProtocol, NSString,
    };
    use std::ffi::{c_char, c_void};
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    use std::time::Duration;

    type Observer = Retained<ProtocolObject<dyn NSObjectProtocol>>;
    type Callback = dyn Fn(u32, *const c_void);
    type Listener = RcBlock<Callback>;
    struct Holder {
        token: u64,
        microphone: Option<String>,
        engine: Option<Retained<AVAudioEngine>>,
        observers: Vec<Observer>,
        listener: Listener,
    }
    // SAFETY: the engine, observers and listener are only used under HOLDER's lock.
    unsafe impl Send for Holder {}
    /// Never held across an engine start: commands run on the main thread.
    static HOLDER: Mutex<Option<Holder>> = Mutex::new(None);
    static CAPTURES: AtomicU64 = AtomicU64::new(0);

    #[repr(C)]
    struct Address {
        selector: u32,
        scope: u32,
        element: u32,
    }
    #[link(name = "CoreAudio", kind = "framework")]
    extern "C" {
        fn AudioObjectGetPropertyData(
            object: u32,
            address: *const Address,
            qualifier_size: u32,
            qualifier: *const c_void,
            size: *mut u32,
            data: *mut c_void,
        ) -> i32;
        fn AudioObjectAddPropertyListenerBlock(
            object: u32,
            address: *const Address,
            queue: *mut c_void,
            listener: *mut Block<Callback>,
        ) -> i32;
        fn AudioObjectRemovePropertyListenerBlock(
            object: u32,
            address: *const Address,
            queue: *mut c_void,
            listener: *mut Block<Callback>,
        ) -> i32;
    }
    /// Adds or removes a listener for the system object's default input.
    fn listen(
        change: unsafe extern "C" fn(u32, *const Address, *mut c_void, *mut Block<Callback>) -> i32,
        listener: &Listener,
    ) {
        let address = Address {
            selector: u32::from_be_bytes(*b"dIn "),
            scope: u32::from_be_bytes(*b"glob"),
            element: 0,
        };
        // SAFETY: release removes the block start added, on the same queue.
        unsafe { change(1, &address, std::ptr::null_mut(), RcBlock::as_ptr(listener)) };
    }

    fn application() -> Result<Retained<AVAudioApplication>, String> {
        if !available!(macos = 14.0) {
            return Err("needs macOS 14".into());
        }
        // SAFETY: AVAudioApplication is public API from macOS 14.
        Ok(unsafe { AVAudioApplication::sharedInstance() })
    }
    fn text(error: Retained<NSError>) -> String {
        error.localizedDescription().to_string()
    }

    pub(super) fn start(
        token: u64,
        microphone: Option<String>,
        change: impl Fn(bool) + 'static,
    ) -> Result<(), String> {
        let app = application()?;
        let mut holder = HOLDER.lock().map_err(|e| e.to_string())?;
        if let Some(previous) = holder.take() {
            release(previous, &app);
        }
        let handler = RcBlock::new(move |muted: Bool| {
            change(muted.as_bool());
            Bool::YES
        });
        // SAFETY: the block has the declared signature, and AVFAudio copies it.
        let started = unsafe { app.setInputMuteStateChangeHandler_error(Some(&handler)) }
            // macOS only accepts a mute once a handler is set. Calls start unmuted.
            .and_then(|()| unsafe { app.setInputMuted_error(false) });
        if let Err(error) = started.map_err(text) {
            let _ = unsafe { app.setInputMuteStateChangeHandler_error(None) };
            eprintln!("headset mute gestures are unavailable: {error}");
            return Err(error);
        }
        let center = NSNotificationCenter::defaultCenter();
        let mut observers = Vec::new();
        // Restart the input when the device changes, such as AirPods connecting.
        let restart = RcBlock::new(move |_: NonNull<NSNotification>| recapture(token));
        // SAFETY: the name is AVFAudio's static and the block outlives no state.
        observers.push(unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(AVAudioEngineConfigurationChangeNotification),
                None,
                None,
                &restart,
            )
        });
        // The engine reports nothing while none runs, such as before the
        // Huddle's microphone becomes the default.
        let listener: Listener = RcBlock::new(move |_, _| recapture(token));
        listen(AudioObjectAddPropertyListenerBlock, &listener);
        // Observing the mute notification opts the app into headset gestures.
        // It is new in macOS 14, so look it up rather than link it.
        if let Some(name) = mute_notification() {
            let read = RcBlock::new(|_: NonNull<NSNotification>| {
                let _ = application().map(|app| unsafe { app.isInputMuted() });
            });
            observers.push(unsafe {
                center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &read)
            });
        }
        *holder = Some(Holder {
            token,
            microphone,
            engine: None,
            observers,
            listener,
        });
        drop(holder);
        recapture(token);
        Ok(())
    }

    pub(super) fn set(muted: bool) -> Result<(), String> {
        // SAFETY: without a holder's handler macOS refuses the mute.
        unsafe { application()?.setInputMuted_error(muted) }.map_err(text)
    }

    pub(super) fn device(token: u64, microphone: Option<String>) {
        let Ok(mut holder) = HOLDER.lock() else {
            return;
        };
        if let Some(held) = holder
            .as_mut()
            .filter(|held| held.token == token && held.microphone != microphone)
        {
            held.microphone = microphone;
            drop(holder);
            recapture(token);
        }
    }

    pub(super) fn stop(token: Option<u64>) {
        let Ok(app) = application() else { return };
        let Ok(mut holder) = HOLDER.lock() else {
            return;
        };
        if let Some(held) = holder.take_if(|held| token.is_none_or(|token| held.token == token)) {
            release(held, &app);
        }
    }

    fn release(holder: Holder, app: &AVAudioApplication) {
        let center = NSNotificationCenter::defaultCenter();
        for observer in holder.observers {
            // SAFETY: each token came from this center.
            unsafe { center.removeObserver(observer.as_ref()) };
        }
        listen(AudioObjectRemovePropertyListenerBlock, &holder.listener);
        if let Some(engine) = holder.engine {
            stop_capture(&engine);
        }
        // Hand the mute back without unmuting, so leaving a muted call plays no
        // unmute sound. The next call starts unmuted.
        // SAFETY: nil is the documented way to remove the handler.
        let _ = unsafe { app.setInputMuteStateChangeHandler_error(None) };
    }

    fn mute_notification() -> Option<&'static NSString> {
        extern "C" {
            fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        }
        const RTLD_DEFAULT: *mut c_void = -2isize as *mut c_void;
        // SAFETY: the symbol, when present, is a constant NSString pointer.
        unsafe {
            let symbol = dlsym(
                RTLD_DEFAULT,
                c"AVAudioApplicationInputMuteStateChangeNotification".as_ptr(),
            ) as *const *const NSString;
            symbol.as_ref().and_then(|name| name.as_ref())
        }
    }

    /// The system default input's name, which WebKit uses as its label.
    fn default_input() -> Option<String> {
        let read = |object: u32, selector: &[u8; 4], data: *mut c_void, mut size: u32| {
            let address = Address {
                selector: u32::from_be_bytes(*selector),
                scope: u32::from_be_bytes(*b"glob"),
                element: 0,
            };
            // SAFETY: `data` points to `size` writable bytes.
            let status = unsafe {
                AudioObjectGetPropertyData(object, &address, 0, std::ptr::null(), &mut size, data)
            };
            status == 0
        };
        let mut device = 0u32;
        // 1 is the system object; 'dIn ' its default input.
        if !read(1, b"dIn ", (&raw mut device).cast(), 4) || device == 0 {
            return None;
        }
        let mut name: *mut NSString = std::ptr::null_mut();
        if !read(
            device,
            b"lnam",
            (&raw mut name).cast(),
            size_of::<usize>() as u32,
        ) {
            return None;
        }
        // SAFETY: CoreAudio returns a +1 CFString, toll-free bridged to NSString.
        unsafe { Retained::from_raw(name) }.map(|name| name.to_string())
    }

    /// A silent input of the app's own. Headsets send mute gestures only to an
    /// app capturing audio, and WebKit captures in another process. An engine
    /// opens the system default input, so none runs while the Huddle uses
    /// another microphone: holding AirPods open would force their headset
    /// profile.
    fn capture(microphone: Option<&str>) -> Result<Option<Retained<AVAudioEngine>>, String> {
        if let Some(name) = microphone {
            // An unreadable default fails, so the recapture retries it.
            if default_input().ok_or("the default input is unreadable")? != name {
                return Ok(None);
            }
        }
        // Never prompt from here: WebKit asked when the call joined, and an
        // undecided prompt would block the input node until answered.
        if unsafe { application()?.recordPermission() }
            != AVAudioApplicationRecordPermission::Granted
        {
            return Err("no microphone access".into());
        }
        let attempt = exception::catch(|| unsafe {
            let engine = AVAudioEngine::new();
            let input = engine.inputNode();
            // With no input device this format is invalid and the tap throws.
            let format = input.outputFormatForBus(0);
            let tap = RcBlock::new(|_: NonNull<AVAudioPCMBuffer>, _: NonNull<AVAudioTime>| {});
            input.installTapOnBus_bufferSize_format_block(
                0,
                4096,
                Some(&format),
                RcBlock::as_ptr(&tap),
            );
            engine.prepare();
            if let Err(error) = engine.startAndReturnError() {
                input.removeTapOnBus(0);
                return Err(text(error));
            }
            Ok(Some(engine))
        });
        attempt.unwrap_or_else(|error| Err(format!("{error:?}")))
    }

    fn stop_capture(engine: &AVAudioEngine) {
        let _ = exception::catch(std::panic::AssertUnwindSafe(|| unsafe {
            engine.inputNode().removeTapOnBus(0);
            engine.stop();
        }));
    }

    /// Replaces the call's capture off the main thread. Engines start outside
    /// the lock and are installed only if this is still the latest attempt for
    /// the call holding the mute.
    fn recapture(token: u64) {
        let capture_id = CAPTURES.fetch_add(1, Ordering::SeqCst) + 1;
        let current = move || CAPTURES.load(Ordering::SeqCst) == capture_id;
        std::thread::spawn(move || {
            let mut error = String::new();
            for _ in 0..10 {
                // Let a burst of device changes settle.
                std::thread::sleep(Duration::from_millis(150));
                let microphone = match HOLDER.lock().as_deref() {
                    Ok(Some(held)) if held.token == token && current() => held.microphone.clone(),
                    _ => return,
                };
                let result = capture(microphone.as_deref());
                let Ok(mut holder) = HOLDER.lock() else {
                    return;
                };
                let Some(held) = holder
                    .as_mut()
                    .filter(|held| held.token == token && current())
                else {
                    drop(holder);
                    if let Ok(Some(engine)) = result {
                        stop_capture(&engine);
                    }
                    return;
                };
                let failed = result.as_ref().err().cloned();
                let previous = std::mem::replace(&mut held.engine, result.ok().flatten());
                drop(holder);
                if let Some(previous) = previous {
                    stop_capture(&previous);
                }
                let Some(failed) = failed else {
                    return;
                };
                error = failed;
                std::thread::sleep(Duration::from_millis(850));
            }
            eprintln!("headset mute gestures are unavailable: {error}");
        });
    }

    #[cfg(test)]
    mod tests {
        /// Needs macOS 14; run with `--ignored`.
        #[test]
        #[ignore]
        fn the_button_and_the_system_mute_report_through_one_handler() {
            use std::sync::mpsc;
            let (sender, changes) = mpsc::channel();
            super::start(1, None, move |muted| {
                let _ = sender.send(muted);
            })
            .unwrap();
            // AVFAudio reports a change before `set` returns, which the app's
            // echo filtering relies on. The OS may repeat a state it had.
            let expect = |muted: bool| assert_eq!(changes.try_iter().last(), Some(muted));
            super::set(true).unwrap();
            expect(true);
            super::set(false).unwrap();
            expect(false);
            super::stop(Some(2));
            super::set(true).expect("another call's token cannot release it");
            expect(true);
            super::stop(Some(1));
            assert!(super::set(true).is_err());
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    pub(super) fn start(
        _: u64,
        _: Option<String>,
        _: impl Fn(bool) + 'static,
    ) -> Result<(), String> {
        Err("this platform has no app input mute".into())
    }
    pub(super) fn set(_: bool) -> Result<(), String> {
        Err("this platform has no app input mute".into())
    }
    pub(super) fn device(_: u64, _: Option<String>) {}
    pub(super) fn stop(_: Option<u64>) {}
}
