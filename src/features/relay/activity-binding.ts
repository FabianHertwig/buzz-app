/**
 * When a session's relay activity list reads `since`, per
 * `docs/buzz-v1-activity.md` "What a client does": on start, on reconnect
 * after a random 0–10 s, when the window gains focus, and after joining a
 * channel. Live messages change rows in between, and the NIP-RS carryover runs
 * as soon as it can.
 */

import {
  createCarryover,
  MuteSync,
  type CarryoverSource,
} from "./activity-carryover";
import { createFollowRelay, type FollowChoices } from "./activity-follows";
import type { ActivityStore } from "./activity-store";
import { liveMessage } from "./activity-unread";
import type { RelayEvent } from "./events";
import type { CarryoverChannel } from "./unread";

/** The longest a reconnect waits before its `since` read, so clients that
 * reconnect together after a relay restart spread their reads. */
export const RECONNECT_JITTER_MS = 10_000;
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
  let mutesReady = false;
  let lastSinceSeq = store.sinceReadCompleted;
  let carryScheduled = false;
  let closed = false;
  const sync = () => void store.sync();
  let followsDue = false;
  let focused = false;
  let catchingUp = false;
  /** With the channels known, so a later one is a join. */
  const followsReady = () =>
    store.relayStatus === "ready" && source.confirmed();
  const readFollows = () => {
    if (!followsDue && !focused) return;
    if (catchingUp || !followsReady()) return;
    if (followsDue) void followRelay.read();
    else if (focused) followRelay.readIfStale();
    followsDue = false;
    focused = false;
  };
  /** The list, then one read of the follows for every catch-up meanwhile. When
   * the list read fails, the store's own retry gets there. */
  const catchUp = () => {
    followsDue = true;
    catchingUp = true;
    void store.sync().then(() => {
      catchingUp = false;
      readFollows();
    });
  };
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
    reconnect() {
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(catchUp, random() * RECONNECT_JITTER_MS);
    },
    dispose() {
      closed = true;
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
