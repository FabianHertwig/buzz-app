//! Hides macOS's floating Writing Tools / Ask Siri affordance next to text
//! selections in Buzz's own webviews.
//!
//! On macOS 27+, WebKit implements an undocumented category method
//! `-[WKWebView(WKImplementationMac) allowsWritingToolsAffordance]` (not
//! declared in `WKWebView.h`; `allowsWritingToolsAffordance` is public only on
//! `NSTextField`), which AppKit's `NSTextInputContext` queries whenever text is
//! selected — even in read-only message text, and even when
//! `WKWebViewConfiguration.writingToolsBehavior` is
//! `NSWritingToolsBehaviorNone`.
//!
//! Because `-allowsWritingToolsAffordance` is queried synchronously at the
//! webview level with no DOM editability context, returning `NO` intentionally
//! suppresses the floating affordance across all selections in Tauri-owned Buzz
//! webviews (`main`, `huddle`, `compute-widget`, etc.) — including editable
//! surfaces such as the composer, `<textarea>`, and `<input>` fields. Buzz
//! Browser guest webviews and the right-click context menu (including Writing
//! Tools) remain unchanged.
//!
//! This `class_addMethod` hook is a workaround to be replaced once a public
//! WebKit/AppKit or upstream Wry option can disable the affordance. On macOS
//! releases whose `WKWebView` does not implement `-allowsWritingToolsAffordance`
//! (macOS 26 and earlier), the hook is silently a no-op.

use std::{ffi::c_void, sync::OnceLock};

use objc2::{
    msg_send,
    runtime::{AnyClass, AnyObject, Bool, Imp, Sel},
    sel, Message,
};
use objc2_foundation::{MainThreadMarker, NSNumber};
use objc2_web_kit::WKWebView;

type AllowsAffordance<T> = unsafe extern "C-unwind" fn(&T, Sel) -> Bool;

/// Unique address used as the Objective-C associated-object key marking
/// suppressed webviews.
static SUPPRESSED_KEY: u8 = 0;

/// The `-allowsWritingToolsAffordance` Wry's webview class inherits from
/// `WKWebView`, delegated to for non-Buzz webviews (such as Buzz Browser
/// guests).
static INHERITED_ALLOWS_AFFORDANCE: OnceLock<Imp> = OnceLock::new();

/// Whether Buzz's override was added to Wry's webview class.
static HOOKED: OnceLock<bool> = OnceLock::new();

/// Registers the hook once for every Tauri-owned Buzz webview (`main`,
/// `huddle`, `compute-widget`, etc.), leaving raw Wry guests (Buzz Browser)
/// untouched.
pub(crate) fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("writing-tools-affordance")
        .on_webview_ready(|webview| {
            let _ = webview.with_webview(|platform| install(&platform));
        })
        .build()
}

/// Suppresses the floating Writing Tools / Ask Siri selection affordance on
/// `webview`. Safe to call multiple times or for multiple Buzz webviews.
pub(crate) fn install(webview: &tauri::webview::PlatformWebview) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    // SAFETY: Wry's macOS webview is a WKWebView.
    let webview = unsafe { &*webview.inner().cast::<WKWebView>() };
    let hooked = *HOOKED.get_or_init(|| {
        let selector = sel!(allowsWritingToolsAffordance);
        let class = class_of(webview);
        let installed = add_override(
            class,
            selector,
            allows_writing_tools_affordance,
            &INHERITED_ALLOWS_AFFORDANCE,
        );
        if !installed && class.instance_method(selector).is_some() {
            eprintln!(
                "Could not install Buzz Writing Tools affordance override on {}",
                class.name().to_string_lossy()
            );
        }
        installed
    });
    if hooked {
        mark_suppressed(webview);
    }
}

fn mark_suppressed<T: Message>(object: &T) {
    let value = NSNumber::numberWithBool(true);
    // SAFETY: `object` and `value` are valid Objective-C objects, and
    // `SUPPRESSED_KEY` provides a unique static key address. `libobjc` retains
    // `value` atomically and releases it automatically when `object` deallocates.
    unsafe {
        objc2::ffi::objc_setAssociatedObject(
            (object as *const T).cast::<AnyObject>().cast_mut(),
            (&raw const SUPPRESSED_KEY).cast::<c_void>(),
            (&*value as *const NSNumber).cast::<AnyObject>().cast_mut(),
            objc2::ffi::OBJC_ASSOCIATION_RETAIN,
        );
    }
}

fn is_suppressed<T: Message>(object: &T) -> bool {
    // SAFETY: `object` is a valid Objective-C object and `SUPPRESSED_KEY` is a
    // valid static key address.
    !unsafe {
        objc2::ffi::objc_getAssociatedObject(
            (object as *const T).cast::<AnyObject>(),
            (&raw const SUPPRESSED_KEY).cast::<c_void>(),
        )
    }
    .is_null()
}

fn add_override<T: Message>(
    class: &AnyClass,
    selector: Sel,
    hook: AllowsAffordance<T>,
    inherited_slot: &OnceLock<Imp>,
) -> bool {
    let Some(inherited) = class
        .superclass()
        .and_then(|superclass| superclass.instance_method(selector))
    else {
        return false;
    };
    // Leave classes that already define their own override untouched.
    if !class
        .instance_method(selector)
        .is_some_and(|method| std::ptr::eq(method, inherited))
    {
        return false;
    }
    // Verify both the `BOOL` return type and that the selector takes no extra
    // arguments beyond `(self, _cmd)`.
    if class.verify_sel::<(), Bool>(selector).is_err() {
        return false;
    }
    // SAFETY: `inherited` is a valid Objective-C method pointer.
    let types = unsafe { objc2::ffi::method_getTypeEncoding(inherited) };
    if types.is_null() {
        return false;
    }
    if inherited_slot.set(inherited.implementation()).is_err() {
        return false;
    }
    // SAFETY: `verify_sel::<(), Bool>` confirmed `hook` matches `- (BOOL)<selector>`.
    let class = (class as *const AnyClass).cast_mut();
    unsafe {
        objc2::ffi::class_addMethod(
            class,
            selector,
            std::mem::transmute::<AllowsAffordance<T>, Imp>(hook),
            types,
        )
    }
    .as_bool()
}

/// The class `object` reports, which Key-Value Observing does not replace.
fn class_of<T: Message>(object: &T) -> &'static AnyClass {
    unsafe { msg_send![object, class] }
}

fn dispatch_allows<T: Message>(object: &T, selector: Sel, inherited_slot: &OnceLock<Imp>) -> Bool {
    if is_suppressed(object) {
        return Bool::NO;
    }
    if let Some(inherited) = inherited_slot.get() {
        // SAFETY: `add_override` verified the inherited method has signature
        // `- (BOOL)<selector>`.
        let inherited = unsafe { std::mem::transmute::<Imp, AllowsAffordance<T>>(*inherited) };
        return unsafe { inherited(object, selector) };
    }
    Bool::NO
}

unsafe extern "C-unwind" fn allows_writing_tools_affordance(
    webview: &WKWebView,
    selector: Sel,
) -> Bool {
    dispatch_allows(webview, selector, &INHERITED_ALLOWS_AFFORDANCE)
}

#[cfg(test)]
mod tests {
    use objc2::{
        define_class,
        rc::Retained,
        runtime::{NSObject, NSObjectProtocol},
        AnyThread, ClassType,
    };
    use objc2_foundation::ns_string;

    use super::*;

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "BuzzTestAffordanceBase"]
        struct AffordanceBase;

        unsafe impl NSObjectProtocol for AffordanceBase {}

        impl AffordanceBase {
            #[unsafe(method(allowsWritingToolsAffordance))]
            fn allows_writing_tools_affordance(&self) -> Bool {
                Bool::YES
            }
        }
    );

    define_class!(
        #[unsafe(super(AffordanceBase))]
        #[name = "BuzzTestAffordanceSub"]
        struct AffordanceSub;

        unsafe impl NSObjectProtocol for AffordanceSub {}
    );

    define_class!(
        #[unsafe(super(AffordanceBase))]
        #[name = "BuzzTestKvoAffordanceSub"]
        struct KvoAffordanceSub;

        unsafe impl NSObjectProtocol for KvoAffordanceSub {}
    );

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "BuzzTestNoAffordance"]
        struct NoAffordance;

        unsafe impl NSObjectProtocol for NoAffordance {}
    );

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "BuzzTestWrongReturnBase"]
        struct WrongReturnBase;

        unsafe impl NSObjectProtocol for WrongReturnBase {}

        impl WrongReturnBase {
            #[unsafe(method(allowsWritingToolsAffordance))]
            fn allows_writing_tools_affordance(&self) -> isize {
                42
            }
        }
    );

    define_class!(
        #[unsafe(super(WrongReturnBase))]
        #[name = "BuzzTestWrongReturnSub"]
        struct WrongReturnSub;

        unsafe impl NSObjectProtocol for WrongReturnSub {}
    );

    static TEST_INHERITED: OnceLock<Imp> = OnceLock::new();
    static KVO_INHERITED: OnceLock<Imp> = OnceLock::new();

    unsafe extern "C-unwind" fn test_allows_override(
        object: &AffordanceSub,
        selector: Sel,
    ) -> Bool {
        dispatch_allows(object, selector, &TEST_INHERITED)
    }

    unsafe extern "C-unwind" fn kvo_allows_override(
        object: &KvoAffordanceSub,
        selector: Sel,
    ) -> Bool {
        dispatch_allows(object, selector, &KVO_INHERITED)
    }

    #[test]
    fn suppresses_marked_instances_and_delegates_others_to_super() {
        let marked: Retained<AffordanceSub> = unsafe { msg_send![AffordanceSub::alloc(), init] };
        let guest: Retained<AffordanceSub> = unsafe { msg_send![AffordanceSub::alloc(), init] };

        let before: Bool = unsafe { msg_send![&*marked, allowsWritingToolsAffordance] };
        assert_eq!(before, Bool::YES);

        assert!(add_override(
            class_of(&*marked),
            sel!(allowsWritingToolsAffordance),
            test_allows_override,
            &TEST_INHERITED,
        ));

        mark_suppressed(&*marked);
        mark_suppressed(&*marked);

        let marked_allows: Bool = unsafe { msg_send![&*marked, allowsWritingToolsAffordance] };
        let guest_allows: Bool = unsafe { msg_send![&*guest, allowsWritingToolsAffordance] };
        assert_eq!(marked_allows, Bool::NO);
        assert_eq!(guest_allows, Bool::YES);
    }

    #[test]
    fn skips_classes_without_selector_with_own_override_or_wrong_return_type() {
        let missing: Retained<NoAffordance> = unsafe { msg_send![NoAffordance::alloc(), init] };
        let missing_slot = OnceLock::new();
        assert!(!add_override::<NoAffordance>(
            class_of(&*missing),
            sel!(allowsWritingToolsAffordance),
            {
                unsafe extern "C-unwind" fn unused(_: &NoAffordance, _: Sel) -> Bool {
                    Bool::NO
                }
                unused
            },
            &missing_slot,
        ));
        assert!(missing_slot.get().is_none());

        // A class that defines its own implementation keeps it without
        // populating the inherited slot.
        let base: Retained<AffordanceBase> = unsafe { msg_send![AffordanceBase::alloc(), init] };
        let base_slot = OnceLock::new();
        assert!(!add_override::<AffordanceBase>(
            class_of(&*base),
            sel!(allowsWritingToolsAffordance),
            {
                unsafe extern "C-unwind" fn unused(_: &AffordanceBase, _: Sel) -> Bool {
                    Bool::NO
                }
                unused
            },
            &base_slot,
        ));
        assert!(base_slot.get().is_none());
        let still_yes: Bool = unsafe { msg_send![&*base, allowsWritingToolsAffordance] };
        assert_eq!(still_yes, Bool::YES);

        // A 2-arg selector with a non-BOOL return type is rejected before any
        // `Imp` transmute or `class_addMethod`.
        let wrong: Retained<WrongReturnSub> = unsafe { msg_send![WrongReturnSub::alloc(), init] };
        let wrong_slot = OnceLock::new();
        assert!(!add_override::<WrongReturnSub>(
            class_of(&*wrong),
            sel!(allowsWritingToolsAffordance),
            {
                unsafe extern "C-unwind" fn unused(_: &WrongReturnSub, _: Sel) -> Bool {
                    Bool::NO
                }
                unused
            },
            &wrong_slot,
        ));
        assert!(wrong_slot.get().is_none());
        let still_42: isize = unsafe { msg_send![&*wrong, allowsWritingToolsAffordance] };
        assert_eq!(still_42, 42);
    }

    #[test]
    fn wkwebview_selector_matches_bool_signature_when_present() {
        let class = WKWebView::class();
        let selector = sel!(allowsWritingToolsAffordance);
        if class.instance_method(selector).is_some() {
            assert!(
                class.verify_sel::<(), Bool>(selector).is_ok(),
                "WKWebView's -allowsWritingToolsAffordance signature no longer matches () -> Bool"
            );
        }
    }

    #[test]
    fn hooks_real_class_behind_kvo_notifying_subclass() {
        struct KvoGuard<'a> {
            observed: &'a KvoAffordanceSub,
            observer: &'a NSObject,
            key_path: &'a objc2_foundation::NSString,
        }

        impl Drop for KvoGuard<'_> {
            fn drop(&mut self) {
                let _: () = unsafe {
                    msg_send![
                        self.observed,
                        removeObserver: self.observer,
                        forKeyPath: self.key_path
                    ]
                };
            }
        }

        let observed: Retained<KvoAffordanceSub> =
            unsafe { msg_send![KvoAffordanceSub::alloc(), init] };
        let guest: Retained<KvoAffordanceSub> =
            unsafe { msg_send![KvoAffordanceSub::alloc(), init] };
        let observer = NSObject::new();
        let key_path = ns_string!("description");

        let _: () = unsafe {
            msg_send![
                &*observed,
                addObserver: &*observer,
                forKeyPath: key_path,
                options: 0usize,
                context: std::ptr::null_mut::<c_void>()
            ]
        };
        let _guard = KvoGuard {
            observed: &observed,
            observer: &observer,
            key_path,
        };

        // Confirm KVO swizzled `isa` to a dynamic `NSKVONotifying_*` subclass
        // while `class_of` still resolves the real class.
        let runtime_isa =
            unsafe { objc2::ffi::object_getClass((&*observed as *const KvoAffordanceSub).cast()) };
        assert_ne!(runtime_isa, KvoAffordanceSub::class() as *const AnyClass);
        assert_eq!(class_of(&*observed), KvoAffordanceSub::class());

        assert!(add_override(
            class_of(&*observed),
            sel!(allowsWritingToolsAffordance),
            kvo_allows_override,
            &KVO_INHERITED,
        ));

        mark_suppressed(&*observed);

        let observed_allows: Bool = unsafe { msg_send![&*observed, allowsWritingToolsAffordance] };
        let guest_allows: Bool = unsafe { msg_send![&*guest, allowsWritingToolsAffordance] };
        assert_eq!(observed_allows, Bool::NO);
        assert_eq!(guest_allows, Bool::YES);
    }
}
