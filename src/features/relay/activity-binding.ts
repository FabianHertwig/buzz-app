/**
 * When a session's relay activity list reads `since`, per
 * `docs/buzz-v1-activity.md` "What a client does": on start, on reconnect
 * after a random 0–10 s, when the window gains focus, after joining a
 * channel, when hidden DMs change, and when the relay signals that another
 * device changed read state.
 * Live messages change rows in between, and the NIP-RS carryover runs
 * as soon as it can.
 */

import {
  createCarryover,
  MuteSync,
  type CarryoverSource,
} from "./activity-carryover";
import { createFollowRelay, type FollowChoices } from "./activity-follows";
import { READ_STATE_SIGNAL_KIND } from "./activity-api";
import { OWN_SIGNALS_MAX, type ActivityStore } from "./activity-store";
import { liveMessage } from "./activity-unread";
import type { ChannelLifecycleCapability } from "./channel-lifecycle";
import type { RelayEvent } from "./events";
import type { CarryoverChannel } from "./unread";
import type { OwnFilter, OwnSink } from "./live";

/** The longest a reconnect waits before its `since` read, so clients that
 * reconnect together after a relay restart spread their reads. */
export const RECONNECT_JITTER_MS = 10_000;
/** Added to that wait while the session's routes or the read-state signal's REQ
 * are still settling, so one read follows both, or one that never settles. */
const RECONNECT_SETTLE_MS = 10_000;
/** The longest a read-state signal waits before its `since` read. Signals
 * that arrive meanwhile share that read. */
export const SIGNAL_JITTER_MS = 2_000;
/** The longest a signal then waits for this client's own writes, whose answers
 * tell which signals are its own. */
export const OWN_WRITE_WAIT_MS = 2_000;
/** Minimum gap after a successful read before a window `focus` event triggers
 * another `since` read, preventing rapid alt-tab bursts from spending shared
 * API quota. */
export const FOCUS_SYNC_FLOOR_MS = 10_000;
/** Live event ids remembered, so a repeated copy never makes a row unread
 * again after it was read. */
const SEEN_LIMIT = 4096;

export type RelayActivityBinding = Readonly<{
  store: ActivityStore;
  source: CarryoverSource;
  follows: FollowChoices;
  /** Whether this client sent the message with this id. */
  sentHere(id: string): boolean;
  /** Confirmed mute preferences for the mute sync: continues reporting
   * confirmed changes even if a later preferences refresh fails (whereas
   * `source.muted` waits for `status === "ready"`). */
  followerMuted?: () => ReadonlySet<string> | undefined;
  subscribeRoster(listener: () => void): () => void;
  subscribeMuted(listener: () => void): () => void;
  /** Per-viewer DM visibility, so hiding or resurfacing a DM reads `since` for
   * fresh totals. */
  visibility?: Pick<ChannelLifecycleCapability, "snapshot" | "subscribe">;
  /** The relay's own key, which signs the read-state signal. */
  relayAuthor?: string | undefined;
  /** A live-only REQ on the current connection; undefined without one. */
  follow?: (
    filters: readonly OwnFilter[],
    sink: OwnSink,
  ) => (() => void) | undefined;
  random?: () => number;
  target?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
}>;

/** Applies new live messages to the rows once each. */
function liveObserver(
  store: ActivityStore,
  viewer: string,
  sentHere: (id: string) => boolean,
) {
  const seen = new Set<string>();
  return (events: readonly RelayEvent[]) => {
    for (const event of events) {
      const message = liveMessage(event, viewer);
      if (!message || seen.has(message.id)) continue;
      seen.add(message.id);
      if (seen.size > SEEN_LIMIT)
        seen.delete(seen.values().next().value as string);
      store.observe(
        message.own ? { ...message, sentHere: sentHere(message.id) } : message,
      );
    }
  };
}

/** Calls `gained` with the member channels just added. */
function joinWatcher(
  source: CarryoverSource,
  gained: (channels: readonly CarryoverChannel[]) => void,
) {
  let members = new Set(source.channels().map((channel) => channel.id));
  return () => {
    const channels = source.channels();
    const added = channels.filter((channel) => !members.has(channel.id));
    members = new Set(channels.map((channel) => channel.id));
    if (added.length) gained(added);
  };
}

/** Calls `changed` when the confirmed set of hidden DMs changes. The first
 * `ready` snapshot—and the first after an `idle` reset such as `clearCache`—
 * sets the baseline without triggering a read, since the list's start read
 * already excludes DMs hidden beforehand. A change before that first snapshot
 * (or in a background community whose sidebar has not refreshed visibility)
 * still waits for the next list refresh. */
function hiddenWatcher(
  visibility: Pick<ChannelLifecycleCapability, "snapshot" | "subscribe">,
  changed: () => void,
) {
  const initial = visibility.snapshot();
  let hidden: ReadonlySet<string> | undefined =
    initial.status === "ready" ? new Set(initial.hidden) : undefined;
  return () => {
    const { status, hidden: ids } = visibility.snapshot();
    if (status === "idle") hidden = undefined;
    if (status !== "ready") return;
    const last = hidden;
    const next = new Set(ids);
    hidden = next;
    if (
      last &&
      (last.size !== next.size || [...next].some((id) => !last.has(id)))
    )
      changed();
  };
}

/** Reads `since` when the relay signals a change this client did not make. */
function signalFollower(
  store: ActivityStore,
  viewer: string,
  relayAuthor: string | undefined,
  follow: NonNullable<RelayActivityBinding["follow"]>,
  random: () => number,
  /** The REQ is live: a read from now on misses nothing. */
  established: () => void,
) {
  let stop: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let settled = false;
  let waiting: string[] = [];
  /** The last read started before the waiting signals; a later one that
   * applies covers them. */
  let readsBefore = 0;
  const read = async () => {
    // A check still running covers the signals only if its answer applies.
    await store.whenRead();
    if (disposed) return;
    // A signal can arrive before the answer to the write that sent it. Slow
    // writes must not hold back another device's change.
    await Promise.race([
      store.whenFlushed(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, OWN_WRITE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    timer = undefined;
    if (disposed) return;
    const signals = waiting;
    waiting = [];
    if (
      store.coveringRead <= readsBefore &&
      !signals.every((signal) => store.sentSignal(signal))
    )
      await store.syncNow();
  };
  const connected = () => {
    if (disposed || stop) return;
    settled = false;
    stop = follow(
      [{ kinds: [READ_STATE_SIGNAL_KIND], "#p": [viewer], limit: 0 }],
      {
        event(event) {
          // A relay that lets anyone publish this kind could pass on a forged
          // one, and each signal costs a read.
          if (
            event.kind !== READ_STATE_SIGNAL_KIND ||
            event.pubkey !== relayAuthor ||
            !event.tags.some(([name, key]) => name === "p" && key === viewer)
          )
            return;
          if (store.coveringRead > readsBefore) waiting = [];
          readsBefore = store.lastReadStarted;
          // One more than the store remembers can't all be its own.
          if (waiting.length <= OWN_SIGNALS_MAX) waiting.push(event.content);
          timer ??= setTimeout(() => void read(), random() * SIGNAL_JITTER_MS);
        },
        eose() {
          settled = true;
          established();
        },
        closed(reason) {
          stop = undefined;
          // A renewal replaces the socket without a reconnect.
          if (reason.startsWith("disconnected:")) queueMicrotask(connected);
          else settled = true;
        },
      },
    );
  };
  return {
    /** Subscribes, unless the REQ is already open or waiting for a socket. */
    connected,
    /** The relay answered or refused the REQ. */
    settled: () => settled,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      stop?.();
    },
  };
}

/** Starts the list's reads and the one-time carryover from NIP-RS. `dispose`
 * also disposes the store. */
export function bindRelayActivity({
  store,
  source,
  follows,
  sentHere,
  followerMuted,
  subscribeRoster,
  subscribeMuted,
  visibility,
  relayAuthor,
  follow,
  random = Math.random,
  target = typeof window === "undefined" ? undefined : window,
}: RelayActivityBinding) {
  const mutes = new MuteSync(store, followerMuted ?? source.muted, random);
  const carryover = createCarryover(source, store, mutes, random);
  const followRelay = createFollowRelay({
    store,
    choices: follows,
    channels: source.channels,
    random,
  });
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let routesSettled = false;
  /** True from `interrupted()` until `reconnect()` arms the catch-up timer. */
  let interrupted = false;
  /** Latest `store.lastReadStarted` predating the pending reconnect wait or any
   * visibility change folded into it. */
  let reconnectReadsBefore = 0;
  /** A visibility change was folded into the pending reconnect catch-up, so its
   * read uses `store.syncNow()` to consume any eligible post-write timer. */
  let visibilityDeferred = false;
  let mutesReady = false;
  let lastSinceSeq = store.sinceReadCompleted;
  let carryScheduled = false;
  let closed = false;
  const sync = () => void store.sync();
  /** Reads `since` on a hidden-DM change, or folds it into an interruption or
   * reconnect wait so reconnect keeps its random spread and avoids a second
   * read. */
  const onVisibilityChange = () => {
    if (interrupted || reconnectTimer !== undefined) {
      visibilityDeferred = true;
      reconnectReadsBefore = Math.max(
        reconnectReadsBefore,
        store.lastReadStarted,
      );
      return;
    }
    void store.syncNow();
  };
  let followsDue = false;
  let focused = false;
  let catchingUp = false;
  /** A reconnect's read of the follows is due after its wait, unless another
   * one runs meanwhile. */
  let reconnected = false;
  /** With the channels known, so a later one is a join. */
  const followsReady = () =>
    store.relayStatus === "ready" && source.confirmed();
  const readFollows = () => {
    if (!followsDue && !focused) return;
    if (catchingUp || !followsReady()) return;
    if (followsDue) {
      reconnected = false;
      void followRelay.read();
    } else if (focused) followRelay.readIfStale();
    followsDue = false;
    focused = false;
  };
  /** The list, then one read of the follows for every catch-up meanwhile. When
   * the list read fails, the store's own retry gets there. */
  const catchUp = (readList = store.sync) => {
    followsDue = true;
    catchingUp = true;
    void readList().then(() => {
      catchingUp = false;
      readFollows();
    });
  };
  /** One read after a reconnect, unless another starts while it waits. Only
   * one started after the signal and the other routes are live counts: a
   * message replayed before then never reaches the rows. */
  const syncSoon = () => {
    const settled = routesSettled && signals?.settled() !== false;
    reconnectReadsBefore = store.lastReadStarted;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(
      () => {
        reconnectTimer = undefined;
        const covered = store.coveringRead > reconnectReadsBefore;
        const read = visibilityDeferred ? store.syncNow : store.sync;
        visibilityDeferred = false;
        const readList = covered ? store.whenRead : read;
        if (reconnected) catchUp(readList);
        else void readList();
      },
      (settled ? 0 : RECONNECT_SETTLE_MS) + random() * RECONNECT_JITTER_MS,
    );
  };
  const signals =
    follow && store.supportsReadStateSignal
      ? signalFollower(
          store,
          source.viewer,
          relayAuthor,
          follow,
          random,
          syncSoon,
        )
      : undefined;
  /** Trigger `mutes.follow()` only on the transition into ready-after-move or when an
   * unsettled mute outcome gets a new post-write `since` read, avoiding a full
   * row scan on every unrelated live message or read emit. */
  const checkMutesReady = () => {
    const ready =
      store.isMutesMoved && store.isRefreshed && store.relayStatus === "ready";
    const transitioned = ready && !mutesReady;
    mutesReady = ready;
    const sinceSeq = store.sinceReadCompleted;
    const sinceAdvanced = sinceSeq > lastSinceSeq;
    lastSinceSeq = sinceSeq;
    if (transitioned || (sinceAdvanced && mutes.hasUnsettled())) mutes.follow();
  };
  /** Coalesce bursty store, sync, roster, mute, and evidence signals into one
   * carryover readiness check per microtask. */
  const carry = () => {
    if (closed || carryScheduled || store.isCarried) return;
    carryScheduled = true;
    queueMicrotask(() => {
      carryScheduled = false;
      if (closed || store.isCarried) return;
      void carryover.run().then(checkMutesReady);
    });
  };
  const joined = joinWatcher(source, (added) => {
    // A Solo chat started here has no earlier follows to read.
    const joins = added.filter((channel) => !channel.pending);
    if (!joins.length) return sync();
    followRelay.joined(new Set(joins.map((channel) => channel.id)));
    catchUp();
  });
  const stops = [
    store.subscribe(() => {
      readFollows();
      if (!store.isCarried) carry();
      else checkMutesReady();
    }),
    source.base.subscribeSync(() => {
      if (!store.isCarried) carry();
    }),
    subscribeRoster(() => {
      joined();
      readFollows();
      if (!store.isCarried) carry();
    }),
    subscribeMuted(() => {
      mutes.follow();
      if (!store.isCarried) carry();
    }),
    source.subscribeEvidence(() => {
      if (!store.isCarried) carry();
    }),
    ...(visibility
      ? [visibility.subscribe(hiddenWatcher(visibility, onVisibilityChange))]
      : []),
  ];
  const onFocus = () => {
    void store.syncIfStale(FOCUS_SYNC_FLOOR_MS);
    focused = true;
    readFollows();
  };
  target?.addEventListener("focus", onFocus);
  catchUp();
  return {
    /** New live events only, never replay or history. */
    live: liveObserver(store, source.viewer, sentHere),
    /** `set_state` for a mute the preferences already show, with its outcome. */
    mute: (channelId: string, muted: boolean) =>
      mutes.request(channelId, muted ? "muted" : "default"),
    /** The connection dropped: `reconnect` follows once its routes settle. A
     * renewal, which keeps them, does neither. */
    interrupted() {
      routesSettled = false;
      interrupted = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    },
    reconnect() {
      routesSettled = true;
      interrupted = false;
      reconnected = true;
      signals?.connected();
      syncSoon();
    },
    dispose() {
      closed = true;
      signals?.dispose();
      clearTimeout(reconnectTimer);
      target?.removeEventListener("focus", onFocus);
      for (const stop of stops) stop();
      carryover.dispose();
      followRelay.dispose();
      mutes.dispose();
      store.dispose();
    },
  };
}
