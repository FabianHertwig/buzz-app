//! Saved plugin credentials, owned natively: at most one isolated entry form,
//! and a few workers that own every vault operation until it really returns.
//!
//! The main view may ask for a slot's state, open its form, clear it or reset
//! this identity's credentials. Only the current form's own webview may read
//! its context, save or cancel. A form saves only while it is still current:
//! the check runs under the session's gate around the key store's actual
//! write, so anything that retires the form first wins, and once the write
//! has happened nothing pretends to undo it.

use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use buzzodz_plugins::secret_slots::SecretSlot;
use buzzodz_plugins::secret_vault::{self, Fingerprint, SlotState, Vault};
use buzzodz_plugins::{CredentialTarget, Manager, Retire, Stale};
use serde::Serialize;
use zeroize::Zeroizing;

use crate::identity::IdentityHost;
use crate::PluginManager;
use tauri::{Manager as _, Runtime, Webview, WebviewUrl, WebviewWindowBuilder};

#[cfg(test)]
mod tests;

/// Every entry webview's label starts with this; each opening adds a fresh UUID.
pub(crate) const LABEL_PREFIX: &str = "secret-entry-";
const DOCUMENT: &str = "/secret-entry.html";
/// Custody workers running at once, stuck ones included.
const WORKERS: usize = 4;
/// How long a caller waits for a worker; the worker itself keeps running.
const DEADLINE: Duration = Duration::from_secs(30);
/// How long a new form's document waits for its webview to be verified private.
const READY_WAIT: Duration = Duration::from_secs(10);
/// How long Reset and sign-out wait for running credential work to finish.
const DRAIN: Duration = Duration::from_secs(2);

/// The entry document's response policy. Its build puts the same policy in a
/// meta tag, less what only a header can say, so the stricter of either and
/// the app's own always applies.
const ENTRY_POLICY: &str = include_str!("../secret-entry.csp");
/// The header carrying a form's token beside the raw value it submits.
const TOKEN_HEADER: &str = "x-buzz-entry-token";

const UNAVAILABLE: &str = "Saved plugin credentials are unavailable";
const BUSY: &str = "Saved plugin credentials are in use; try again in a moment";
const GONE: &str = "This form is no longer open";
const STOPPED: &str = "Buzz is closing or signing out";
const RELOADED: &str = "Buzz reloaded; try again";
const FORM_OPEN: &str = "Another credential form is open";
/// The form was retired, or changed, before its answer: a save may or may not
/// have happened.
const CHANGED: &str =
    "Plugins or Buzz changed while the credential form was open; check its status";
const NO_IDENTITY: &str = "Set up your identity first";
const GONE_IDENTITY: &str = "Your identity changed; reopen Settings";
const LATE: &str = "Buzz couldn't confirm the result in time; check the credential's status";
const FAILED: &str = "Credential work stopped unexpectedly; check the credential's status";
const UNREADABLE: &str = "The saved credential can't be read; reset saved plugin credentials first";
const RESET_UNFINISHED: &str =
    "Reset may not have finished; check the status of saved plugin credentials";
const VALUE: &str = "A credential must be 1–512 visible ASCII characters, with no spaces";
const RAW: &str = "Credential entry sends its value as raw bytes";
/// Custody's own state broke. Nothing more runs in this process, and work
/// already running may have finished.
const FAULTED: &str =
    "Saved plugin credentials stopped working; restart Buzz, then check the credential's status";
/// The main window's event asking it to read a slot's status again.
pub(crate) const INVALIDATED: &str = "plugin-credential-status-invalidated";

/// Why native entry can't run in this build, if it can't.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    /// A packaged build serving the built entry document.
    Packaged,
    /// `tauri dev`: pages come from the Vite server, outside the entry policy.
    DevServer,
    /// An automation bridge can evaluate script in Buzz's webviews.
    Automated,
}

/// What the entry document shows: all of it derived natively.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Context {
    token: String,
    /// The plugin's id, as its registry entry names it.
    id: String,
    plugin: String,
    slot: SecretSlot,
    replace: bool,
}

/// A form already open for exactly this target, or the one just reserved.
pub(crate) enum Opened {
    Existing(String),
    New(Arc<Session>),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Phase {
    /// Reserved; its webview isn't verified yet.
    Opening,
    Editing,
    Submitting,
    /// The key store item was written.
    Committed,
    Retired,
}

/// One opening of the entry form.
pub(crate) struct Session {
    label: String,
    token: String,
    viewer: String,
    page: u64,
    /// What the form shows; each Save checks it afresh.
    target: CredentialTarget,
    /// The slot's saved row as the form found it.
    seen: Fingerprint,
    replace: bool,
    /// The publication gate: held only around the key store write.
    phase: Mutex<Gate>,
    loaded: AtomicBool,
    close: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Its view was closed; a committed save may still be finishing.
    viewless: AtomicBool,
    signal: Arc<Signal>,
}

/// A form's phase and the one answer its opener is owed, taken at most once
/// under this gate.
struct Gate {
    phase: Phase,
    done: Option<Completion>,
}

/// What a form ends with when it doesn't fail.
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub(crate) enum EntryOutcome {
    Saved,
    Cancelled,
}
pub(crate) type Completion = tokio::sync::oneshot::Sender<Result<EntryOutcome, String>>;

fn answer(done: Option<Completion>, result: Result<EntryOutcome, String>) {
    if let Some(done) = done {
        let _ = done.send(result);
    }
}

/// Asks the main view to read status again. It says nothing about what
/// changed: no value, outcome or error.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "scope", rename_all = "lowercase")]
pub(crate) enum Invalidated {
    /// One slot of one plugin revision.
    Slot {
        viewer: String,
        id: String,
        revision: String,
        slot: String,
    },
    /// Every slot of this identity's, after a Reset.
    Viewer { viewer: String },
}
type Notify = Arc<dyn Fn(Invalidated) + Send + Sync>;

/// Whether custody's own locks still hold, and a wake-up for anything waiting
/// on its state. Owner and sessions each share it, never each other.
#[derive(Default)]
struct Signal {
    faulted: AtomicBool,
    changed: tokio::sync::Notify,
}
impl Signal {
    /// Something a wait may be checking changed.
    fn changed(&self) {
        self.changed.notify_waiters();
    }
    /// A custody lock was poisoned: refuse everything from now on.
    fn fault(&self) {
        self.faulted.store(true, Ordering::SeqCst);
        self.changed.notify_waiters();
    }
    fn check(&self) -> Result<(), String> {
        if self.faulted.load(Ordering::SeqCst) {
            Err(FAULTED.into())
        } else {
            Ok(())
        }
    }
    fn lock<'a, T>(&self, mutex: &'a Mutex<T>) -> Result<MutexGuard<'a, T>, String> {
        mutex.lock().map_err(|_| {
            self.fault();
            FAULTED.to_owned()
        })
    }
    /// Until `ready` holds, true; false once `until` passes first. Each look
    /// happens after its wake-up is armed, so no change between is missed.
    async fn wait(
        &self,
        until: tokio::time::Instant,
        mut ready: impl FnMut() -> Result<bool, String>,
    ) -> Result<bool, String> {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            self.check()?;
            if ready()? {
                return Ok(true);
            }
            if tokio::time::timeout_at(until, changed).await.is_err() {
                return Ok(false);
            }
        }
    }
    /// Settles only once custody has faulted.
    async fn faulted(&self) {
        loop {
            let changed = self.changed.notified();
            if self.faulted.load(Ordering::SeqCst) {
                return;
            }
            changed.await;
        }
    }
}

/// The native call that admitted a form owns it until the call settles;
/// dropped before then, it retires that form and no other.
struct Abandon<'a>(&'a HostSecrets, Option<&'a Arc<Session>>);
impl Abandon<'_> {
    fn settle(mut self) {
        self.1 = None;
    }
}
impl Drop for Abandon<'_> {
    fn drop(&mut self) {
        if let Some(session) = self.1 {
            self.0.fail(session, GONE);
        }
    }
}

impl Session {
    pub(crate) fn label(&self) -> &str {
        &self.label
    }
    fn phase(&self) -> Result<MutexGuard<'_, Gate>, String> {
        self.signal.lock(&self.phase)
    }
    /// Move to `phase` and wake whatever waits on it.
    fn set(&self, gate: &mut Gate, phase: Phase) {
        gate.phase = phase;
        self.signal.changed();
    }
    fn is(&self, id: &str, revision: &str, slot: &str, viewer: &str, page: u64) -> bool {
        self.target.id == id
            && self.target.revision == revision
            && self.target.slot.id == slot
            && self.viewer == viewer
            && self.page == page
    }
    /// Retire unless already committed, refuse its answer, then close its view.
    /// A poisoned gate keeps its answer; custody's fault settles the opener.
    fn retire(&self, error: &str) {
        let done = self.phase().ok().and_then(|mut gate| {
            if gate.phase != Phase::Committed {
                self.set(&mut gate, Phase::Retired);
            }
            gate.done.take()
        });
        self.close_view();
        answer(done, Err(error.into()));
    }
    fn invalidated(&self) -> Invalidated {
        slot_invalidated(&self.viewer, &self.target)
    }
    fn close_view(&self) {
        self.viewless.store(true, Ordering::SeqCst);
        let close = self
            .signal
            .lock(&self.close)
            .ok()
            .and_then(|mut c| c.take());
        if let Some(close) = close {
            close();
        }
    }
}

struct State {
    stopped: bool,
    paused: usize,
    /// Main document generation; a new document invalidates every session.
    page: u64,
    /// A form being opened, before it has a session.
    opening: Option<Arc<Reservation>>,
    current: Option<Arc<Session>>,
}

/// What a form being opened is for, so retirement can cancel it.
struct Reservation {
    plugin: String,
}
/// Holds a reservation until the form has a session; leaves a newer one alone.
struct Reserved<'a>(&'a HostSecrets, Arc<Reservation>);
impl Drop for Reserved<'_> {
    fn drop(&mut self) {
        let Ok(mut state) = self.0 .0.state() else {
            return;
        };
        if state
            .opening
            .as_ref()
            .is_some_and(|r| Arc::ptr_eq(r, &self.1))
        {
            state.opening = None;
        }
    }
}

struct Owner {
    custody: Result<(Arc<Vault>, secret_vault::Profile), String>,
    mode: Mode,
    deadline: Duration,
    state: Mutex<State>,
    workers: AtomicUsize,
    signal: Arc<Signal>,
    notify: OnceLock<Notify>,
    /// Runs on a worker right after its save, clear or reset changed the
    /// vault, so tests can hold it there.
    #[cfg(test)]
    after_commit: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

/// Holds a custody worker's place until the worker itself returns.
struct Permit(Arc<Owner>);
impl Drop for Permit {
    fn drop(&mut self) {
        self.0.workers.fetch_sub(1, Ordering::SeqCst);
        self.0.signal.changed();
    }
}

/// Refuses new credential work until dropped; for a sign-out attempt. Custody
/// that has faulted refuses it anyway, and counts nothing.
pub(crate) struct Paused(Option<Arc<Owner>>);
impl Drop for Paused {
    fn drop(&mut self) {
        if let Some(Ok(mut state)) = self.0.as_ref().map(|owner| owner.state()) {
            state.paused -= 1;
        }
    }
}

#[derive(Clone)]
pub(crate) struct HostSecrets(Arc<Owner>);

impl HostSecrets {
    /// `custody` is this process's one vault, opened for the native location,
    /// and the plugin profile's credentials in it.
    pub(crate) fn new(
        custody: Result<(Arc<Vault>, secret_vault::Profile), String>,
        mode: Mode,
    ) -> Self {
        Self::with_deadline(custody, mode, DEADLINE)
    }
    fn with_deadline(
        custody: Result<(Arc<Vault>, secret_vault::Profile), String>,
        mode: Mode,
        deadline: Duration,
    ) -> Self {
        Self(Arc::new(Owner {
            custody,
            mode,
            deadline,
            state: Mutex::new(State {
                stopped: false,
                paused: 0,
                page: 0,
                opening: None,
                current: None,
            }),
            workers: AtomicUsize::new(0),
            signal: Arc::default(),
            notify: OnceLock::new(),
            #[cfg(test)]
            after_commit: Mutex::new(None),
        }))
    }
    /// Where status invalidations go: the main window, once the app exists.
    pub(crate) fn on_invalidate(&self, notify: impl Fn(Invalidated) + Send + Sync + 'static) {
        let _ = self.0.notify.set(Arc::new(notify));
    }
    /// Opens this process's vault at the baseline launch's sign-out check
    /// issued, never a later one: no key is read until a credential is used.
    pub(crate) fn custody(
        manager: &Result<Manager, String>,
        native: Option<(String, secret_vault::Custodian, u64)>,
    ) -> Result<(Arc<Vault>, secret_vault::Profile), String> {
        let manager = manager.as_ref().map_err(|_| UNAVAILABLE.to_owned())?;
        let (home, profile) = manager.credential_context().map_err(String::from)?;
        let (home, custodian, custody) = native
            .filter(|(native, ..)| *native == home)
            .ok_or_else(|| UNAVAILABLE.to_owned())?;
        let keys = Arc::new(secret_vault::OsKeys(custodian.build()));
        let vault = Vault::open(home, custodian, keys, custody);
        Ok((Arc::new(vault), profile))
    }

    /// Management is about to change `what`: retire its form at once.
    pub(crate) fn retire(&self, what: Retire<'_>) {
        let session = {
            let Ok(mut state) = self.0.state() else {
                return;
            };
            if state
                .opening
                .as_ref()
                .is_some_and(|r| !matches!(what, Retire::Plugin(id) if r.plugin != id))
            {
                state.opening = None;
            }
            match (&state.current, what) {
                (Some(session), Retire::Plugin(id)) if session.target.id != id => None,
                (Some(_), _) => state.current.take(),
                (None, _) => None,
            }
        };
        if let Some(session) = session {
            session.retire(CHANGED);
            self.0.invalidate(session.invalidated());
        }
    }
    /// Management may have forgotten credentials: drop them from the key
    /// store now, on a worker. Best effort; a later read or save drops what
    /// this misses.
    pub(crate) fn prune(&self) {
        let open = self
            .0
            .state()
            .is_ok_and(|state| !state.stopped && state.paused == 0);
        let (true, Ok((vault, profile)), Ok(permit)) = (open, self.vault(), self.permit()) else {
            return;
        };
        tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            vault.prune_all(&profile);
        });
    }
    /// A new main document: nothing the old one started may finish.
    pub(crate) fn page_load(&self) {
        if let Ok(mut state) = self.0.state() {
            state.page = state.page.wrapping_add(1);
        }
        self.retire(Retire::All);
    }
    /// Buzz is quitting or its main window closed for good.
    pub(crate) fn stop(&self) {
        if let Ok(mut state) = self.0.state() {
            state.stopped = true;
        }
        self.retire(Retire::All);
    }
    /// Retire every form and refuse new work until the guard drops, then wait
    /// briefly for running work. Work still running keeps what it holds.
    pub(crate) async fn pause(&self) -> Paused {
        let paused = Paused(self.0.state().ok().map(|mut state| {
            state.paused += 1;
            self.0.clone()
        }));
        self.retire(Retire::All);
        self.drain().await;
        paused
    }
    async fn drain(&self) {
        let until = tokio::time::Instant::now() + DRAIN;
        let _ = self.0.signal.wait(until, || Ok(self.running() == 0)).await;
    }
    #[cfg(test)]
    fn after_commit(&self) {
        let hook = self.0.after_commit.lock().unwrap().clone();
        if let Some(hook) = hook {
            hook();
        }
    }
    fn running(&self) -> usize {
        self.0.workers.load(Ordering::SeqCst)
    }

    /// The slot's saved state for the current identity; with `expected`,
    /// only while that is the current identity, so a view never shows
    /// another identity's state.
    pub(crate) async fn status(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        id: String,
        revision: String,
        slot: String,
        expected: Option<String>,
    ) -> Result<SlotState, String> {
        let (viewer, page) = self.admit(identity)?;
        if expected.is_some_and(|expected| expected != viewer) {
            return Err(GONE_IDENTITY.into());
        }
        let (vault, profile) = self.vault()?;
        let state = {
            let viewer = viewer.clone();
            self.run(move || {
                let target = manager.credential_target(&id, &revision, &slot, &viewer)?;
                let (state, _) = vault
                    .status(&viewer, &profile, &target.id, &target.slot)
                    .map_err(String::from)?;
                // Management may have changed the plugin while the vault was read.
                manager.credential_current(&target, &viewer)?;
                Ok::<_, String>(state)
            })
            .await??
        };
        self.current_for(page, &viewer, identity)?;
        Ok(state)
    }

    /// Reserve the form for this target, or name the one already open for it.
    /// A new form owes `done` its one answer; an existing one never takes it.
    pub(crate) async fn open(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        id: String,
        revision: String,
        slot: String,
        done: Option<Completion>,
    ) -> Result<Opened, String> {
        match self.0.mode {
            Mode::Packaged => {}
            Mode::DevServer => return Err("Credential entry needs a packaged build of Buzz".into()),
            Mode::Automated => {
                return Err("Credential entry is unavailable while automation is attached".into())
            }
        }
        let (viewer, page) = self.admit(identity)?;
        let reserved = match self.reserve(&id, &revision, &slot, &viewer, page)? {
            Ok(reserved) => reserved,
            Err(opened) => return Ok(opened),
        };
        let (vault, profile) = self.vault()?;
        let found = {
            let viewer = viewer.clone();
            let (id, revision, slot) = (id.clone(), revision.clone(), slot.clone());
            self.run(move || {
                let target = manager.credential_target(&id, &revision, &slot, &viewer)?;
                let (state, seen) = vault
                    .status(&viewer, &profile, &target.id, &target.slot)
                    .map_err(String::from)?;
                manager.credential_current(&target, &viewer)?;
                Ok::<_, String>((target, state, seen))
            })
            .await??
        };
        let (target, state, seen) = found;
        if state == SlotState::Unreadable {
            return Err(UNREADABLE.into());
        }
        self.owns_viewer(&viewer, identity)?;
        let mut current = self.0.state()?;
        if current.stopped || current.paused > 0 {
            return Err(STOPPED.into());
        }
        if current.page != page {
            return Err(RELOADED.into());
        }
        // Retired while its status was read: Close, a new document or management.
        if !current
            .opening
            .as_ref()
            .is_some_and(|r| Arc::ptr_eq(r, &reserved.1))
        {
            return Err(GONE.into());
        }
        current.opening = None;
        let session = Arc::new(Session {
            label: format!("{LABEL_PREFIX}{}", uuid::Uuid::new_v4()),
            token: token()?,
            viewer,
            page,
            target,
            seen,
            replace: state == SlotState::Saved,
            phase: Mutex::new(Gate {
                phase: Phase::Opening,
                done,
            }),
            loaded: AtomicBool::new(false),
            close: Mutex::new(None),
            viewless: AtomicBool::new(false),
            signal: self.0.signal.clone(),
        });
        current.current = Some(session.clone());
        Ok(Opened::New(session))
    }
    /// Reserve the one form before any wait, so retirement can cancel it;
    /// or name the form already showing for exactly this target.
    fn reserve(
        &self,
        id: &str,
        revision: &str,
        slot: &str,
        viewer: &str,
        page: u64,
    ) -> Result<Result<Reserved<'_>, Opened>, String> {
        let mut state = self.0.state()?;
        if let Some(session) = state.current.clone() {
            // Its gate is taken only after the state lock is let go.
            drop(state);
            // One not yet verified, or a closed view still finishing its
            // save, has nothing to show.
            let showing = session.is(id, revision, slot, viewer, page)
                && !session.viewless.load(Ordering::SeqCst)
                && matches!(session.phase()?.phase, Phase::Editing | Phase::Submitting);
            return if showing {
                Ok(Err(Opened::Existing(session.label.clone())))
            } else {
                Err(FORM_OPEN.into())
            };
        }
        if state.opening.is_some() {
            return Err(FORM_OPEN.into());
        }
        let reservation = Arc::new(Reservation {
            plugin: id.to_owned(),
        });
        state.opening = Some(reservation.clone());
        Ok(Ok(Reserved(self, reservation)))
    }
    /// How to close `session`'s view; runs at once if it's already retired.
    pub(crate) fn on_close(&self, session: &Session, close: impl FnOnce() + Send + 'static) {
        // Custody that has faulted keeps no view open.
        let Ok(mut slot) = session.signal.lock(&session.close) else {
            return close();
        };
        *slot = Some(Box::new(close));
        drop(slot);
        let ended = session.phase().map_or(true, |gate| {
            matches!(gate.phase, Phase::Retired | Phase::Committed)
        });
        if ended {
            session.close_view();
        }
    }
    /// The form's webview was verified private, or couldn't be.
    pub(crate) fn ready(&self, session: &Arc<Session>, private: bool) -> Result<(), String> {
        if private {
            let mut gate = session.phase()?;
            if gate.phase == Phase::Opening && self.is_current(session) {
                session.set(&mut gate, Phase::Editing);
                return Ok(());
            }
            drop(gate);
            self.fail(session, GONE);
            return Err(GONE.into());
        }
        const PUBLIC: &str = "This device's web view can't open a private credential form";
        self.fail(session, PUBLIC);
        Err(PUBLIC.into())
    }
    /// Forget `session` if it's still the current one, retire it and refuse
    /// its answer with `error`.
    pub(crate) fn fail(&self, session: &Arc<Session>, error: &str) {
        self.forget(session);
        session.retire(error);
        self.0.invalidate(session.invalidated());
    }
    fn forget(&self, session: &Arc<Session>) {
        let Ok(mut state) = self.0.state() else {
            return;
        };
        if state
            .current
            .as_ref()
            .is_some_and(|c| Arc::ptr_eq(c, session))
        {
            state.current = None;
        }
    }
    /// The user closed the form. Before its save is committed that cancels
    /// it, if it is still the current form; after, only its view goes, and it
    /// stays current until the save really ends, so management can still
    /// refuse it.
    fn close_by_user(&self, session: &Arc<Session>, identity: &IdentityHost) {
        let settled = (|| {
            let mut gate = session.phase().ok()?;
            let mut state = self.0.state().ok()?;
            let current = state
                .current
                .as_ref()
                .is_some_and(|c| Arc::ptr_eq(c, session));
            // Retirement or failure that already took it owes its own answer.
            if gate.phase == Phase::Committed || !current {
                None
            } else {
                let cancelled = !state.stopped
                    && state.paused == 0
                    && state.page == session.page
                    && self.owns(session, identity).is_ok();
                state.current = None;
                session.set(&mut gate, Phase::Retired);
                let result = if cancelled {
                    Ok(EntryOutcome::Cancelled)
                } else {
                    Err(CHANGED.into())
                };
                Some((gate.done.take(), result))
            }
        })();
        session.close_view();
        if let Some((done, result)) = settled {
            answer(done, result);
            self.0.invalidate(session.invalidated());
        }
    }

    /// The entry webview started loading a document: only its first may run.
    pub(crate) fn entry_load(&self, label: &str) {
        if let Some(session) = self.by_label(label) {
            if session.loaded.swap(true, Ordering::SeqCst) {
                self.fail(&session, GONE);
            }
        }
    }
    /// The entry webview is closing or gone.
    pub(crate) fn entry_closed(&self, identity: &IdentityHost, label: &str) {
        if let Some(session) = self.by_label(label) {
            self.close_by_user(&session, identity);
        }
    }

    /// Show a new form, then wait for the answer it owes. If this future is
    /// dropped first, even while the form is still being shown, only that
    /// form is retired. Custody faulting ends the wait, its outcome unknown.
    pub(crate) async fn answer(
        &self,
        session: &Arc<Session>,
        shown: impl Future<Output = Result<(), String>>,
        done: tokio::sync::oneshot::Receiver<Result<EntryOutcome, String>>,
    ) -> Result<EntryOutcome, String> {
        let abandon = Abandon(self, Some(session));
        let result = match shown.await {
            Ok(()) => tokio::select! {
                biased;
                answer = done => answer.unwrap_or_else(|_| Err(FAILED.into())),
                () = self.0.signal.faulted() => Err(FAULTED.into()),
            },
            Err(error) => Err(error),
        };
        abandon.settle();
        result
    }

    /// The form's context, once its webview is verified.
    pub(crate) async fn context(
        &self,
        identity: &IdentityHost,
        label: &str,
        document: bool,
    ) -> Result<Context, String> {
        let session = self.caller(label, document)?;
        let until = tokio::time::Instant::now() + READY_WAIT;
        let verified = self
            .0
            .signal
            .wait(until, || Ok(session.phase()?.phase != Phase::Opening))
            .await?;
        if !verified || session.phase()?.phase != Phase::Editing {
            return Err(GONE.into());
        }
        self.owns(&session, identity)?;
        Ok(Context {
            token: session.token.clone(),
            id: session.target.id.clone(),
            plugin: session.target.name.clone(),
            slot: session.target.slot.clone(),
            replace: session.replace,
        })
    }

    /// Save the form's value. Success means the vault file was replaced.
    pub(crate) async fn submit(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        label: &str,
        document: bool,
        token: &str,
        value: Zeroizing<Vec<u8>>,
    ) -> Result<(), String> {
        self.0.signal.check()?;
        let session = self.caller(label, document)?;
        if session.token != token {
            return Err(GONE.into());
        }
        if !secret_vault::valid_value(&value) {
            return Err(VALUE.into());
        }
        let (vault, profile) = self.vault()?;
        let permit = self.permit()?;
        {
            let mut gate = session.phase()?;
            if gate.phase != Phase::Editing {
                return Err(GONE.into());
            }
            self.owns(&session, identity)?;
            session.set(&mut gate, Phase::Submitting);
        }
        let (owner, worker, worker_identity) = (self.clone(), session.clone(), identity.clone());
        let saved = self
            .spawn(permit, move || {
                let mut changed = None;
                // Each Save authorizes what the form shows afresh, then holds
                // to that until its write.
                let saved = match manager.credential_attempt(&worker.target, &worker.viewer) {
                    Err(stale) => {
                        changed = Some(stale);
                        Err(secret_vault::Error::Closed)
                    }
                    Ok(attempt) => vault.save_checked(
                        &worker.viewer,
                        &profile,
                        &attempt.id,
                        &attempt.slot,
                        &value,
                        Some(&worker.seen),
                        &mut |publish| {
                            // After the item's read and any OS prompt for it,
                            // with the item's lock still held.
                            if let Err(error) = manager.credential_current(&attempt, &worker.viewer)
                            {
                                changed = Some(error);
                                return Err(secret_vault::Error::Closed);
                            }
                            owner.commit(&worker, &worker_identity, publish)
                        },
                    ),
                };
                drop(value);
                #[cfg(test)]
                if saved.is_ok() {
                    owner.after_commit();
                }
                // Publication has really settled, even if the form's answer
                // went out long ago: whoever shows its status reads it again.
                owner.0.invalidate(worker.invalidated());
                saved.map_err(|error| Failure {
                    // Nothing was written, and the form is still current.
                    retry: match &changed {
                        None => matches!(error, secret_vault::Error::Store(_)),
                        Some(stale) => *stale == Stale::Busy,
                    },
                    message: changed.map_or_else(|| error.to_string(), String::from),
                })
            })
            .await;
        match saved {
            Ok(Ok(())) => self.succeed(&session, identity),
            Ok(Err(Failure { message, retry })) => {
                let mut gate = session.phase()?;
                if retry && gate.phase == Phase::Submitting {
                    session.set(&mut gate, Phase::Editing);
                } else {
                    drop(gate);
                    self.fail(&session, &message);
                }
                Err(message)
            }
            Err(error) => {
                self.fail(&session, &error);
                Err(error)
            }
        }
    }
    /// The save really ended. Under the gates, either it is still the current
    /// form and its answer is saved, or something changed and it is refused;
    /// either way it stops being current at once. Its worker already asked
    /// the main view to read the slot again.
    fn succeed(&self, session: &Arc<Session>, identity: &IdentityHost) -> Result<(), String> {
        let (done, saved) = {
            let gate = &mut session.phase()?;
            if gate.phase != Phase::Committed {
                return Err(GONE.into());
            }
            let mut state = self.0.state()?;
            let current = state
                .current
                .as_ref()
                .is_some_and(|c| Arc::ptr_eq(c, session));
            let saved = current
                && !state.stopped
                && state.paused == 0
                && state.page == session.page
                && self.owns(session, identity).is_ok();
            if current {
                state.current = None;
            }
            (gate.done.take(), saved)
        };
        session.close_view();
        if saved {
            answer(done, Ok(EntryOutcome::Saved));
            Ok(())
        } else {
            answer(done, Err(CHANGED.into()));
            Err(CHANGED.into())
        }
    }
    /// Publish under the session's gate, only while it is still the current
    /// form of the current page and identity.
    fn commit(
        &self,
        session: &Arc<Session>,
        identity: &IdentityHost,
        publish: &mut dyn FnMut() -> secret_vault::Result<()>,
    ) -> secret_vault::Result<()> {
        let Ok(mut gate) = session.phase() else {
            return Err(secret_vault::Error::Closed);
        };
        if gate.phase != Phase::Submitting
            || !self.is_current(session)
            || self.owns(session, identity).is_err()
            || self.0.signal.check().is_err()
        {
            return Err(secret_vault::Error::Closed);
        }
        publish()?;
        session.set(&mut gate, Phase::Committed);
        Ok(())
    }

    /// Close the form without saving; a save already written stays saved.
    /// A form whose context never loaded has no token, yet its own webview
    /// on its own document may still close it: that only ends this form.
    pub(crate) fn cancel(
        &self,
        identity: &IdentityHost,
        label: &str,
        document: bool,
        token: Option<&str>,
    ) -> Result<(), String> {
        let session = self.caller(label, document)?;
        if token.is_some_and(|token| token != session.token) {
            return Err(GONE.into());
        }
        self.close_by_user(&session, identity);
        Ok(())
    }

    /// Remove the slot's saved credential.
    pub(crate) async fn clear(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        id: String,
        revision: String,
        slot: String,
    ) -> Result<(), String> {
        let (viewer, page) = self.admit(identity)?;
        self.retire(Retire::Plugin(&id));
        let (vault, profile) = self.vault()?;
        let (owner, identity) = (self.clone(), identity.clone());
        self.run(move || {
            let target = manager.credential_target(&id, &revision, &slot, &viewer)?;
            let mut changed = None;
            let mut begun = false;
            let cleared = vault
                .clear_checked(
                    &viewer,
                    &profile,
                    &target.id,
                    &target.slot.id,
                    &mut |publish| {
                        if let Err(error) = manager.credential_current(&target, &viewer) {
                            changed = Some(error.into());
                            return Err(secret_vault::Error::Closed);
                        }
                        // The state lock orders this against a new main document.
                        let _state = match owner.current_locked(page, &viewer, &identity) {
                            Ok(state) => state,
                            Err(error) => {
                                changed = Some(error);
                                return Err(secret_vault::Error::Closed);
                            }
                        };
                        begun = true;
                        publish()
                    },
                )
                .map_err(|error| changed.unwrap_or_else(|| error.to_string()));
            #[cfg(test)]
            if cleared.is_ok() {
                owner.after_commit();
            }
            // However it ended once it may have changed the row, and whoever
            // still waits for it. A success with no row to remove changed
            // nothing, but a view may still show it saved.
            if begun || cleared.is_ok() {
                owner.0.invalidate(slot_invalidated(&viewer, &target));
            }
            cleared
        })
        .await?
    }

    /// Delete this identity's saved plugin credentials in this build, across
    /// its profiles, only while `expected` is that identity. Other
    /// identities' are untouched.
    pub(crate) async fn reset(
        &self,
        identity: &IdentityHost,
        expected: &str,
    ) -> Result<(), String> {
        let (viewer, page) = self.admit(identity)?;
        if viewer != expected {
            return Err(GONE_IDENTITY.into());
        }
        let (vault, _) = self.vault()?;
        self.retire(Retire::All);
        self.drain().await;
        let (owner, identity) = (self.clone(), identity.clone());
        self.run(move || {
            let mut refused = None;
            let mut begun = false;
            // Checked right before the item is deleted; nothing is held
            // across the deletion itself.
            let reset = vault.reset_checked(&viewer, &mut || {
                if let Err(error) = owner.current_locked(page, &viewer, &identity) {
                    refused = Some(error);
                    return Err(secret_vault::Error::Closed);
                }
                begun = true;
                Ok(())
            });
            #[cfg(test)]
            if reset.is_ok() {
                owner.after_commit();
            }
            if begun || reset.is_ok() {
                owner.0.invalidate(Invalidated::Viewer { viewer });
            }
            match (reset, refused) {
                (Ok(()), _) => Ok(()),
                (Err(_), Some(refused)) => Err(refused),
                (Err(_), None) if begun => Err(RESET_UNFINISHED.into()),
                (Err(error), None) => Err(error.to_string()),
            }
        })
        .await?
    }

    fn admit(&self, identity: &IdentityHost) -> Result<(String, u64), String> {
        self.0.signal.check()?;
        let page = {
            let state = self.0.state()?;
            if state.stopped || state.paused > 0 {
                return Err(STOPPED.into());
            }
            state.page
        };
        Ok((self.viewer(identity)?, page))
    }
    fn viewer(&self, identity: &IdentityHost) -> Result<String, String> {
        identity.current_viewer()?.ok_or_else(|| NO_IDENTITY.into())
    }
    /// Admission is open, `page` is the main document and `viewer` the
    /// identity; holding the result orders work against retirement.
    fn current_locked(
        &self,
        page: u64,
        viewer: &str,
        identity: &IdentityHost,
    ) -> Result<MutexGuard<'_, State>, String> {
        self.0.signal.check()?;
        let state = self.0.state()?;
        if state.stopped || state.paused > 0 {
            return Err(STOPPED.into());
        }
        if state.page != page {
            return Err(RELOADED.into());
        }
        self.owns_viewer(viewer, identity)?;
        Ok(state)
    }
    fn current_for(&self, page: u64, viewer: &str, identity: &IdentityHost) -> Result<(), String> {
        self.current_locked(page, viewer, identity).map(drop)
    }
    /// The session is current for this page and admission is open.
    fn is_current(&self, session: &Arc<Session>) -> bool {
        let Ok(state) = self.0.state() else {
            return false;
        };
        !state.stopped
            && state.paused == 0
            && state.page == session.page
            && state
                .current
                .as_ref()
                .is_some_and(|c| Arc::ptr_eq(c, session))
    }
    /// The identity that opened the form is still the current one.
    fn owns(&self, session: &Session, identity: &IdentityHost) -> Result<(), String> {
        self.owns_viewer(&session.viewer, identity)
    }
    fn owns_viewer(&self, viewer: &str, identity: &IdentityHost) -> Result<(), String> {
        match identity.current_viewer() {
            Ok(Some(current)) if current == viewer => Ok(()),
            _ => Err(GONE.into()),
        }
    }
    fn by_label(&self, label: &str) -> Option<Arc<Session>> {
        self.0
            .state()
            .ok()?
            .current
            .as_ref()
            .filter(|session| session.label == label)
            .cloned()
    }
    /// The current session, if the caller is its own webview on its document.
    fn caller(&self, label: &str, document: bool) -> Result<Arc<Session>, String> {
        let session = self.by_label(label).filter(|_| document).ok_or(GONE)?;
        if self.is_current(&session) {
            Ok(session)
        } else {
            Err(GONE.into())
        }
    }
    fn vault(&self) -> Result<(Arc<Vault>, secret_vault::Profile), String> {
        self.0
            .custody
            .as_ref()
            .map(|(vault, profile)| (vault.clone(), profile.clone()))
            .map_err(Clone::clone)
    }
    fn permit(&self) -> Result<Permit, String> {
        self.0
            .workers
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |running| {
                (running < WORKERS).then_some(running + 1)
            })
            .map_err(|_| BUSY.to_owned())?;
        Ok(Permit(self.0.clone()))
    }
    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, String> {
        let permit = self.permit()?;
        self.spawn(permit, work).await
    }
    /// Run `work` on a blocking thread that owns `permit`. Past the deadline
    /// the caller gets a fixed answer; the worker keeps everything it holds.
    async fn spawn<T: Send + 'static>(
        &self,
        permit: Permit,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, String> {
        let task = tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            work()
        });
        match tokio::time::timeout(self.0.deadline, task).await {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(_)) => Err(FAILED.into()),
            Err(_) => Err(LATE.into()),
        }
    }
}
impl Owner {
    fn state(&self) -> Result<MutexGuard<'_, State>, String> {
        self.signal.lock(&self.state)
    }
    /// Never under a session's gate or the state lock.
    fn invalidate(&self, notice: Invalidated) {
        if let Some(notify) = self.notify.get() {
            notify(notice);
        }
    }
}

fn slot_invalidated(viewer: &str, target: &CredentialTarget) -> Invalidated {
    Invalidated::Slot {
        viewer: viewer.to_owned(),
        id: target.id.clone(),
        revision: target.revision.clone(),
        slot: target.slot.id.clone(),
    }
}

/// A failed save, and whether the same form may try again.
struct Failure {
    message: String,
    retry: bool,
}

fn token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| UNAVAILABLE.to_owned())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Whether `url` is the built entry document, exactly.
pub(crate) fn is_document(url: &url::Url) -> bool {
    let local = if cfg!(windows) {
        // No window here opts in to Tauri's HTTPS scheme.
        url.scheme() == "http" && url.host_str() == Some("tauri.localhost")
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    };
    local
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == DOCUMENT
        && url.query().is_none()
        && url.fragment().is_none()
}

pub(crate) fn is_entry(label: &str) -> bool {
    label.starts_with(LABEL_PREFIX)
}

fn require_main<R: Runtime>(webview: &Webview<R>) -> Result<(), String> {
    if webview.label() == "main" {
        Ok(())
    } else {
        Err("Saved plugin credentials are managed from Buzz's main window".into())
    }
}
fn document<R: Runtime>(webview: &Webview<R>) -> bool {
    webview.url().is_ok_and(|url| is_document(&url))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri passes each IPC field as an argument.
pub(crate) async fn plugin_host_secret_status<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    slot: String,
    viewer: Option<String>,
) -> Result<SlotState, String> {
    require_main(&webview)?;
    let manager = manager.0.clone()?;
    secrets
        .status(manager, &identity, id, revision, slot, viewer)
        .await
}

/// Shows the form for the target, then answers once it is saved or
/// cancelled. A form already open for it is only focused, answering null:
/// its own opener keeps its answer.
#[tauri::command]
pub(crate) async fn plugin_host_secret_open_entry<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    slot: String,
) -> Result<Option<EntryOutcome>, String> {
    require_main(&webview)?;
    let manager = manager.0.clone()?;
    let app = webview.app_handle();
    let (done, answer) = tokio::sync::oneshot::channel();
    match secrets
        .open(manager, &identity, id, revision, slot, Some(done))
        .await?
    {
        Opened::Existing(label) => focus(app, &label).map(|()| None),
        Opened::New(session) => secrets
            .answer(&session, show(app, &secrets, &session), answer)
            .await
            .map(Some),
    }
}

fn focus<R: Runtime>(app: &tauri::AppHandle<R>, label: &str) -> Result<(), String> {
    let window = app.get_webview_window(label).ok_or(FORM_OPEN)?;
    let _ = window.set_focus();
    Ok(())
}

/// Builds, verifies and shows a new form. One that can't be shown is
/// retired, which refuses its answer.
async fn show<R: Runtime>(
    app: &tauri::AppHandle<R>,
    secrets: &HostSecrets,
    session: &Arc<Session>,
) -> Result<(), String> {
    let window = match build_window(app, session) {
        Ok(window) => window,
        Err(error) => {
            secrets.fail(session, &error);
            return Err(error);
        }
    };
    let closing = window.clone();
    let main = app.get_webview_window("main");
    secrets.on_close(session, move || {
        let _ = closing.destroy();
        if let Some(main) = main.filter(|main| main.is_visible().unwrap_or(false)) {
            let _ = main.set_focus();
        }
    });
    secrets.ready(session, private(&window).await)?;
    if window.show().is_err() {
        secrets.fail(session, GONE);
        return Err(GONE.into());
    }
    let _ = window.set_focus();
    Ok(())
}

fn build_window<R: Runtime>(
    app: &tauri::AppHandle<R>,
    session: &Session,
) -> Result<tauri::WebviewWindow<R>, String> {
    WebviewWindowBuilder::new(
        app,
        session.label(),
        WebviewUrl::App("secret-entry.html".into()),
    )
    .title("Save credential — Buzz")
    .inner_size(440.0, 460.0)
    .resizable(false)
    .center()
    .visible(false)
    .incognito(true)
    // Best effort: where the platform supports it, other apps can't capture
    // the window and the webview doesn't offer stored form data.
    .content_protected(true)
    .general_autofill_enabled(false)
    .devtools(false)
    .disable_drag_drop_handler()
    .on_navigation(is_document)
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .on_download(|_, _| false)
    .on_web_resource_request(|request, response| entry_response(request.uri().path(), response))
    .build()
    .map_err(|_| "Couldn't open the credential form".to_owned())
}

/// The entry document gets its own restrictive policy in place of the app's.
/// Tauri serves index.html for a missing asset, so a build without the entry
/// document serves nothing rather than the main app under the entry label.
pub(crate) fn entry_response(
    path: &str,
    response: &mut tauri::http::Response<std::borrow::Cow<'static, [u8]>>,
) {
    if path != DOCUMENT {
        return;
    }
    response.headers_mut().insert(
        tauri::http::header::CONTENT_SECURITY_POLICY,
        tauri::http::HeaderValue::from_static(ENTRY_POLICY.trim()),
    );
    let marker = br#"name="buzz-document" content="secret-entry""#;
    if !response
        .body()
        .windows(marker.len())
        .any(|window| window == marker)
    {
        *response.status_mut() = tauri::http::StatusCode::NOT_FOUND;
        *response.body_mut() = std::borrow::Cow::Borrowed(&[]);
    }
}

/// Wry honors a private profile on WebView2 101.0.1210.39 and later, and
/// silently ignores it before; check rather than trust the request.
#[cfg(windows)]
async fn private<R: Runtime>(window: &tauri::WebviewWindow<R>) -> bool {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let probed = window.with_webview(move |webview| {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_13;
        use windows_core::Interface;
        let private = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.cast::<ICoreWebView2_13>())
                .and_then(|core| core.Profile())
                .and_then(|profile| {
                    let mut private = windows_core::BOOL::default();
                    profile.IsInPrivateModeEnabled(&mut private)?;
                    Ok(private.as_bool())
                })
        };
        let _ = sender.send(private.unwrap_or(false));
    });
    probed.is_ok() && receiver.await.unwrap_or(false)
}
/// WKWebView and WebKitGTK give an incognito webview its own
/// non-persistent store.
#[cfg(not(windows))]
async fn private<R: Runtime>(_window: &tauri::WebviewWindow<R>) -> bool {
    true
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_clear<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    slot: String,
) -> Result<(), String> {
    require_main(&webview)?;
    let manager = manager.0.clone()?;
    secrets.clear(manager, &identity, id, revision, slot).await
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_reset<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    identity: tauri::State<'_, IdentityHost>,
    viewer: String,
) -> Result<(), String> {
    require_main(&webview)?;
    secrets.reset(&identity, &viewer).await
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_entry_context<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    identity: tauri::State<'_, IdentityHost>,
) -> Result<Context, String> {
    secrets
        .context(&identity, webview.label(), document(&webview))
        .await
}

/// The value arrives as the raw body, never JSON, with its form's token in a
/// header.
#[tauri::command]
pub(crate) async fn plugin_host_secret_submit<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let (token, value) = submitted(request.body(), request.headers())?;
    let manager = manager.0.clone()?;
    secrets
        .submit(
            manager,
            &identity,
            webview.label(),
            document(&webview),
            token,
            value,
        )
        .await
}

/// A submission's token and value, checked where it arrived. Only a valid
/// value is copied, once, into memory this process clears. The webview's and
/// the IPC layer's own copies of the body are freed without being cleared.
fn submitted<'a>(
    body: &tauri::ipc::InvokeBody,
    headers: &'a tauri::http::HeaderMap,
) -> Result<(&'a str, Zeroizing<Vec<u8>>), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = body else {
        return Err(RAW.into());
    };
    let token = headers
        .get(TOKEN_HEADER)
        .and_then(|token| token.to_str().ok())
        .filter(|token| token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or(GONE)?;
    if !secret_vault::valid_value(bytes) {
        return Err(VALUE.into());
    }
    Ok((token, Zeroizing::new(bytes.clone())))
}

#[tauri::command]
pub(crate) fn plugin_host_secret_cancel<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    identity: tauri::State<'_, IdentityHost>,
    token: Option<String>,
) -> Result<(), String> {
    secrets.cancel(
        &identity,
        webview.label(),
        document(&webview),
        token.as_deref(),
    )
}
