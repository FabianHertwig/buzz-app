import type { Context } from "@deepseek-ai/cordis";
import {
  createNavigationController,
  NAVIGATION_ABORTED,
  type Navigation,
  type OpenAttempt,
  type OpenResult,
  type NavigationFocus,
  type NavigationOpenOptions,
} from "./controller";
import { createBrowserHistory } from "./browser-history";
import { createMemoryHistory, type NavigationEntry } from "./history";
import {
  coversWorkspace,
  targetKey,
  withoutJoin,
  type JsonValue,
  type OpenTarget,
} from "./targets";
import type { RelayData, RelaySnapshot } from "../relay/service";

export type PageReloadHandler = () => boolean;

export type PageNavigation = Readonly<{
  entryId: string;
  /** This opening of the visit. Opening the shown visit again gets a new ID; a
   * session rebinding the same opening keeps it. */
  openingId: string;
  target: OpenTarget;
  signal: AbortSignal;
  /** Suppress destination autofocus when the opening control retains focus. */
  focus?: NavigationFocus;
  /** The person has clicked or pressed a key since this opening began, so
   * focus is theirs: a request made once its target is ready leaves it. */
  interrupted?: boolean;
  /** Back/Forward returned to this visit. A consumer that kept its state may
   * restore it rather than replay the visit's opening. */
  traversal?: true;
  /** This visit's state under a consumer's key, kept for Back/Forward until
   * the shared store evicts it. */
  position(key: string): JsonValue | undefined;
  /** Usable after this presentation is revoked, so leaving can record it.
   * Every visit and consumer shares one store that keeps the latest 100
   * entries, so use few keys and small values: never drafts, message bodies,
   * credentials or authorization. */
  savePosition(key: string, value: JsonValue): void;
  /** Bind a domain subtree to the exact connection it renders, without another visit. */
  forSession(relay: RelayData, connection: RelaySnapshot): PageNavigation;
  /** Resolve the pending visit's default destination without replacing its caller. */
  resolve(target: OpenTarget): boolean;
  /** While registered, `passes` says whether this visit holds nothing to come
   * back to; then the next page opened from it takes its place in history.
   * Returns the unregister function. */
  passThrough(passes: () => boolean): () => void;
  /** Handle an explicit Reload Buzz request while this page is the visible,
   * uncovered surface. Return `true` synchronously to consume the reload;
   * returning `false` (or throwing) falls back to ordinary community reload.
   * Handlers on the active presentation run newest-first until one returns
   * `true`. Automatically unregistered when this presentation is revoked or
   * disposed. Returns an idempotent unregister function. */
  onReload?(handler: PageReloadHandler): () => void;
  complete(
    result: Extract<OpenResult, { status: "opened" | "failed" }>,
  ): boolean;
}>;
type MessageLinkOffer = (
  threadRootId: string,
  stillVerified: () => boolean,
  signal: AbortSignal,
) => Promise<void>;
type OfferSource = {
  available(): boolean;
  remaining(): number;
  projectInline(target: OpenTarget): boolean;
  inlineFallback?: OpenTarget;
  run: MessageLinkOffer;
};
const messageLinkOffers = new WeakMap<PageNavigation, OfferSource>();
/** Only the bundled conversation readers receive a session-bound offer. */
export function messageLinkOffer(request: PageNavigation | undefined) {
  return request && messageLinkOffers.get(request);
}
declare module "@deepseek-ai/cordis" {
  interface Context {
    navigation: Navigation;
  }
}
export function provideNavigation(
  ctx: Context,
  host = typeof window === "undefined" ? undefined : window,
) {
  const navigationHost = createNavigationHost(
    createNavigationController(
      host ? createBrowserHistory(host) : createMemoryHistory(),
    ),
    host,
  );
  // Opens from anywhere go to the focused pane when one claims them; the
  // app shell keeps the unrouted controller for its own history.
  ctx.provide("navigation", routeToFocusedPane(navigationHost.navigation));
  ctx.effect(() => () => navigationHost.dispose());
  return navigationHost;
}

/** Opens a pane other than the main view claims, while it is focused. */
export type PaneRoute = (
  target: OpenTarget,
  options?: NavigationOpenOptions,
) => Promise<OpenResult> | undefined;
let paneRoute: PaneRoute | undefined;
/** The layout's focused pane routes opens to itself; undefined restores the
 * main view. Returns a release that only clears its own route. */
export function claimPaneRoute(route: PaneRoute) {
  paneRoute = route;
  return () => {
    if (paneRoute === route) paneRoute = undefined;
  };
}
/** Open `target` in the focused pane when one other than the main view
 * claims opens; false leaves it to the caller. */
export function openInFocusedPane(target: OpenTarget) {
  return paneRoute?.(target) !== undefined;
}
function routeToFocusedPane(navigation: Navigation): Navigation {
  return Object.freeze({
    ...navigation,
    open: (target: OpenTarget, options?: NavigationOpenOptions) =>
      paneRoute?.(target, options) ?? navigation.open(target, options),
  });
}

/** One navigation host: the main view's, or an extra pane's own. */
export function createNavigationHost(
  controller: ReturnType<typeof createNavigationController>,
  host: Window | undefined,
) {
  // Input marks the opening then current. An opening a click or key starts
  // begins after it, so only later input interrupts that one. Resolving an
  // opening's target keeps its ID, and so the mark.
  let interrupted: string | undefined;
  const interact = () => {
    interrupted = controller.navigation.snapshot().attempt.id;
  };
  const inputs = ["pointerdown", "keydown"] as const;
  for (const type of inputs)
    host?.document.addEventListener(type, interact, true);
  const positions = new Map<string, JsonValue>();
  type ReloadRegistration = {
    invoke(): boolean;
  };
  const reloadHandlers: ReloadRegistration[] = [];
  let reloading = false;
  function dispose() {
    for (const type of inputs)
      host?.document.removeEventListener(type, interact, true);
    controller.dispose();
    positions.clear();
    reloadHandlers.length = 0;
  }
  const position = (id: string) => positions.get(id);
  function savePosition(id: string, value: JsonValue) {
    positions.delete(id);
    positions.set(id, value);
    while (positions.size > 100) {
      const first = positions.keys().next().value;
      if (first) positions.delete(first);
    }
  }
  return {
    ...controller,
    dispose,
    position,
    savePosition,
    /** Host-only: let the currently visible page handle an explicit Reload. */
    reload() {
      if (reloading) return false;
      reloading = true;
      try {
        for (const entry of [...reloadHandlers].reverse()) {
          if (entry.invoke()) return true;
        }
        return false;
      } finally {
        reloading = false;
      }
    },
    request(
      attempt: OpenAttempt,
      owner: PresentationOwner,
      retainWhileCovered = false,
      messageLink?: OfferSource,
    ) {
      let active = attempt;
      let suspended = false;
      let resolution: OpenTarget | undefined;
      let completion:
        | Extract<OpenResult, { status: "opened" | "failed" }>
        | undefined;
      const retainedSignal = retainWhileCovered
        ? new AbortController().signal
        : attempt.signal;
      const visit = (key: string) => JSON.stringify([attempt.entry.id, key]);
      const canReload = withoutJoin(attempt.entry.target).kind !== "settings";
      // Another visit covers this view: Settings or a join dialog over a page,
      // a join dialog over Settings. A join presented with its own view, as
      // after reload, covers nothing.
      const covered = (entry: NavigationEntry) =>
        entry.id !== attempt.entry.id &&
        (attempt.entry.target.kind === "settings"
          ? entry.target.join !== undefined
          : coversWorkspace(entry.target));
      const sameVisit = (next: OpenAttempt) =>
        next.entry.id === attempt.entry.id &&
        targetKey(next.entry.target) === targetKey(attempt.entry.target);
      const current = () => {
        const state = controller.navigation.snapshot();
        return (
          !state.ingress && state.attempt === active && !active.signal.aborted
        );
      };
      const presentation = bindPresentation(
        {
          entryId: attempt.entry.id,
          openingId: attempt.id,
          // Presenters see the visit beneath a join dialog, never the dialog.
          target: withoutJoin(attempt.entry.target),
          signal: retainedSignal,
          ...(attempt.traversal && { traversal: attempt.traversal }),
          get focus() {
            return active === attempt
              ? (attempt.focus ?? "content")
              : "preserve";
          },
          get interrupted() {
            return interrupted === attempt.id;
          },
          position: (key) => position(visit(key)),
          savePosition: (key, value) => savePosition(visit(key), value),
          passThrough: (passes) =>
            controller.passThrough(attempt.entry.id, passes),
          ...(canReload
            ? {
                onReload(handler: PageReloadHandler) {
                  if (typeof handler !== "function") return () => {};
                  let registered = true;
                  const entry: ReloadRegistration = {
                    invoke() {
                      if (!registered || !current()) return false;
                      try {
                        return handler() === true;
                      } catch (error) {
                        console.error("Page reload handler failed", error);
                        return false;
                      }
                    },
                  };
                  reloadHandlers.push(entry);
                  return () => {
                    if (!registered) return;
                    registered = false;
                    const index = reloadHandlers.indexOf(entry);
                    if (index !== -1) reloadHandlers.splice(index, 1);
                  };
                },
              }
            : {}),
          resolve: (target) => {
            if (
              retainWhileCovered &&
              covered(controller.navigation.snapshot().entry)
            ) {
              resolution = target;
              return false;
            }
            return current() && controller.resolve(active, target);
          },
          complete: (result) => {
            const state = controller.navigation.snapshot();
            if (retainWhileCovered && covered(state.entry)) {
              completion = result;
              return false;
            }
            const accepted =
              current() &&
              controller.complete(active, result, messageLink?.inlineFallback);
            if (accepted) completion = result;
            return accepted;
          },
        },
        {
          valid: () => {
            if (!owner.valid()) return false;
            if (current()) return true;
            const state = controller.navigation.snapshot();
            if (retainWhileCovered && !state.ingress && covered(state.entry)) {
              suspended = true;
              return true;
            }
            return (
              retainWhileCovered &&
              suspended &&
              !state.ingress &&
              sameVisit(state.attempt) &&
              !state.attempt.signal.aborted
            );
          },
          subscribe(listener) {
            const stopOwner = owner.subscribe(listener);
            const stopAttempt = controller.navigation.subscribe(listener);
            return () => {
              stopOwner();
              stopAttempt();
            };
          },
        },
        messageLink,
      );
      return {
        ...presentation,
        /** Resume only the original visit; retained content cannot acknowledge Settings. */
        resume(next: OpenAttempt) {
          if (
            !retainWhileCovered ||
            !suspended ||
            presentation.request.signal.aborted ||
            !sameVisit(next) ||
            next !== controller.navigation.snapshot().attempt ||
            next.signal.aborted ||
            !owner.valid()
          )
            return false;
          active = next;
          suspended = false;
          if (resolution) controller.resolve(active, resolution);
          else if (completion) controller.complete(active, completion);
          return true;
        },
      };
    },
  };
}

/** Presentation authority is narrower than the pending visit's lifetime. */
export type PresentationOwner = {
  valid(): boolean;
  subscribe(listener: () => void): () => void;
};
function bindPresentation(
  parent: Omit<PageNavigation, "forSession">,
  owner: PresentationOwner,
  messageLink?: OfferSource,
) {
  const lifetime = new AbortController();
  const sessions = new WeakMap<
    RelayData,
    WeakMap<RelaySnapshot, PageNavigation>
  >();
  let stop = () => {};
  function dispose() {
    if (lifetime.signal.aborted) return;
    // Commit revocation before invoking abort listeners or other external code.
    lifetime.abort(parent.signal.reason ?? NAVIGATION_ABORTED);
    stop();
    parent.signal.removeEventListener("abort", dispose);
  }
  const valid = () => {
    if (lifetime.signal.aborted) return false;
    if (parent.signal.aborted || !owner.valid()) {
      dispose();
      return false;
    }
    return true;
  };
  const request: PageNavigation = Object.freeze({
    entryId: parent.entryId,
    openingId: parent.openingId,
    target: parent.target,
    signal: lifetime.signal,
    ...(parent.traversal && { traversal: parent.traversal }),
    get focus() {
      return parent.focus ?? "content";
    },
    get interrupted() {
      return parent.interrupted === true;
    },
    position: parent.position,
    savePosition: parent.savePosition,
    resolve: (target) => valid() && parent.resolve(target),
    complete: (result) => valid() && parent.complete(result),
    passThrough: (passes) => parent.passThrough(passes),
    ...(parent.onReload
      ? {
          onReload(handler: PageReloadHandler) {
            if (typeof handler !== "function" || !valid()) return () => {};
            let registered = true;
            const stopParent = parent.onReload?.(() => {
              if (!registered || !valid()) return false;
              return handler();
            });
            if (!stopParent) return () => {};
            const unregister = () => {
              if (!registered) return;
              registered = false;
              lifetime.signal.removeEventListener("abort", unregister);
              stopParent();
            };
            lifetime.signal.addEventListener("abort", unregister, {
              once: true,
            });
            if (!valid()) {
              unregister();
              return () => {};
            }
            return unregister;
          },
        }
      : {}),
    forSession(relay, connection) {
      let connections = sessions.get(relay);
      if (!connections) {
        connections = new WeakMap();
        sessions.set(relay, connections);
      }
      const existing = connections.get(connection);
      if (existing && !existing.signal.aborted) return existing;
      const bound = bindPresentation(request, {
        valid: () => {
          const current = relay.snapshot();
          return (
            current.session === connection.session &&
            current.generation === connection.generation &&
            current.scope === connection.scope &&
            current.status === connection.status
          );
        },
        subscribe: relay.subscribe,
      });
      if (messageLink)
        messageLinkOffers.set(bound.request, {
          available: messageLink.available,
          remaining: messageLink.remaining,
          projectInline: (target) =>
            !bound.request.signal.aborted && messageLink.projectInline(target),
          run: (root, verified, signal) =>
            messageLink.run(
              root,
              verified,
              AbortSignal.any([bound.request.signal, signal]),
            ),
        });
      connections.set(connection, bound.request);
      return bound.request;
    },
  });
  parent.signal.addEventListener("abort", dispose, { once: true });
  stop = owner.subscribe(() => {
    valid();
  });
  // Registration/session can already be obsolete before React commits the new tree.
  if (!valid()) stop();
  return { request, dispose };
}
