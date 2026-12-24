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
import {
  ACTIVITY_ELIGIBLE_KINDS,
  READ_STATE_SIGNAL_KIND,
} from "./activity-api";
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
  /** Locally held event by id, so live deletions targeting a known
   * non-mention do not trigger a `totals.mention` recheck. */
  event?: (id: string) => RelayEvent | undefined;
  /** Who wrote a message, when this session holds it. */
  author(id: string): string | undefined;
  /** Whether you are in a channel: the relay lists no threads of others. */
  canParticipate(channelId: string): boolean;
  /** Whether you chose to follow a thread. */
  followed(channelId: string, rootId: string): boolean;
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

const ELIGIBLE_KINDS = new Set(ACTIVITY_ELIGIBLE_KINDS.map(String));

/** Whether a deletion targeting an unheld event can represent an unread
 * mention. Kind 5 deletions with neither `h` nor `k` are skipped (mobile, MCP,
 * and CLI unreactions carry only `e`); deletions with `k` must name an
 * eligible kind, while kind 9005 or channel-scoped (`h`) kind 5 without `k`
 * stay eligible. */
function deletionMayTargetUnknownMention(deletion: RelayEvent) {
  let sawKind = false;
  let sawChannel = false;
  for (const [name, value] of deletion.tags) {
    if (!value) continue;
    if (name === "k") {
      sawKind = true;
      if (ELIGIBLE_KINDS.has(value)) return true;
    } else if (name === "h") {
      sawChannel = true;
    }
  }
  if (sawKind) return false;
  return deletion.kind === 9005 || sawChannel;
}

/** Whether `event` is an attention-earning mention of `viewer`. */
function isViewerMention(event: RelayEvent, viewer: string) {
  const message = liveMessage(event, viewer);
  return Boolean(
    message && !message.own && !message.agents && message.mentionsViewer,
  );
}

/** Applies new live messages and live deletions to the rows once each. */
function liveObserver(
  store: ActivityStore,
  viewer: string,
  sentHere: (id: string) => boolean,
  author: RelayActivityBinding["author"],
  canParticipate: RelayActivityBinding["canParticipate"],
  followed: RelayActivityBinding["followed"],
  eventLookup?: (id: string) => RelayEvent | undefined,
) {
  const seen = new Set<string>();
  return (
    events: readonly RelayEvent[],
    raw: readonly RelayEvent[] = events,
  ) => {
    for (const event of events) {
      const message = liveMessage(event, viewer);
      if (!message || seen.has(message.id)) continue;
      seen.add(message.id);
      if (seen.size > SEEN_LIMIT)
        seen.delete(seen.values().next().value as string);
      store.observe(
        message.own
          ? { ...message, sentHere: sentHere(message.id) }
          : {
              ...message,
              listsThread:
                canParticipate(message.channelId) &&
                ((!!message.parentId && author(message.parentId) === viewer) ||
                  (!!message.rootId &&
                    store.supportsFollowSync &&
                    followed(message.channelId, message.rootId))),
            },
      );
    }
    let targets: Set<string> | undefined;
    let possibleMention = false;
    for (const item of raw) {
      if (item.kind !== 5 && item.kind !== 9005) continue;
      const mayTargetUnknown = deletionMayTargetUnknownMention(item);
      for (const [name, id] of item.tags) {
        if (name !== "e" || !id) continue;
        targets ??= new Set();
        targets.add(id);
        if (!possibleMention) {
          const target = eventLookup?.(id);
          if (target ? isViewerMention(target, viewer) : mayTargetUnknown)
            possibleMention = true;
        }
      }
    }
    if (targets?.size) store.observeDeletions(targets, possibleMention);
  };
}

/** Calls `gained` with the member channels just added, or `lost` when a
 * confirmed member channel leaves and none were added. */
function joinWatcher(
  source: CarryoverSource,
  gained: (channels: readonly CarryoverChannel[]) => void,
  lost: () => void,
) {
  let members = new Map(
    source.channels().map((channel) => [channel.id, Boolean(channel.pending)]),
  );
  return () => {
    const channels = source.channels();
    const next = new Map(
      channels.map((channel) => [channel.id, Boolean(channel.pending)]),
    );
    const added = channels.filter((channel) => !members.has(channel.id));
    const removed = [...members].some(
      ([id, pending]) => !pending && !next.has(id),
    );
    members = next;
    if (added.length) gained(added);
    else if (removed) lost();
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
  event,
  author,
  canParticipate,
  followed,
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
      reconnectReadsBefore = Math.max(
        reconnectReadsBefore,
        store.lastReadStarted,
      );
      return;
    }
    void store.observeVisibilityChange();
  };
  let followsDue = false;
  let focused = false;
  let catchingUp = false;
  /** A reconnect's read of the follows is due after its wait, unless another
   * one runs meanwhile. */
  let reconnected = false;
  /** Whether a reconnect backoff clear is pending for the next timer fire. */
  let reconnectPending = false;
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
        let clearedRead = false;
        if (reconnectPending) {
          reconnectPending = false;
          clearedRead = store.reconnect();
        }
        const covered =
          !clearedRead && store.coveringRead > reconnectReadsBefore;
        const readList = covered ? store.whenRead : store.syncNow;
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
  const joined = joinWatcher(
    source,
    (added) => {
      // A Solo chat started here has no earlier follows to read.
      const joins = added.filter((channel) => !channel.pending);
      if (!joins.length) return sync();
      followRelay.joined(new Set(joins.map((channel) => channel.id)));
      catchUp();
    },
    () => store.observeChannelRemoval(),
  );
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
    live: liveObserver(
      store,
      source.viewer,
      sentHere,
      author,
      canParticipate,
      followed,
      event,
    ),
    /** `set_state` for a mute the preferences already show, with its outcome. */
    mute: (channelId: string, muted: boolean) =>
      mutes.request(channelId, muted ? "muted" : "default"),
    /** The connection dropped: `reconnect` follows once its routes settle. A
     * renewal, which keeps them, does neither. */
    interrupted() {
      routesSettled = false;
      interrupted = true;
      reconnectPending = false;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    },
    reconnect() {
      routesSettled = true;
      interrupted = false;
      reconnected = true;
      reconnectPending = true;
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
