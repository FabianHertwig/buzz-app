import type { ChannelMessage, ChannelWindow } from "./contracts";
import type { ReadFilter, RelayEvent } from "./events";
import { compareIds, compareMessages, eventMs } from "./message-order";
import {
  isThreadContent,
  threadChannel,
  threadReference,
} from "./thread-reference";

const PAGE_SIZE = 50;
/** Channels whose answer is kept once no message box asks. */
const MAX_IDLE = 32;
const OVERLAY_KINDS = [5, 9005, 40003];

type Read = (filters: readonly ReadFilter[]) => Promise<readonly RelayEvent[]>;

/** One page of a person's newest messages: the latest that `accept` keeps, in
 * the order sent, the others in case it was deleted, and where the next page
 * starts if there is one. The relay orders a second's messages by ID, so before
 * one in the page's last second is used, the rest of that second is read. */
export async function readOwnPage(
  read: Read,
  filter: Omit<ReadFilter, "limit">,
  accept: (events: readonly RelayEvent[]) => readonly RelayEvent[],
) {
  const served = await read([{ ...filter, limit: PAGE_SIZE }]);
  const newest = [...served].sort(
    (a, b) => b.created_at - a.created_at || compareIds(a.id, b.id),
  );
  const last = served.length < PAGE_SIZE ? undefined : newest.at(-1);
  const next = last && { until: last.created_at, before_id: last.id };
  const keep = (events: readonly RelayEvent[]) =>
    [...accept(events)].sort(
      (a, b) => eventMs(b) - eventMs(a) || compareIds(b.id, a.id),
    );
  const splits = (event: RelayEvent | undefined) =>
    !!next && event?.created_at === next.until;
  const whole = async () =>
    keep([
      ...newest,
      ...(await read([
        { ...filter, ...next, since: last?.created_at ?? 0, limit: PAGE_SIZE },
      ])),
    ]);
  let kept = keep(newest);
  const complete = splits(kept[0]);
  if (complete) kept = await whole();
  const [latest] = kept;
  return {
    latest,
    /** Every candidate read so far. */
    candidates: () => kept,
    async others() {
      if (!complete && kept.some(splits)) kept = await whole();
      return kept.filter(({ id }) => id !== latest?.id);
    },
    next,
  };
}

/** The edits and deletions of `events`. */
export const readOverlays = (read: Read, events: readonly RelayEvent[]) =>
  read([
    {
      kinds: OVERLAY_KINDS,
      "#e": events.map((event) => event.id),
      limit: 500,
    },
  ]);
const about = (event: RelayEvent, id: string) =>
  event.tags.some(([name, value]) => name === "e" && value === id);

/** The viewer's latest top-level message in a channel window: the seed for a
 * channel, Huddle, DM or Solo composer. Replies seed their thread instead, and
 * the Huddle and membership rows the viewer signs are not messages. */
export function latestOwnMessage(
  viewer: string,
  rows: readonly ChannelMessage[],
): ChannelMessage | undefined {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    if (
      row &&
      row.authorId === viewer &&
      !row.threadRootId &&
      !row.huddle &&
      !row.membership
    )
      return row;
  }
}

/** The viewer's latest top-level message in a channel or Solo chat: `"pending"`
 * until it is known, `"none"` when they never wrote one, `"unknown"` when the
 * lookup could not tell. */
export type LatestOwn = ChannelMessage | "pending" | "none" | "unknown";

type Entry = {
  listeners: Set<() => void>;
  stopWindow?: (() => void) | undefined;
  lookup?: AbortController | undefined;
  /** The message found and its edits. */
  events: readonly RelayEvent[];
  /** Messages whose edits and deletions are being read, with the live ones. */
  staged: readonly RelayEvent[];
  answer: LatestOwn;
  /** The lookup behind an `"unknown"` answer failed. */
  failed?: boolean;
  /** When the last lookup started, unless the stream dropped since. */
  readAt: number;
  /** Not asked yet, cut short, failed or too old. */
  stale: boolean;
};

/** Finds the viewer's latest top-level message in a channel whose loaded
 * messages hold none of theirs, from one page of their newest messages there.
 * Reads only while a message box that needs it subscribes. */
export function createOwnMessages({
  viewer,
  window,
  subscribeWindow,
  read,
  canRead,
  canAccess,
  visible,
  fold,
  maxAge,
  now,
  notify,
  changed,
}: {
  viewer: string;
  window(channelId: string): ChannelWindow;
  subscribeWindow(channelId: string, listener: () => void): () => void;
  read(
    channelId: string,
    filters: readonly ReadFilter[],
    signal: AbortSignal,
  ): Promise<readonly RelayEvent[]>;
  canRead(channelId: string): boolean;
  /** Whether what was read before may still be used. */
  canAccess(channelId: string): boolean;
  visible(events: readonly RelayEvent[]): readonly RelayEvent[];
  fold(
    channelId: string,
    events: readonly RelayEvent[],
  ): readonly ChannelMessage[];
  /** An answer older than this is asked again when a message box opens. */
  maxAge: number;
  now(): number;
  notify(listener: () => void): void;
  /** The events `event` answers from changed. */
  changed(): void;
}) {
  const entries = new Map<string, Entry>();
  const publish = (entry: Entry) => {
    for (const listener of [...entry.listeners]) notify(listener);
  };
  const hold = (
    entry: Entry,
    held: Partial<Pick<Entry, "events" | "staged">>,
  ) => {
    Object.assign(entry, held);
    changed();
  };
  const rowOf = (channelId: string, events: readonly RelayEvent[]) =>
    latestOwnMessage(viewer, fold(channelId, visible(events)));
  /** What the loaded messages alone say; `undefined` when they can't tell. */
  function loaded(channelId: string): LatestOwn | undefined {
    const history = window(channelId);
    if (history.status === "error") return "unknown";
    if (history.status !== "ready") return "pending";
    const own = latestOwnMessage(viewer, history.rows);
    // In an older stretch of history, a later one may not be loaded.
    if (own) return history.hasNewer ? undefined : own;
    if (history.freshness === "cached") return "pending";
    return history.hasMore || history.hasNewer ? undefined : "none";
  }
  function snapshot(channelId: string): LatestOwn {
    const held = loaded(channelId);
    const entry = entries.get(channelId);
    const found = entry?.answer ?? "pending";
    // After a failure a loaded message stands in, even one from an older
    // stretch. A lookup that could not tell says a later one may exist.
    if (held === undefined)
      return found === "unknown" && entry?.failed
        ? (latestOwnMessage(viewer, window(channelId).rows) ?? found)
        : found;
    // A message found stands while history loads again or fails to, and loaded
    // messages can be an older stretch of history than it.
    return typeof found === "object" &&
      (held === "pending" ||
        held === "unknown" ||
        (typeof held === "object" && compareMessages(found, held) > 0))
      ? found
      : held;
  }
  async function lookUp(channelId: string, entry: Entry) {
    if (
      entry.lookup ||
      !entry.stale ||
      !entry.listeners.size ||
      loaded(channelId) !== undefined ||
      !canRead(channelId)
    )
      return;
    const owned = new AbortController();
    const { signal } = owned;
    entry.lookup = owned;
    entry.stale = false;
    entry.readAt = now();
    const ask: Read = (filters) => read(channelId, filters, signal);
    let answer: LatestOwn = "unknown";
    let failed = false;
    try {
      const page = await readOwnPage(
        ask,
        {
          kinds: [9, 40002, 40008],
          authors: [viewer],
          "#h": [channelId],
        },
        (events) =>
          visible(events).filter(
            (event) =>
              isThreadContent(event) &&
              threadChannel(event) === channelId &&
              !threadReference(event),
          ),
      );
      if (signal.aborted) return;
      if (!page.next) answer = "none";
      // The newest is nearly always the answer, and its edits must not share
      // a read's limit with other messages'. The rest only matter if it was
      // deleted since the relay answered.
      let kept: readonly RelayEvent[] = [];
      for (const newest of [true, false]) {
        if (!page.latest || typeof answer === "object") break;
        const events = newest ? [page.latest] : await page.others();
        if (signal.aborted) return;
        if (!events.length) break;
        // Live edits and deletions find their target while these are read.
        hold(entry, {
          staged: [...new Set([...entry.staged, ...page.candidates()])],
        });
        const overlays = await readOverlays(ask, events);
        if (signal.aborted) return;
        for (const event of events) {
          kept = [
            event,
            ...new Map(
              [...overlays, ...entry.staged]
                .filter(
                  (overlay) =>
                    OVERLAY_KINDS.includes(overlay.kind) &&
                    about(overlay, event.id),
                )
                .map((overlay) => [overlay.id, overlay]),
            ).values(),
          ];
          const row = rowOf(channelId, kept);
          if (!row) continue;
          answer = row;
          break;
        }
      }
      hold(entry, {
        events: typeof answer === "object" ? kept : [],
        staged: [],
      });
    } catch {
      if (signal.aborted) return;
      // The next message box opened here, or a reconnect, asks again.
      failed = true;
      entry.stale = true;
      hold(entry, { events: [], staged: [] });
    }
    entry.lookup = undefined;
    entry.answer = answer;
    entry.failed = failed;
    publish(entry);
  }
  function stop(entry: Entry) {
    entry.lookup?.abort();
    if (!entry.lookup) return;
    entry.lookup = undefined;
    hold(entry, { staged: [] });
    // Cut short, not failed: whatever asks next starts it again.
    entry.stale = true;
    entry.readAt = -Infinity;
  }
  /** Drops the longest unused answers no message box is asking for. */
  function trim() {
    let idle = [...entries.values()].filter((e) => !e.listeners.size).length;
    let dropped = false;
    for (const [id, entry] of entries) {
      if (idle <= MAX_IDLE) break;
      if (entry.listeners.size) continue;
      if (entry.events.length || entry.staged.length) dropped = true;
      entries.delete(id);
      idle--;
    }
    if (dropped) changed();
  }
  return {
    snapshot,
    subscribe(channelId: string, listener: () => void) {
      const entry: Entry = entries.get(channelId) ?? {
        listeners: new Set(),
        events: [],
        staged: [],
        answer: "pending",
        readAt: -Infinity,
        stale: true,
      };
      // Last in the map is the most recently used.
      entries.delete(channelId);
      entries.set(channelId, entry);
      entry.listeners.add(listener);
      entry.stopWindow ??= subscribeWindow(channelId, () => {
        publish(entry);
        // As when the only loaded message of theirs is deleted. A failed
        // lookup is not repeated for every new message.
        if (entry.readAt === -Infinity) void lookUp(channelId, entry);
      });
      // Due now, or once the channel's history has loaded.
      if (!entry.lookup && (entry.stale || now() - entry.readAt > maxAge)) {
        entry.stale = true;
        entry.readAt = -Infinity;
      }
      void lookUp(channelId, entry);
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size) return;
        entry.stopWindow?.();
        entry.stopWindow = undefined;
        stop(entry);
        trim();
      };
    },
    /** A held message, so its edits and deletions find their target. */
    event(id: string) {
      for (const [channelId, { events, staged }] of entries) {
        const event =
          events.find((item) => item.id === id) ??
          staged.find((item) => item.id === id);
        if (event) return canAccess(channelId) ? event : undefined;
      }
    },
    receive(events: readonly RelayEvent[]) {
      for (const event of events) {
        const channelId = threadChannel(event) ?? "";
        const entry =
          event.pubkey === viewer &&
          isThreadContent(event) &&
          !threadReference(event) &&
          entries.get(channelId);
        if (!entry) continue;
        const { id, created_at: createdAt } = event;
        // A reconnect can deliver older ones again.
        if (
          typeof entry.answer === "object" &&
          compareMessages(
            { id, createdAt, createdAtMs: eventMs(event) },
            entry.answer,
          ) <= 0
        )
          continue;
        // Sent since, here or on another device: what was found, or is being
        // read, is no longer the latest.
        stop(entry);
        hold(entry, { events: [] });
        entry.answer = "pending";
        entry.stale = true;
        entry.readAt = -Infinity;
        publish(entry);
        queueMicrotask(() => void lookUp(channelId, entry));
      }
      const overlays = events.filter(({ kind }) =>
        OVERLAY_KINDS.includes(kind),
      );
      if (!overlays.length) return;
      const extend = (held: readonly RelayEvent[]) => {
        const fresh = overlays.filter(
          (overlay) =>
            held.some(({ id }) => about(overlay, id)) &&
            !held.some(({ id }) => id === overlay.id),
        );
        return fresh.length ? [...held, ...fresh] : held;
      };
      for (const [channelId, entry] of entries) {
        const next = extend(entry.events);
        const staged = extend(entry.staged);
        if (next === entry.events && staged === entry.staged) continue;
        const found = next !== entry.events;
        hold(entry, { events: next, staged });
        if (!found) continue;
        const row = rowOf(channelId, next);
        entry.answer = row ?? "unknown";
        // The next message box opened here looks for an earlier one.
        if (!row) entry.stale = true;
        publish(entry);
      }
    },
    /** The stream dropped, so edits and deletions may be missed: an unfinished
     * lookup starts again on reconnect, and a found message is asked for again
     * the next time a message box opens. */
    dropped() {
      for (const entry of entries.values()) {
        stop(entry);
        entry.readAt = -Infinity;
      }
    },
    connected(channelId: string) {
      const entry = entries.get(channelId);
      if (entry) void lookUp(channelId, entry);
    },
    /** Forgets answers from channels no longer readable, or all of them. */
    purge(clear = false) {
      for (const [channelId, entry] of [...entries]) {
        stop(entry);
        if (clear || !canAccess(channelId)) {
          hold(entry, { events: [], staged: [] });
          entry.answer = "pending";
          entry.stale = true;
          entry.readAt = -Infinity;
        }
        if (!entry.listeners.size) {
          if (entry.answer === "pending") entries.delete(channelId);
          continue;
        }
        publish(entry);
        queueMicrotask(() => void lookUp(channelId, entry));
      }
    },
    dispose() {
      for (const entry of entries.values()) {
        entry.stopWindow?.();
        entry.lookup?.abort();
      }
      entries.clear();
    },
  };
}
