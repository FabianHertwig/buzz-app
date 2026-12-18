// A Buzz message link without a community (`buzz://message?channel=&id=`,
// `buzz://channel/<id>/<message>`) binds to the selected community. When the
// viewer has joined others, the linked message may live in one of them. This
// module finds where, reading only communities whose own session already
// lists the channel, and only after the selected one has missed. It never
// connects a community.
import { communityDestination } from "../communities/destination";
import { communityAddress, communityName } from "../communities/names";
import type { ClientSnapshot, Membership } from "../communities/service";
import { linkedMessage } from "../conversation/linked-message";
import { BACKGROUND_UNREAD_LIMIT } from "../notifications/community-unread";
import type { RelaySnapshot } from "../relay/service";
import type { RelaySession } from "../relay/session";
import { threadFailure } from "../relay/threads";
import { buzzLinkTarget, parseBuzzLink } from "./buzz-links";
import {
  movedOn,
  type Navigation,
  type OpenAttempt,
  type OpenResult,
} from "./controller";
import type { NavigationScope, OpenTarget } from "./targets";

/** What one community said about the linked message. `incomplete` is any
 * answer short of a verified one: a failed or timed-out read, or a session or
 * channel list that wasn't ready in time. */
export type LinkAnswer = "found" | "absent" | "incomplete";

export type LinkCommunities = Readonly<{
  snapshot(): Pick<ClientSnapshot, "viewer" | "memberships">;
  /** Never connects or promotes a session. */
  retained(scope: NavigationScope): RelaySnapshot | undefined;
  subscribeHeld(listener: () => void): () => void;
  /** Whether a badge-only session could open for this community now. */
  badgeRoom?(id: string): boolean;
}>;

type Link = Readonly<{ channelId: string; messageId: string }>;

export type LinkLookup = Readonly<{
  here: LinkAnswer;
  /** Other joined communities verified to hold the message, as origins. */
  found: readonly string[];
  /** Other joined communities without a verified answer, as origins. */
  unchecked: readonly string[];
  /** Of those, the ones asking again can't reach until the viewer opens
   * them: no session is held for them, or they refused this account. */
  unheld: readonly string[];
  /** Communities whose sign-in ended, this one first when it did: of the
   * others, only unchecked ones. */
  signIn: readonly string[];
  /** Of the unchecked, the ones a held, usable session could still answer
   * for: a read that began and didn't answer, or a roster or read the
   * deadline overtook. They may hold the message. */
  unanswered?: readonly string[];
}>;

const scopeOf = (viewer: string, id: string): NavigationScope => ({
  viewer,
  communityOrigin: communityDestination(id).url,
});

const usable = (relay: RelaySnapshot | undefined) =>
  relay?.status === "ready" && !relay.cached && !relay.restoring
    ? relay.session
    : undefined;

/** What a community's session says about the linked channel without reading
 * the relay: it lists it, verifiably doesn't, may yet, can't say, or holds a
 * finished roster too short to say (`unconfirmed`), so only looking the
 * channel up can. */
function listing(
  relay: RelaySnapshot | undefined,
  channelId: string,
):
  | "listed"
  | "unlisted"
  | "unconfirmed"
  | "waiting"
  | "unreachable"
  | "refused" {
  if (!relay) return "waiting";
  // A refused session is never read; it says nothing about the channel.
  if (relay.denied) return "refused";
  const session = usable(relay);
  if (!session)
    return relay.status === "error" || relay.status === "disconnected"
      ? "unreachable"
      : "waiting";
  const list = session.channels.list();
  if (list.status === "idle" || list.status === "loading") return "waiting";
  if (list.status !== "ready") return "unreachable";
  const channel =
    session.channels.get?.(channelId) ??
    list.channels.find((item) => item.id === channelId);
  // A restored row isn't readable until the live roster confirms it, and
  // only a complete roster read proves the channel's omission.
  if (channel) return channel.cached ? "waiting" : "listed";
  if (list.coverage !== "partial" && list.rosterAsOf !== undefined)
    return "unlisted";
  // A roster read still paging may list it yet; a capped or failed one won't.
  const roster = session.live?.snapshot().roster.state;
  return roster === undefined || roster === "idle" || roster === "pending"
    ? "waiting"
    : "unconfirmed";
}

/** One exact read of the linked message, under the session's own access
 * checks. Only a reconciled message in the linked channel counts as found,
 * and only the relay's verdict counts as absent: a read that stopped on an
 * error is incomplete. */
export function readLinkedMessage(
  session: RelaySession,
  link: Link,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<LinkAnswer> {
  let view: ReturnType<RelaySession["thread"]>;
  try {
    view = session.thread(link.channelId, link.messageId, {
      exact: true,
      priority: "background",
    });
  } catch {
    return Promise.resolve("incomplete");
  }
  return new Promise((resolve) => {
    let done = false;
    const settle = (answer: LinkAnswer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop();
      signal.removeEventListener("abort", aborted);
      view.dispose();
      resolve(answer);
    };
    const check = () => {
      const snapshot = view.snapshot();
      const { message, ready, stopped } = linkedMessage(
        snapshot,
        link.messageId,
      );
      if (ready && message)
        return settle(
          message.channelId === link.channelId ? "found" : "absent",
        );
      const failure = threadFailure(snapshot, false);
      if (failure === "not-found") return settle("absent");
      if (failure || stopped) settle("incomplete");
    };
    const aborted = () => settle("incomplete");
    const timer = setTimeout(aborted, timeoutMs);
    const stop = view.subscribe(check);
    signal.addEventListener("abort", aborted);
    void view.refresh().catch(() => {});
    check();
  });
}

/** A joined community without a held session among those background unread
 * starts; it is about to start only while a badge has room for it. */
const starting = (index: number) => index < BACKGROUND_UNREAD_LIMIT;

/** Whether another joined community may hold the link's channel: one whose
 * session doesn't verifiably leave it out. A community with no session, or
 * one that can't be reached, may; only a lookup can say what it lacks. */
export function mayBeElsewhere(
  communities: LinkCommunities,
  scope: NavigationScope,
  link: Pick<Link, "channelId">,
) {
  const { viewer, memberships } = communities.snapshot();
  if (!viewer || viewer !== scope.viewer) return false;
  return memberships.some((membership) => {
    const other = scopeOf(viewer, membership.id);
    return (
      other.communityOrigin !== scope.communityOrigin &&
      listing(communities.retained(other), link.channelId) !== "unlisted"
    );
  });
}

/** Whether a link bound to `scope` needs a lookup before it opens. It doesn't
 * when the message is already in the local timeline, or when no other joined
 * community may hold its channel. */
export function needsLookup(
  communities: LinkCommunities,
  scope: NavigationScope,
  link: Link,
) {
  const window = usable(communities.retained(scope))?.channels.window(
    link.channelId,
  );
  const shown =
    window?.status === "ready" &&
    window.freshness !== "cached" &&
    window.rows.some((row) => row.id === link.messageId);
  return !shown && mayBeElsewhere(communities, scope, link);
}

/** Asks the community in `scope` first, looking its channel up when its roster
 * omits it. Only once it has missed, or couldn't answer, does it read other
 * joined communities, and only those whose own list holds the channel.
 * Sessions still starting are waited for until `waitMs`; whatever is
 * unsettled then is unchecked. */
export function lookUpLink(
  communities: LinkCommunities,
  scope: NavigationScope,
  link: Link,
  signal: AbortSignal,
  { waitMs = 10_000, readMs = 5_000 } = {},
): Promise<LinkLookup> {
  return new Promise((resolve) => {
    const answers = new Map<string, LinkAnswer | "reading">();
    const watched = new Map<RelaySession, () => void>();
    let here: LinkAnswer | "reading" | undefined;
    let done = false;
    // Ending the lookup, by its answer or its deadline, ends its requests.
    const ended = new AbortController();
    const live = AbortSignal.any([signal, ended.signal]);
    const watch = (relay: RelaySnapshot | undefined) => {
      const session = usable(relay);
      if (!session || watched.has(session)) return;
      const stopList = session.channels.subscribeList(() => evaluate(), {
        traffic: false,
      });
      // A roster read can end without changing the list, as a capped one does.
      const stopLive = session.live?.subscribe(() => evaluate());
      watched.set(session, () => {
        stopList();
        stopLive?.();
      });
    };
    const read = (session: RelaySession, record: (a: LinkAnswer) => void) =>
      void readLinkedMessage(session, link, live, readMs).then((answer) => {
        record(answer);
        evaluate();
      });
    function finish(lookup: LinkLookup) {
      done = true;
      ended.abort();
      clearTimeout(deadline);
      stopHeld();
      for (const stop of watched.values()) stop();
      resolve(lookup);
    }
    const nothing = { found: [], unchecked: [], unheld: [], signIn: [] };
    let signInHere = false;
    let unreachableHere = false;
    function evaluate(late = false) {
      if (done) return;
      const { viewer, memberships } = communities.snapshot();
      if (signal.aborted || !viewer || viewer !== scope.viewer)
        return finish({ here: "incomplete", ...nothing });
      // A community that couldn't be reached is asked again as each answer
      // comes in: it may have reconnected meanwhile.
      if (unreachableHere) {
        unreachableHere = false;
        here = undefined;
      }
      if (here === undefined) {
        const relay = communities.retained(scope);
        watch(relay);
        const state = listing(relay, link.channelId);
        const session = usable(relay);
        if (state === "listed" && session) {
          here = "reading";
          read(session, (answer) => {
            here = answer;
          });
        } else if (
          (state === "unlisted" || state === "unconfirmed") &&
          session?.channels.resolve
        ) {
          // The joined roster omits public channels the viewer can still
          // open, and a capped one may omit joined ones: look the channel
          // up, as opening it does, before missing.
          here = "reading";
          // The answer, or the failure, belongs to the session the lookup
          // ran in. One since replaced is asked afresh; with none left this
          // community couldn't say.
          const answered = (failed: boolean) => {
            if (done || live.aborted) return;
            const relay = communities.retained(scope);
            const current = usable(relay);
            if (current !== session) {
              here = current ? undefined : "incomplete";
              return evaluate();
            }
            const state = failed
              ? "unreachable"
              : listing(relay, link.channelId);
            if (state === "listed")
              return read(session, (answer) => {
                here = answer;
              });
            // The lookup itself is exact: a channel it didn't find is
            // missing, however short the roster.
            here =
              state === "unlisted" || state === "unconfirmed"
                ? "absent"
                : "incomplete";
            evaluate();
          };
          session.channels
            .resolve([link.channelId], { signal: live, priority: "foreground" })
            .then(
              () => answered(false),
              () => answered(true),
            );
        } else if (state === "unlisted") here = "absent";
        else if (
          state === "unreachable" ||
          state === "unconfirmed" ||
          state === "refused"
        ) {
          here = "incomplete";
          unreachableHere = state === "unreachable";
          signInHere = state === "refused" && relay?.refusal === "sign-in";
        }
      }
      if (here === "found") return finish({ here, ...nothing });
      // Nothing reaches another community before this one has missed. At
      // the deadline this one is incomplete, with what the others told.
      if (here === undefined || here === "reading") {
        if (!late) return;
        here = "incomplete";
      }
      let pending = false;
      const found: string[] = [];
      const unchecked: string[] = [];
      const unheld: string[] = [];
      const unanswered: string[] = [];
      const signIn: string[] = signInHere ? [scope.communityOrigin] : [];
      for (const [index, membership] of memberships.entries()) {
        const other = scopeOf(viewer, membership.id);
        const key = other.communityOrigin;
        if (key === scope.communityOrigin) continue;
        const answer = answers.get(key);
        if (answer === "found") found.push(key);
        if (answer === "found" || answer === "absent") continue;
        if (answer) {
          unchecked.push(key);
          unanswered.push(key);
          pending ||= answer === "reading";
          continue;
        }
        const relay = communities.retained(other);
        watch(relay);
        const state = listing(relay, link.channelId);
        if (state === "unlisted") continue;
        unchecked.push(key);
        const session = usable(relay);
        if (session && (state === "listed" || state === "waiting"))
          unanswered.push(key);
        if (state === "listed" && session && !late) {
          pending = true;
          answers.set(key, "reading");
          read(session, (result) => answers.set(key, result));
          continue;
        }
        if (state === "refused" && relay?.refusal === "sign-in")
          signIn.push(key);
        else if (!relay || state === "refused") unheld.push(key);
        if (
          state === "waiting" &&
          (relay ||
            (starting(index) &&
              (communities.badgeRoom?.(membership.id) ?? true)))
        )
          pending = true;
      }
      if (pending && !late) return;
      finish({
        here,
        found,
        unchecked,
        unheld,
        signIn,
        ...(unanswered.length && { unanswered }),
      });
    }
    const deadline = setTimeout(() => evaluate(true), waitMs);
    const stopHeld = communities.subscribeHeld(() => evaluate());
    signal.addEventListener("abort", () => evaluate(), { once: true });
    evaluate();
  });
}

export type LinkNotice = Readonly<{
  id: number;
  /** `choose`: verified elsewhere, but not only there. `missing`: every
   * community verifiably lacks it. `unchecked`: some couldn't answer. */
  kind: "choose" | "missing" | "unchecked";
  /** Communities verified to hold the message. */
  open: readonly Readonly<{ name: string; open(): void }>[];
  /** Communities asking again can't reach: the viewer must open them first. */
  unheld: readonly string[];
  /** Communities whose sign-in ended: the viewer must sign in again first. */
  signIn: readonly string[];
  retry?: () => void;
}>;

/** The latest community-less link's notice, one at a time. */
export function createLinkNotices() {
  let current: LinkNotice | undefined;
  let next = 0;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    show(notice: Omit<LinkNotice, "id">) {
      current = { ...notice, id: ++next };
      emit();
      return current.id;
    },
    /** Without an id, clears whichever notice is showing. */
    clear(id?: number) {
      if (current === undefined || (id !== undefined && current.id !== id))
        return;
      current = undefined;
      emit();
    },
  };
}
export type LinkNotices = ReturnType<typeof createLinkNotices>;

/** Community names as a choice shows them: a name two joined communities
 * share is followed by its address, so each destination reads apart. */
function choiceNames(memberships: readonly Membership[]) {
  const named = memberships.map((membership) => ({
    origin: communityDestination(membership.id).url,
    id: membership.id,
    name: communityName(membership),
  }));
  return (origin: string) => {
    const community = named.find((item) => item.origin === origin);
    if (!community) return communityAddress(origin);
    return named.some(
      (item) => item.name === community.name && item.origin !== origin,
    )
      ? `${community.name} (${communityAddress(community.id)})`
      : community.name;
  };
}

/** The message a `buzz:` link names without a community. */
function communityless(href: string): Link | undefined {
  if (!/^buzz:/i.test(href)) return undefined;
  const link = parseBuzzLink(href);
  return link?.format === "legacy" && link.messageId
    ? { channelId: link.channelId, messageId: link.messageId }
    : undefined;
}

const quietKeys = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
]);
const editable =
  "input,textarea,select,[contenteditable]:not([contenteditable='false']),[role=textbox]";
const control = `a[href],button,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],${editable}`;

/** Whether an input event is the person's next intent, which a link still
 * looking for its community must not override: a press on another control,
 * activating one by key, or typing. Moving focus, scrolling, modifiers and a
 * held key repeating are not. */
export function takesOver(event: Event) {
  const target =
    event.target instanceof Element ? event.target : document.activeElement;
  if (event.type === "pointerdown") return !!target?.closest(control);
  if (!(event instanceof KeyboardEvent) || event.repeat) return false;
  if (quietKeys.has(event.key)) return false;
  return (
    !!target?.closest(editable) || event.key === "Enter" || event.key === " "
  );
}

type Here = () => Promise<OpenResult> | boolean | undefined;
type Placing = Readonly<{
  /** Presents the link in its own community once that holds the message. */
  here: Here;
  /** Places it in another community by itself, when only that one holds
   * it; `navigation.open` by default. A choice the person makes from the
   * notice opens through `navigation` itself. */
  open?: (target: OpenTarget) => unknown;
  /** Present it here too when this community couldn't be checked and no
   * other holds it, so its visit recovers once this community reconnects,
   * as an incoming link's does. */
  recover?: boolean;
  /** Present it here, too, when no joined community holds it: the caller
   * shows a missing message in place, in the tab or pane it opens. */
  missingHere?: boolean;
}>;

/** Opens a link from a conversation tab host. A message link another
 * joined community may hold is looked up first and takes `here`, the host's
 * own placement, only once this community holds it; a link to another
 * joined community opens there. */
export function openFromTabHost(
  links: Pick<MessageLinkRouting, "route" | "elsewhere"> | undefined,
  navigation: Pick<Navigation, "open">,
  url: string,
  scope: NavigationScope,
  here: () => boolean,
): boolean {
  if (links?.route(url, scope, here) || here()) return true;
  const elsewhere = links?.elsewhere(url, scope.viewer);
  if (!elsewhere) return false;
  void navigation.open(elsewhere);
  return true;
}

/** Routes community-less message links across the viewer's joined
 * communities. A newer navigation, click or key cancels a lookup in progress,
 * and a newer navigation dismisses its notice. A link that can't be placed leaves the page as it is. */
export function createMessageLinkRouting(
  navigation: Pick<Navigation, "open" | "snapshot" | "subscribe">,
  communities: LinkCommunities,
  notices: LinkNotices,
  {
    input,
    ...timing
  }: Parameters<typeof lookUpLink>[4] & {
    /** Runs `listener` on the person's next click or key, a newer intent
     * than the link, until the returned function stops it. */
    input?: (listener: () => void) => () => void;
  } = {},
) {
  let active: AbortController | undefined;
  // While a lookup presents its link here, the host's own opener runs again.
  let placingHere = 0;
  let shown: { id: number; attempt: OpenAttempt } | undefined;
  // What `reaches` reads changes with the held sessions and their channel
  // lists. Its subscribers share one listener per held session.
  const reachListeners = new Set<() => void>();
  const listStops = new Map<RelaySession, () => void>();
  let stopHeld: (() => void) | undefined;
  const reachChanged = () => {
    for (const listener of [...reachListeners]) listener();
  };
  const followLists = () => {
    const { viewer, memberships } = communities.snapshot();
    const held = new Set<RelaySession>();
    if (viewer)
      for (const membership of memberships) {
        const session = usable(
          communities.retained(scopeOf(viewer, membership.id)),
        );
        if (session) held.add(session);
      }
    for (const [session, stop] of listStops)
      if (!held.has(session)) {
        stop();
        listStops.delete(session);
      }
    for (const session of held)
      if (!listStops.has(session))
        listStops.set(
          session,
          session.channels.subscribeList(reachChanged, { traffic: false }),
        );
  };
  const stopFollowing = () => {
    stopHeld?.();
    stopHeld = undefined;
    for (const stop of listStops.values()) stop();
    listStops.clear();
  };
  // Moving on supersedes a link's lookup and notice. Reopening the visit on
  // screen, as its automatic recovery on reconnect does, doesn't.
  const attempt = () => navigation.snapshot().attempt;
  const stopNavigation = navigation.subscribe(() => {
    if (shown && movedOn(attempt(), shown.attempt)) {
      notices.clear(shown.id);
      shown = undefined;
    }
  });
  const relocated = (
    target: Extract<OpenTarget, { kind: "conversation" }>,
    origin: string,
  ): OpenTarget => ({
    ...target,
    scope: { ...target.scope, communityOrigin: origin },
  });
  function run(
    target: Extract<OpenTarget, { kind: "conversation" }>,
    link: Link,
    placing: Placing,
  ) {
    const {
      open = navigation.open,
      recover = false,
      missingHere = false,
    } = placing;
    // Presenting here is this link's placement, not a new one to look up.
    const here = () => {
      placingHere++;
      try {
        return placing.here();
      } finally {
        placingHere--;
      }
    };
    active?.abort();
    const controller = new AbortController();
    active = controller;
    const since = attempt();
    const stopNavigation = navigation.subscribe(() => {
      if (movedOn(attempt(), since)) controller.abort();
    });
    const stopInput = input?.(() => controller.abort());
    const stop = () => {
      stopNavigation();
      stopInput?.();
    };
    void lookUpLink(
      communities,
      target.scope,
      link,
      controller.signal,
      timing,
    ).then(({ here: local, found, unchecked, unheld, signIn, unanswered }) => {
      stop();
      if (controller.signal.aborted) return;
      active = undefined;
      if (shown) notices.clear(shown.id);
      shown = undefined;
      // A link that can't be checked here and wasn't found elsewhere opens
      // here, where its visit can recover by itself, when the caller asks.
      // A community that refused the viewer keeps its sign-in guidance.
      const complete = local === "absent" && !unchecked.length;
      if (
        local === "found" ||
        (missingHere && complete && !found.length) ||
        (recover &&
          local === "incomplete" &&
          !found.length &&
          !unanswered?.length &&
          listing(communities.retained(target.scope), link.channelId) !==
            "refused")
      ) {
        if (here() === false) void open(target);
        return;
      }
      if (found.length === 1 && complete) {
        void open(relocated(target, found[0] ?? ""));
        return;
      }
      const name = choiceNames(communities.snapshot().memberships);
      // Asking again helps only where a held session failed to answer.
      const retryable =
        (local !== "absent" &&
          !signIn.includes(target.scope.communityOrigin)) ||
        unchecked.some((key) => !unheld.includes(key) && !signIn.includes(key));
      const id = notices.show({
        kind: found.length ? "choose" : complete ? "missing" : "unchecked",
        open: found.map((origin) => ({
          name: name(origin),
          // The person's choice is theirs, not the caller's placement.
          open: () => {
            notices.clear(id);
            void navigation.open(relocated(target, origin));
          },
        })),
        unheld: unheld.map(name),
        signIn: signIn.map(name),
        ...(retryable && {
          retry: () => {
            notices.clear(id);
            run(target, link, placing);
          },
        }),
      });
      shown = { id, attempt: attempt() };
    });
  }
  return {
    /** Takes over a community-less message link bound to `scope` when another
     * joined community could hold it, and returns true. `here` presents it in
     * `scope` once that community is confirmed to hold it; when it can't any
     * more (returns false), the link opens as an ordinary visit. Returns
     * false, and changes nothing, for every other link. */
    route(
      href: string,
      scope: NavigationScope,
      here: Here,
      options: Omit<Placing, "here"> = {},
    ): boolean {
      const message = communityless(href);
      const target = message && buzzLinkTarget(href, scope);
      if (
        placingHere ||
        !message ||
        target?.kind !== "conversation" ||
        !needsLookup(communities, scope, message)
      )
        return false;
      run(target, message, { ...options, here });
      return true;
    },
    /** Whether a community-less message link that `scope` can't open may
     * open in another joined community, so a click should reach `route`. */
    reaches(href: string, scope: NavigationScope) {
      const message = communityless(href);
      return !!message && mayBeElsewhere(communities, scope, message);
    },
    /** Runs `listener` whenever what `reaches` answers may have changed. */
    subscribeReach(listener: () => void) {
      reachListeners.add(listener);
      if (!stopHeld) {
        stopHeld = communities.subscribeHeld(() => {
          followLists();
          reachChanged();
        });
        followLists();
      }
      return () => {
        reachListeners.delete(listener);
        if (!reachListeners.size) stopFollowing();
      };
    },
    /** The target of an HTTPS Buzz link on another community the viewer has
     * joined, in that community; null for any other link. */
    elsewhere(href: string, viewer: string): OpenTarget | null {
      let host: string;
      try {
        const url = new URL(href);
        if (url.protocol !== "https:") return null;
        host = url.host;
      } catch {
        return null;
      }
      const snapshot = communities.snapshot();
      if (snapshot.viewer !== viewer) return null;
      const joined = snapshot.memberships.find((membership) => {
        try {
          return new URL(communityDestination(membership.id).url).host === host;
        } catch {
          return false;
        }
      });
      return joined ? buzzLinkTarget(href, scopeOf(viewer, joined.id)) : null;
    },
    /** Stops the lookup in progress, as a newer intent does. */
    cancel() {
      active?.abort();
      active = undefined;
      if (shown) notices.clear(shown.id);
      shown = undefined;
    },
    dispose() {
      active?.abort();
      stopNavigation();
      stopFollowing();
      reachListeners.clear();
    },
  };
}
export type MessageLinkRouting = ReturnType<typeof createMessageLinkRouting>;
