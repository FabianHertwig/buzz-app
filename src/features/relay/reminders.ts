// NIP-ER reminders (kind 30300): the viewer's self-encrypted, replaceable reminder list.
// Encryption and signing stay in the host; this owner sees only decoded intent.
import { retryRead } from "./read-retry.ts";
import type { ReadFilter, RelayEvent } from "./events";
import { freezeArray } from "../../shared/freeze-array.ts";

export const REMINDER_KIND = 30300;

/** Buzz's target dialect, shared with beta desktop and mobile (not the NIP-ER spec shape). */
export type ReminderTarget = Readonly<{
  eventId: string;
  channelId: string;
  preview: string;
  authorPubkey: string;
}>;
export type ReminderStatus = "pending" | "done" | "cancelled";
export type Reminder = Readonly<{
  /** The `d` coordinate. */
  id: string;
  eventId: string;
  createdAt: number;
  /** Due time in unix seconds; absent when undated, done or cancelled. */
  notBefore?: number;
  status: ReminderStatus;
  target?: ReminderTarget;
  note?: string;
  /** A saved item's label id, such as `reply`; absent when unlabeled. */
  label?: string;
}>;
export type RemindersState = Readonly<{
  status: "loading" | "ready" | "error";
  /** True once the first page of a history read has landed; later pages may
   * still be loading. Local saves and live arrivals don't count. */
  hydrated: boolean;
  reminders: readonly Reminder[];
  error?: string;
}>;
export type ReminderIntent = Readonly<{
  d: string;
  createdAt: number;
  notBefore?: number;
  expiration?: number;
  content: Readonly<{
    target?: ReminderTarget;
    note?: string;
    status: ReminderStatus;
    label?: string;
  }>;
}>;
/** NIP-ER's hard delete of one of the viewer's own reminders, dated at or
 * after the head it removes. */
export type ReminderDeletionIntent = Readonly<{ d: string; createdAt: number }>;
/** Purpose-bound host codec: decode only own 30300s, sign only reminder intent. */
export type ReminderHost = Readonly<{
  decode(
    events: readonly RelayEvent[],
    signal: AbortSignal,
  ): Promise<readonly { eventId: string; content: unknown }[]>;
  sign(intent: ReminderIntent, signal: AbortSignal): Promise<RelayEvent>;
  /** Signs only a kind 5 naming `30300:<viewer>:<d>`, with `k` 30300.
   * Without it, removals fail and their items show again. */
  signDeletion?(
    intent: ReminderDeletionIntent,
    signal: AbortSignal,
  ): Promise<RelayEvent>;
}>;
/** How a scheduled removal ended for each of its items. */
export type RemovalResult = Readonly<{
  /** The relay accepted their deletion. */
  deleted: readonly string[];
  /** Their deletion failed, so they show again. */
  failed: readonly string[];
  /** Another device changed them after the removal was scheduled, so they
   * show again as they are now. */
  kept: readonly string[];
}>;
export type ScheduledRemoval = Readonly<{
  /** Brings the items back while the window is open; true when it did. */
  undo(): boolean;
  /** Ends the window now. Idempotent, and does nothing after `undo()`. */
  commitNow(): void;
  /** Settles once every deletion has, with failed and kept items showing
   * again; never rejects. Empty after `undo()`. */
  done: Promise<RemovalResult>;
}>;
/** Runs just before an edit is signed and again before it is published; a
 * throw stops the edit. An agent's write passes one so that Stop, or a lost
 * chat, also stops an edit still queued behind the owner's own. */
export type WriteGuard = () => void;

export type Reminders = Readonly<{
  snapshot(): RemindersState;
  subscribe(listener: () => void): () => void;
  refresh(): Promise<void>;
  /** Saves `target`, due at `notBefore` (unix seconds) or undated when it is
   * undefined, and resolves with the new item's id. Without a target the item
   * is its `note`. Keeps the arguments existing callers pass, so `label` comes
   * last. */
  create(
    target: ReminderTarget | undefined,
    notBefore?: number,
    note?: string,
    label?: string,
    guard?: WriteGuard,
  ): Promise<string>;
  /** Makes a reminder pending at this due time, or undated when undefined. */
  snooze(
    id: string,
    notBefore: number | undefined,
    guard?: WriteGuard,
  ): Promise<void>;
  /** Makes a reminder pending with this due time (undated when undefined)
   * and note, in one write; both are required, since each replaces the
   * item's own. A blank note removes it, except that an item without a
   * message keeps needing one. It keeps its label, read when the write runs,
   * so one filed meanwhile stays. */
  edit(
    id: string,
    change: Readonly<{
      notBefore: number | undefined;
      note: string | undefined;
    }>,
    guard?: WriteGuard,
  ): Promise<void>;
  /** Moves a reminder to another label, or to none when undefined. */
  relabel(
    id: string,
    label: string | undefined,
    guard?: WriteGuard,
  ): Promise<void>;
  /** Files an unlabeled pending item under a suggested label, in one write.
   * `revision` is the item's `eventId` when the suggestion was asked for: at
   * that revision an undated item also takes the suggested due time. A newer
   * head is the user's edit, such as a due time set or cleared since, so it
   * keeps its due time and takes only the label. A closed or labeled item
   * stays as it is, so a suggestion never undoes the user's edits. */
  suggest(
    id: string,
    revision: string,
    suggestion: Readonly<{ label: string; notBefore?: number }>,
  ): Promise<void>;
  complete(id: string): Promise<void>;
  cancel(id: string): Promise<void>;
  /** Makes a done or cancelled reminder pending again, without a due time. */
  restore(id: string, guard?: WriteGuard): Promise<void>;
  /** Hides the done and cancelled items among `ids` from snapshots now, and
   * deletes them from the relay once `delayMs` passes (15 seconds unless
   * given) or `commitNow()` runs, unless `undo()` comes first. `onCommit` runs
   * at most once, when the window ends, which is at once when nothing is
   * held. Pending items, unknown ids and ids another removal holds are left
   * out, and a store whose session ended holds nothing. Deletions go out one
   * at a time, paced under the relay's request budget. */
  scheduleRemoval(
    ids: readonly string[],
    options?: Readonly<{ delayMs?: number; onCommit?: () => void }>,
  ): ScheduledRemoval;
}>;

/** A NIP-09 deletion of a reminder, as NIP-ER defines it: kind 5 with `k`
 * 30300. The relay delivers the viewer's own only to the viewer. */
export const isReminderDeletion = (event: Pick<RelayEvent, "kind" | "tags">) =>
  event.kind === 5 &&
  event.tags.some(
    ([name, value]) => name === "k" && value === String(REMINDER_KIND),
  );

/** Mirrors the relay's validator: ASCII digits, no leading zero, safe integer. */
export function parseNotBefore(raw: string | undefined): number | undefined {
  if (!raw || !/^(0|[1-9][0-9]*)$/.test(raw)) return undefined;
  const value = Number(raw);
  return value <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

const text = (value: unknown): value is string => typeof value === "string";
/** Mirrors the native validator: 1-64 of `a-z`, `0-9` and `-`. */
export const isLabelId = (value: unknown): value is string =>
  text(value) && /^[a-z0-9-]{1,64}$/.test(value);

/** Off-shape plaintext fails closed, as NIP-ER requires. */
export function parseReminder(
  event: RelayEvent,
  content: unknown,
): Reminder | undefined {
  const id = event.tags.find(([name]) => name === "d")?.[1];
  if (!id || !content || typeof content !== "object" || Array.isArray(content))
    return undefined;
  const data = content as Record<string, unknown>;
  const status = data.status;
  if (status !== "pending" && status !== "done" && status !== "cancelled")
    return undefined;
  if (data.note !== undefined && !text(data.note)) return undefined;
  if (data.label !== undefined && !isLabelId(data.label)) return undefined;
  let target: ReminderTarget | undefined;
  if (data.target !== undefined) {
    const t = data.target as Record<string, unknown> | null;
    if (
      !t ||
      typeof t !== "object" ||
      !text(t.eventId) ||
      !text(t.channelId) ||
      !text(t.preview) ||
      !text(t.authorPubkey)
    )
      return undefined;
    target = Object.freeze({
      eventId: t.eventId,
      channelId: t.channelId,
      preview: t.preview,
      authorPubkey: t.authorPubkey,
    });
  }
  if (!target && !data.note) return undefined;
  // Undated items count as saved, so a due time that can't be read must not
  // quietly become one: more than one tag, or one that doesn't parse, is
  // malformed, as the relay judges it.
  const due = event.tags.filter(([name]) => name === "not_before");
  if (due.length > 1) return undefined;
  const notBefore = parseNotBefore(due[0]?.[1]);
  if (due.length && notBefore === undefined) return undefined;
  return Object.freeze({
    id,
    eventId: event.id,
    createdAt: event.created_at,
    status,
    ...(notBefore !== undefined ? { notBefore } : {}),
    ...(target ? { target } : {}),
    ...(text(data.note) ? { note: data.note } : {}),
    ...(isLabelId(data.label) ? { label: data.label } : {}),
  });
}

function randomD() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

// Status is encrypted, so every head must be read to find the pending ones.
// Handled ones carry a 30-90 day `expiration` the relay does not enforce yet,
// so the list grows with use: a few reminders a day reaches 2,000 heads in
// under two years. Past the bound the read is partial: the newest heads show
// under "Some reminders could not be loaded", older ones stay hidden, the
// plugin's saved check time stays put (so reminders due since then notify
// again each launch), and every refresh walks all the pages again. Fifty pages
// keeps that safety net, which the cursor guard already backs, out of an
// everyday user's reach.
const PAGE = 200;
const MAX_PAGES = 50;

const now = () => Math.floor(Date.now() / 1000);
/** Completed records expire 30–90 days out, randomized (NIP-ER). */
const expiration = () => now() + (30 + Math.floor(Math.random() * 60)) * 86_400;

/** The undo window a removal gets unless its caller names one. */
export const REMOVAL_DELAY_MS = 15_000;
// The relay takes one target per deletion, and every read and write shares
// one request budget per person, which pauses the whole lane once spent.
// Thirty a minute is a tenth of its default, so a clear never crowds out the
// rest of the app.
const DELETION_INTERVAL_MS = 2_000;
// A deletion the relay asked to wait for, or that never left this device, is
// sent again after the pause, a few times, before it counts as failed.
const NOT_SENT_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
const NOT_SENT_ATTEMPTS = 8;
// The relay stores an event dated up to `MAX_TIMESTAMP_DRIFT_SECS` (900) off its
// own clock (block/buzz `crates/buzz-relay/src/handlers/ingest.rs`), so a
// catch-up reads that far back, plus a minute for this device's clock, as live
// resumes do.
const CATCH_UP_LAG_S = 900 + 60;
/** "retry in Ns", as the relay and the request lane word a pause. */
const retryHintMs = (error: unknown) => {
  const seconds =
    error instanceof Error
      ? /retry in (\d+)s/.exec(error.message)?.[1]
      : undefined;
  return seconds === undefined ? 0 : (Number(seconds) + 1) * 1000;
};

export function createReminders(options: {
  viewer: string;
  host: ReminderHost;
  query(filters: ReadFilter[], signal: AbortSignal): Promise<RelayEvent[]>;
  publish(event: RelayEvent, signal: AbortSignal): Promise<unknown>;
  /** Proven non-delivery that is safe to send again, such as a paused lane. */
  isNotSent?(error: unknown): boolean;
  signal: AbortSignal;
}) {
  const { viewer, host, signal } = options;
  const heads = new Map<string, Reminder>();
  /** Items a removal holds or is deleting; snapshots leave them out. */
  const hidden = new Set<string>();
  /** When each coordinate seen deleted was deleted, so a read or replay
   * already under way can't bring back a version from before then. */
  const removedAt = new Map<string, number>();
  const tombstone = (id: string, createdAt: number) =>
    removedAt.set(id, Math.max(removedAt.get(id) ?? 0, createdAt));
  /** The same for each version deleted by event ID, which may still be in a
   * read or decode when its deletion lands. */
  const removedEvents = new Map<string, number>();
  const listeners = new Set<() => void>();
  let state: RemindersState = Object.freeze({
    status: "loading",
    hydrated: false,
    reminders: [],
  });
  let loading: Promise<void> | undefined;
  // Until the live connection is established, and again from each drop, no read
  // can mark the list ready (a failed one still reports `ready` with `error`,
  // which never counts as complete). Recovery bumps the generation, so only a
  // read started after (re-)establishment can. Offline reads still load the list.
  let offline = true;
  let generation = 0;
  let refreshController: AbortController | undefined;
  let loadingGeneration = -1;
  /** The list was complete when the connection dropped. */
  let resumable = false;
  /** Live edits still decoding. */
  const receiving = new Set<Promise<void>>();
  /** A live edit failed to decode since the last full read started. */
  let lost = false;
  /** Every deletion dated before this, less the lag, has reached this store. It
   * starts with the store, since a head the store learns of can only be deleted
   * after, and moves to the start of each catch-up that finishes. Not to when a
   * drop is noticed: after a sleep that's on waking, past what was missed. */
  let caughtUpAt = now();
  /** The connection dropped since the last catch-up finished, and how often. */
  let dropped = false;
  let drops = 0;
  let catchingUp = false;
  const publishState = (
    next: Omit<RemindersState, "reminders" | "hydrated">,
    hydrated = state.hydrated,
  ) => {
    state = Object.freeze({
      ...next,
      hydrated,
      reminders: freezeArray(
        [...heads.values()].filter((reminder) => !hidden.has(reminder.id)),
      ),
    });
    for (const listener of listeners) listener();
  };
  // A save or live edit changes the list, not the state of the last read.
  const publishChange = () =>
    publishState({
      status: state.status === "error" ? "ready" : state.status,
      ...(state.error ? { error: state.error } : {}),
    });
  // The relay's replaceable rule: newest created_at wins, then the lowest event id.
  const merge = (reminder: Reminder) => {
    if (
      (removedAt.get(reminder.id) ?? -1) >= reminder.createdAt ||
      (removedEvents.get(reminder.eventId) ?? -1) >= reminder.createdAt
    )
      return false;
    const current = heads.get(reminder.id);
    if (
      current &&
      (current.createdAt > reminder.createdAt ||
        (current.createdAt === reminder.createdAt &&
          current.eventId <= reminder.eventId))
    )
      return false;
    heads.set(reminder.id, reminder);
    return true;
  };
  async function accept(events: readonly RelayEvent[]) {
    // An event already held as a head (the one past the previous page, a live
    // echo of an own write) decodes to the head it is; skip the decrypt.
    const held = (event: RelayEvent) => {
      const d = event.tags.find(([name]) => name === "d")?.[1];
      return d !== undefined && heads.get(d)?.eventId === event.id;
    };
    const own = events.filter(
      (event) =>
        event.kind === REMINDER_KIND && event.pubkey === viewer && !held(event),
    );
    if (!own.length) return false;
    const byId = new Map(own.map((event) => [event.id, event]));
    const decoded = await host.decode(own, signal);
    signal.throwIfAborted();
    let changed = false;
    for (const { eventId, content } of decoded) {
      const event = byId.get(eventId);
      const reminder = event && parseReminder(event, content);
      if (reminder && merge(reminder)) changed = true;
    }
    return changed;
  }
  // Edits to one coordinate run in order, each building on the previous result.
  const queues = new Map<string, Promise<void>>();
  function replace(
    id: string,
    next: (
      current: Reminder,
    ) => Omit<ReminderIntent, "d" | "createdAt"> | undefined,
    guard?: WriteGuard,
  ) {
    const run = (queues.get(id) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const current = heads.get(id);
        if (!current) throw new Error("Reminder not found");
        const intent = next(current);
        if (!intent) return;
        await write(
          {
            ...intent,
            d: id,
            createdAt: Math.max(now(), current.createdAt + 1),
          },
          guard,
        );
      });
    queues.set(id, run);
    void run
      .finally(() => {
        if (queues.get(id) === run) queues.delete(id);
      })
      .catch(() => {});
    return run;
  }
  async function write(intent: ReminderIntent, guard?: WriteGuard) {
    guard?.();
    const event = await host.sign(intent, signal);
    guard?.();
    await options.publish(event, signal);
    if (await accept([event])) publishChange();
  }
  /** The viewer's own deletions, live from another device or replayed: a
   * coordinate deletion removes every version dated at or before it, and an
   * event deletion removes that version. */
  function applyDeletions(events: readonly RelayEvent[]) {
    const coordinate = `${REMINDER_KIND}:${viewer}:`;
    let changed = false;
    for (const event of events) {
      if (event.pubkey !== viewer || !isReminderDeletion(event)) continue;
      for (const [name, value] of event.tags) {
        if (!value) continue;
        const d =
          name === "a" && value.startsWith(coordinate)
            ? value.slice(coordinate.length)
            : undefined;
        if (d) tombstone(d, event.created_at);
        if (name === "e")
          removedEvents.set(
            value,
            Math.max(removedEvents.get(value) ?? 0, event.created_at),
          );
        const reminder =
          d !== undefined
            ? heads.get(d)
            : name === "e"
              ? [...heads.values()].find((head) => head.eventId === value)
              : undefined;
        if (reminder && reminder.createdAt <= event.created_at) {
          if (d === undefined) tombstone(reminder.id, reminder.createdAt);
          heads.delete(reminder.id);
          changed = true;
        }
      }
    }
    return changed;
  }
  /** Reads, in full, the viewer's deletions since the last catch-up. The live
   * replay can stop short of them: its limit counts every deletion the viewer
   * sent, and the relay applies `#k` only after that limit. Asked by kind and
   * author alone, a page shorter than the limit is the end. */
  function catchUpDeletions() {
    if (!dropped || catchingUp) return;
    catchingUp = true;
    const seen = drops;
    const startedAt = now();
    const since = caughtUpAt - CATCH_UP_LAG_S;
    void (async () => {
      let cursor: { until: number; before_id: string } | undefined;
      // One stopped by the page bound or the cursor guard never reaches the
      // oldest deletions, and each reconnect reads the same pages again.
      for (let pages = 1; pages <= MAX_PAGES; pages++) {
        const events = await retryRead(
          (readSignal) =>
            options.query(
              [
                {
                  kinds: [5],
                  authors: [viewer],
                  since,
                  limit: PAGE + 1,
                  ...cursor,
                },
              ],
              readSignal,
            ),
          signal,
        );
        if (signal.aborted) return;
        if (applyDeletions(events)) publishChange();
        const ordered = [...events].sort(
          (a, b) =>
            b.created_at - a.created_at ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
        if (ordered.length <= PAGE) {
          caughtUpAt = startedAt;
          if (drops === seen) dropped = false;
          return;
        }
        const last = ordered[PAGE - 1];
        if (
          !last ||
          (cursor &&
            (last.created_at > cursor.until ||
              (last.created_at === cursor.until &&
                last.id <= cursor.before_id)))
        )
          return;
        cursor = { until: last.created_at, before_id: last.id };
      }
    })()
      // Left for the next reconnect.
      .catch(() => {})
      .finally(() => {
        catchingUp = false;
        // It dropped and came back while this read was under way.
        if (drops !== seen && !offline && !signal.aborted) catchUpDeletions();
      });
  }
  type Deletion = Readonly<{
    id: string;
    /** The head the removal was scheduled against; a newer one is another
     * device's edit or restore. */
    version: Promise<string | undefined>;
    settle(outcome: keyof RemovalResult): void;
  }>;
  const deletions: Deletion[] = [];
  let draining = false;
  let lastSent = -Infinity;
  /** Waits `ms`, or until the session ends, so a drain cut off mid-backoff
   * settles at once. */
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  async function drain() {
    if (draining) return;
    draining = true;
    try {
      for (let next = deletions.shift(); next; next = deletions.shift())
        await deleteOne(next);
    } finally {
      draining = false;
    }
  }
  async function deleteOne(deletion: Deletion) {
    const { id } = deletion;
    const version = await deletion.version;
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) return deletion.settle("failed");
      // Paced on the monotonic clock, so a wall-clock step can't stall it.
      const wait = lastSent + DELETION_INTERVAL_MS - performance.now();
      if (wait > 0) await pause(wait);
      if (signal.aborted) return deletion.settle("failed");
      const current = heads.get(id);
      // Already gone, here and so on the relay: nothing is left to delete.
      if (!current) return deletion.settle("deleted");
      if (current.eventId !== version || current.status === "pending")
        return deletion.settle("kept");
      if (!host.signDeletion) return deletion.settle("failed");
      lastSent = performance.now();
      try {
        // Signed just before it goes: the relay refuses events far from its
        // clock, and this one must not predate the head it removes.
        const event = await host.signDeletion(
          { d: id, createdAt: Math.max(now(), current.createdAt) },
          signal,
        );
        // Another device's restore or edit can land while the host signs. It
        // wins, as one that landed before signing does.
        const latest = heads.get(id);
        if (latest && latest.eventId !== version)
          return deletion.settle("kept");
        await options.publish(event, signal);
        tombstone(id, event.created_at);
        const head = heads.get(id);
        if (head && head.createdAt <= event.created_at) heads.delete(id);
        return deletion.settle(head && heads.has(id) ? "kept" : "deleted");
      } catch (error) {
        if (
          !signal.aborted &&
          options.isNotSent?.(error) &&
          attempt + 1 < NOT_SENT_ATTEMPTS
        ) {
          await pause(
            Math.max(
              NOT_SENT_DELAYS_MS[
                Math.min(attempt, NOT_SENT_DELAYS_MS.length - 1)
              ] ?? 0,
              retryHintMs(error),
            ),
          );
          continue;
        }
        return deletion.settle("failed");
      }
    }
  }
  // `label` is explicit: passing undefined removes it.
  const content = (
    current: Reminder,
    status: ReminderStatus,
    label: string | undefined,
  ) => ({
    ...(current.target ? { target: current.target } : {}),
    ...(current.note !== undefined ? { note: current.note } : {}),
    status,
    ...(label !== undefined ? { label } : {}),
  });

  const capability: Reminders = Object.freeze({
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    refresh() {
      if (loading && loadingGeneration === generation) return loading;
      const current = generation;
      const controller = new AbortController();
      refreshController = controller;
      const readSignal = AbortSignal.any([signal, controller.signal]);
      loadingGeneration = current;
      lost = false;
      if (state.status !== "loading") publishState({ status: "loading" });
      let read: Promise<void> | undefined;
      read = (async () => {
        try {
          let cursor: { until: number; before_id: string } | undefined;
          for (let pages = 1; ; pages++) {
            const events = await retryRead(
              (signal) =>
                options.query(
                  [
                    {
                      kinds: [REMINDER_KIND],
                      authors: [viewer],
                      limit: PAGE + 1,
                      ...cursor,
                    },
                  ],
                  signal,
                ),
              readSignal,
            );
            // A disposed session's late reply, even an empty one, proves nothing.
            if (signal.aborted) return;
            // Relay query order is time descending, then ID ascending (also at
            // ties), compared as the relay and `merge` do. One event past the
            // page tells a full page from the end of the list; it lands now and
            // heads the next page, where `accept` already holds it.
            const ordered = [...events].sort(
              (a, b) =>
                b.created_at - a.created_at ||
                (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
            );
            const more = ordered.length > PAGE;
            const changed = await accept(events);
            if (signal.aborted || current !== generation) return;
            // Earlier pages show while later ones load; only the last can end it.
            if (!more && !offline) publishState({ status: "ready" }, true);
            else if (changed || !state.hydrated)
              publishState({ status: "loading" }, true);
            if (!more) return;
            if (pages === MAX_PAGES)
              throw new Error("Too many reminders to load");
            const last = ordered[PAGE - 1];
            if (
              !last ||
              (cursor &&
                (last.created_at > cursor.until ||
                  (last.created_at === cursor.until &&
                    last.id <= cursor.before_id)))
            )
              throw new Error("Reminder paging did not advance");
            cursor = { until: last.created_at, before_id: last.id };
          }
        } catch (error) {
          if (signal.aborted || current !== generation) return;
          publishState({
            status: heads.size ? "ready" : "error",
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          if (loading === read) loading = undefined;
          if (refreshController === controller) refreshController = undefined;
        }
      })();
      loading = read;
      return loading;
    },
    async create(target, notBefore, note, label, guard) {
      const trimmed = note?.trim();
      if (!target && !trimmed)
        throw new Error("A saved item needs a message or a note");
      const d = randomD();
      await write(
        {
          d,
          createdAt: now(),
          ...(notBefore !== undefined ? { notBefore } : {}),
          content: {
            ...(target ? { target } : {}),
            ...(trimmed ? { note: trimmed } : {}),
            status: "pending",
            ...(label !== undefined ? { label } : {}),
          },
        },
        guard,
      );
      return d;
    },
    snooze: (id, notBefore, guard) =>
      replace(
        id,
        (current) => ({
          ...(notBefore !== undefined ? { notBefore } : {}),
          content: content(current, "pending", current.label),
        }),
        guard,
      ),
    edit: (id, change, guard) =>
      replace(
        id,
        (current) => {
          const { notBefore, note } = change;
          const { label } = current;
          const trimmed = note?.trim();
          if (!current.target && !trimmed)
            throw new Error("A saved item needs a message or a note");
          return {
            ...(notBefore !== undefined ? { notBefore } : {}),
            content: {
              ...(current.target ? { target: current.target } : {}),
              ...(trimmed ? { note: trimmed } : {}),
              status: "pending",
              ...(label !== undefined ? { label } : {}),
            },
          };
        },
        guard,
      ),
    relabel: (id, label, guard) =>
      replace(
        id,
        (current) =>
          current.status === "pending"
            ? {
                ...(current.notBefore !== undefined
                  ? { notBefore: current.notBefore }
                  : {}),
                content: content(current, "pending", label),
              }
            : {
                expiration: expiration(),
                content: content(current, current.status, label),
              },
        guard,
      ),
    async suggest(id, revision, { label, notBefore }) {
      // The user didn't start this write, so it must not replace an edit from
      // another device that hasn't reached this one: read the relay's head
      // for the item first.
      const latest = await retryRead(
        (readSignal) =>
          options.query(
            [
              {
                kinds: [REMINDER_KIND],
                authors: [viewer],
                "#d": [id],
                limit: 1,
              },
            ],
            readSignal,
          ),
        signal,
      );
      if (await accept(latest)) publishChange();
      return replace(id, (current) => {
        // Only onto an unlabeled pending item: one closed or labeled since,
        // here or on another device, stays as it is.
        if (current.status !== "pending" || current.label !== undefined)
          return undefined;
        // A newer head keeps the due time the user gave it, or took away.
        const due =
          current.eventId === revision
            ? (current.notBefore ?? notBefore)
            : current.notBefore;
        return {
          ...(due !== undefined ? { notBefore: due } : {}),
          content: content(current, "pending", label),
        };
      });
    },
    restore: (id, guard) =>
      replace(
        id,
        (current) => ({
          content: content(current, "pending", current.label),
        }),
        guard,
      ),
    complete: (id) =>
      replace(id, (current) => ({
        expiration: expiration(),
        content: content(current, "done", current.label),
      })),
    cancel: (id) =>
      replace(id, (current) => ({
        expiration: expiration(),
        content: content(current, "cancelled", current.label),
      })),
    scheduleRemoval(ids, { delayMs = REMOVAL_DELAY_MS, onCommit } = {}) {
      // A store whose session ended holds nothing, so a stale caller's retry
      // ends at once instead of failing again.
      const held = signal.aborted
        ? []
        : [...new Set(ids)].filter((id) => {
            const reminder = heads.get(id);
            return reminder && reminder.status !== "pending" && !hidden.has(id);
          });
      // Versions as of the edits already queued here, so one of this
      // device's own edits isn't taken for another device's.
      const versions = new Map(
        held.map((id) => [
          id,
          (queues.get(id) ?? Promise.resolve())
            .catch(() => {})
            .then(() => heads.get(id)?.eventId),
        ]),
      );
      const outcomes: Record<keyof RemovalResult, string[]> = {
        deleted: [],
        failed: [],
        kept: [],
      };
      let finish!: () => void;
      const done = new Promise<RemovalResult>((resolve) => {
        finish = () =>
          resolve(
            Object.freeze({
              deleted: freezeArray(outcomes.deleted),
              failed: freezeArray(outcomes.failed),
              kept: freezeArray(outcomes.kept),
            }),
          );
      });
      let phase: "held" | "committed" | "undone" = "held";
      let timer: ReturnType<typeof setTimeout> | undefined;
      for (const id of held) hidden.add(id);
      if (held.length) publishChange();
      const commitNow = () => {
        if (phase !== "held") return;
        phase = "committed";
        clearTimeout(timer);
        let remaining = held.length;
        if (!remaining) finish();
        for (const id of held)
          deletions.push(
            Object.freeze({
              id,
              version: versions.get(id) ?? Promise.resolve(undefined),
              settle(outcome: keyof RemovalResult) {
                hidden.delete(id);
                outcomes[outcome].push(id);
                publishChange();
                if (--remaining === 0) finish();
              },
            }),
          );
        if (remaining) void drain();
        // Last, so a caller that closes its toast here, and so calls
        // `commitNow()` again, finds the window already ended.
        onCommit?.();
      };
      const removal: ScheduledRemoval = Object.freeze({
        undo() {
          if (phase !== "held") return false;
          phase = "undone";
          clearTimeout(timer);
          for (const id of held) hidden.delete(id);
          if (held.length) publishChange();
          finish();
          return true;
        },
        commitNow,
        done,
      });
      // With nothing held there is nothing to undo, so the window ends now.
      if (delayMs > 0 && held.length) timer = setTimeout(commitNow, delayMs);
      else commitNow();
      return removal;
    },
  });
  function recover() {
    resumable = false;
    offline = false;
    generation++;
    refreshController?.abort();
    catchUpDeletions();
    return capability.refresh();
  }
  return {
    capability,
    /** The connection dropped: the list is stale until `recover()`'s read lands. */
    stale() {
      dropped = true;
      drops++;
      offline = true;
      resumable =
        state.status === "ready" &&
        !state.error &&
        state.hydrated &&
        !loading &&
        !lost;
      if (state.status !== "loading") publishState({ status: "loading" });
    },
    /** The membership route resumed from its cursor and its replay ended
     * under the limit, so it carried every edit made since the drop. A list
     * that was complete before the drop is complete again once those edits
     * are decoded; any other list reads again as `recover()` does. */
    resume() {
      // The replay carried every edit since the drop, but maybe not every
      // deletion.
      catchUpDeletions();
      if (!resumable || loading) return recover();
      resumable = false;
      offline = false;
      const current = ++generation;
      return Promise.allSettled([...receiving]).then(() => {
        // A second drop while the edits decode leaves the list stale again.
        if (signal.aborted || current !== generation || loading || offline)
          return;
        // An edit the replay carried but that failed to decode is read again.
        if (lost) void recover();
        else publishState({ status: "ready" }, true);
      });
    },
    /** The connection is (re-)established: start the read that ends the outage. */
    recover,
    /** Live delivery from another device; failures leave the last good list. */
    receive(events: readonly RelayEvent[]) {
      if (applyDeletions(events)) publishChange();
      const run = accept(events)
        .then((changed) => {
          if (changed) publishChange();
        })
        .catch(() => {
          lost = true;
        })
        .finally(() => receiving.delete(run));
      receiving.add(run);
    },
  };
}
