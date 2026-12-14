/**
 * When a session's relay activity list reads `since`, per
 * `docs/buzz-v1-activity.md` "What a client does": on start, on reconnect
 * after a random 0–10 s, when the window gains focus, and after joining a
 * channel. Live messages change rows in between, and the NIP-RS carryover
 * and mute move run as soon as they can, then the one-time self-heal on a
 * later start.
 */

import type { ActivityStore } from "./activity-store";
import {
  createCarryover,
  followMutes,
  type CarryoverSource,
} from "./activity-carryover";
import { createHeal, type HealSource } from "./activity-heal";
import { liveMessage } from "./activity-unread";
import type { RelayEvent } from "./events";

/** The longest a reconnect waits before its `since` read, so clients that
 * reconnect together after a relay restart spread their reads. */
export const RECONNECT_JITTER_MS = 10_000;
/** Live event ids remembered, so a repeated copy never makes a row unread
 * again after it was read. */
const SEEN_LIMIT = 4096;

export type RelayActivityBinding = Readonly<{
  store: ActivityStore;
  source: CarryoverSource;
  /** This installation's own NIP-RS reads and message marks, for the heal. */
  heal: Omit<HealSource, "base">;
  subscribeRoster(listener: () => void): () => void;
  subscribeMuted(listener: () => void): () => void;
  /** A message's author, when it is loaded here. */
  authorOf?: (id: string) => string | undefined;
  random?: () => number;
  target?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
}>;

/** Applies new live messages to the rows once each. A tag on the viewer
 * counts as a mention only as the unread owner classifies it, which has
 * already accepted the event: a DM's recipient tag, a message for agents and
 * the workflow owner's attribution tag are not mentions. */
type LiveMessage = NonNullable<ReturnType<typeof liveMessage>>;

/** The relay lists a reply's thread for the viewer when it answers their
 * message or tags them. */
function listsThread(
  message: LiveMessage,
  repliesToViewer: (rootId: string) => boolean,
) {
  if (!message.rootId || message.own) return false;
  return message.mentionsViewer || repliesToViewer(message.rootId);
}

function liveObserver(
  store: ActivityStore,
  { viewer, base }: CarryoverSource,
  authorOf: (id: string) => string | undefined,
) {
  const seen = new Set<string>();
  const repliesToViewer = (rootId: string) => authorOf(rootId) === viewer;
  return (events: readonly RelayEvent[]) => {
    for (const event of events) {
      const message = liveMessage(event, viewer);
      if (!message || seen.has(message.id)) continue;
      seen.add(message.id);
      if (seen.size > SEEN_LIMIT)
        seen.delete(seen.values().next().value as string);
      store.observe({
        ...message,
        listsThread: listsThread(message, repliesToViewer),
      });
      if (
        message.mentionsViewer &&
        base.attention(message.channelId, message.id).category === "mention"
      )
        store.mentioned(message);
    }
  };
}

/** Calls `joined` when the member channels gain one. */
function joinWatcher(source: CarryoverSource, joined: () => void) {
  const ids = () => new Set(source.channels().map((channel) => channel.id));
  let members = ids();
  return () => {
    const next = ids();
    const grew = [...next].some((id) => !members.has(id));
    members = next;
    if (grew) joined();
  };
}

/** Starts the list's reads, the move from NIP-RS and the self-heal.
 * `dispose` also disposes the store. */
export function bindRelayActivity({
  store,
  source,
  heal: healSource,
  subscribeRoster,
  subscribeMuted,
  authorOf = () => undefined,
  random = Math.random,
  target = typeof window === "undefined" ? undefined : window,
}: RelayActivityBinding) {
  const carryover = createCarryover(source, store);
  const mutes = followMutes(store, source.muted);
  const heal = createHeal({ ...healSource, base: source.base }, store, random);
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  const sync = () => void store.sync();
  // Mute changes made while the move ran go out once it is done.
  const carry = () =>
    void carryover
      .run()
      .then(mutes)
      .then(() => heal.run());
  const joined = joinWatcher(source, sync);
  const stops = [
    store.subscribe(carry),
    source.base.subscribeSync(carry),
    subscribeRoster(() => {
      joined();
      carry();
    }),
    subscribeMuted(() => {
      mutes();
      carry();
    }),
  ];
  target?.addEventListener("focus", sync);
  sync();
  return {
    /** New live events only, never replay or history. */
    live: liveObserver(store, source, authorOf),
    reconnect() {
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(sync, random() * RECONNECT_JITTER_MS);
    },
    dispose() {
      clearTimeout(reconnectTimer);
      target?.removeEventListener("focus", sync);
      for (const stop of stops) stop();
      carryover.dispose();
      heal.dispose();
      mutes.dispose();
      store.dispose();
    },
  };
}
