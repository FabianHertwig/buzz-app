/**
 * One community's `/buzz/v1` activity list for one viewer: the rows, the
 * marker, the last totals the relay sent, and the writes that change them.
 * It follows `docs/buzz-v1-activity.md` "What a client does" in block/buzz:
 * a first page fills the list, a `since` read keeps it current, and the list
 * and marker survive restarts so a start is a `since` read.
 */

import {
  ACTIVITY_MAX_INTENTS,
  activityQuery,
  activityRowWire,
  intentWire,
  parseActivityPage,
  parseIntentResponse,
  type ActivityApiHost,
  type ActivityPage,
  type ActivityRow,
  type ActivityTotals,
  type ReadIntent,
} from "./activity-api";
import type { ActivityStorage } from "./activity-storage";

/** `empty`: never loaded. `stale`: the last read failed; the rows shown are
 * the last good ones. */
export type ActivityStatus = "empty" | "loading" | "ready" | "stale";

export type ActivityState = Readonly<{
  status: ActivityStatus;
  rows: ReadonlyMap<string, ActivityRow>;
  totals: ActivityTotals | null;
}>;

/** The first-page fill stops after this many pages; a list this long is
 * still useful, and `since` keeps what it holds current. */
const FILL_PAGES = 20;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 5 * 60_000;
/** The longest `Retry-After` honoured, so a huge one can't overflow a timer
 * into an immediate retry. */
const RETRY_AFTER_MAX_MS = 60 * 60_000;
const CONVERSATIONS = new Set(["channel", "dm", "solo"]);

export const activityRowKey = (row: Pick<ActivityRow, "kind" | "id">) =>
  `${row.kind}:${row.id}`;

class ActivityReadError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number,
  ) {
    super(`Relay read state failed (${status})`);
  }
}

/** `Retry-After` in seconds or as an HTTP date; 0 when absent or unreadable. */
function retryAfter(response: Response, now: number) {
  const value = response.headers.get("retry-after");
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

/** The saved list, parsed again as a relay page, or undefined when it is
 * missing or unreadable (the next start reads page one). */
function loadSaved(storage: ActivityStorage): ActivityPage | undefined {
  try {
    const raw = storage.load() as Record<string, unknown> | undefined;
    if (raw?.v !== 1 || typeof raw.marker !== "string") return;
    return parseActivityPage({
      rows: raw.rows,
      totals: raw.totals,
      marker: raw.marker,
    });
  } catch {
    return;
  }
}

export type ActivityStoreOptions = Readonly<{
  host: ActivityApiHost;
  storage: ActivityStorage;
  now?: () => number;
  random?: () => number;
}>;

/** A live message as the contract's client rule reads it. */
export type LiveActivityMessage = Readonly<{
  channelId: string;
  id: string;
  pubkey: string;
  createdAt: number;
  rootId?: string | undefined;
  broadcast: boolean;
  agents: boolean;
  own: boolean;
}>;

/** The row an intent leaves until the relay answers. */
function optimistic(intent: ReadIntent, row: ActivityRow): ActivityRow {
  switch (intent.type) {
    case "mark_through":
      return { ...row, unread: false };
    case "mark_unread":
      // A muted row is never unread; the flag shows once it is unmuted.
      return { ...row, unread: !row.muted };
    default:
      return row;
  }
}

/** The rows and totals in memory, and every local change to them. Totals
 * move with a row's unread between relay reads; the next read's totals
 * replace the estimate. */
class ActivityList {
  rows: Map<string, ActivityRow>;
  totals: ActivityTotals | null;
  marker: string | null;

  constructor(page?: ActivityPage) {
    this.rows = new Map(page?.rows.map((row) => [activityRowKey(row), row]));
    this.totals = page?.totals ?? null;
    this.marker = page?.marker ?? null;
  }

  put(next: ActivityRow, estimate: boolean) {
    const key = activityRowKey(next);
    if (estimate) this.adjust(this.rows.get(key), next);
    this.rows.set(key, next);
  }

  private adjust(previous: ActivityRow | undefined, next: ActivityRow) {
    const current = this.totals;
    if (!current || previous?.unread === next.unread) return;
    const row = next.unread ? next : previous;
    if (!row) return;
    const count = current[row.kind] + (next.unread ? 1 : -1);
    this.totals = Object.freeze({ ...current, [row.kind]: Math.max(0, count) });
  }

  /** A removed conversation takes its threads with it. */
  private drop(entry: Readonly<{ kind: string; id: string }>) {
    this.rows.delete(`${entry.kind}:${entry.id}`);
    if (!CONVERSATIONS.has(entry.kind)) return;
    for (const [key, row] of this.rows)
      if (row.kind === "thread" && row.channelId === entry.id)
        this.rows.delete(key);
  }

  apply(page: ActivityPage) {
    for (const row of page.rows) this.put(row, false);
    for (const entry of page.removed) this.drop(entry);
    if (page.totals) this.totals = page.totals;
    if (page.marker) this.marker = page.marker;
  }

  conversationKey(channelId: string) {
    return [...CONVERSATIONS]
      .map((kind) => `${kind}:${channelId}`)
      .find((key) => this.rows.has(key));
  }

  private targetKey(intent: ReadIntent) {
    return intent.target.rootId
      ? `thread:${intent.target.rootId}`
      : this.conversationKey(intent.target.channelId);
  }

  /** The listed row `intent` targets, if any. */
  rowFor(intent: ReadIntent) {
    const key = this.targetKey(intent);
    return key ? this.rows.get(key) : undefined;
  }

  /** Applies `intent` to its row, if listed; returns the row it had. */
  intend(intent: ReadIntent) {
    const row = this.rowFor(intent);
    if (!row) return;
    this.put(optimistic(intent, row), true);
    return row;
  }

  clone() {
    const copy = new ActivityList();
    copy.rows = new Map(this.rows);
    copy.totals = this.totals;
    copy.marker = this.marker;
    return copy;
  }

  /** Your own post moves your read position to it; anyone else's makes an
   * unmuted row unread. True when a listed row changed. */
  observe(message: LiveActivityMessage, at: number) {
    const thread =
      !!message.rootId && this.touch(`thread:${message.rootId}`, message, at);
    const timeline = !message.rootId || message.broadcast;
    const conversation =
      timeline &&
      !message.agents &&
      this.touch(this.conversationKey(message.channelId), message, at);
    return thread || conversation;
  }

  private touch(
    key: string | undefined,
    message: LiveActivityMessage,
    at: number,
  ) {
    const row = key ? this.rows.get(key) : undefined;
    if (!row) return false;
    const { id, pubkey, createdAt } = message;
    const unread = !message.own && (row.unread || !row.muted);
    this.put({ ...row, at, preview: { id, pubkey, createdAt }, unread }, true);
    return true;
  }

  wire() {
    return [...this.rows.values()].map(activityRowWire);
  }
}

/** Whether a held mark still shows on `row`: a `mark_through` reads its row
 * only while the row's preview is the message it marked, or the one the row
 * showed when it was made. A newer message, live or from a read, is unread. */
function stillShown(
  intent: ReadIntent,
  shown: string | undefined,
  row: ActivityRow | undefined,
) {
  if (intent.type !== "mark_through") return true;
  const preview = row?.preview?.id;
  return !preview || preview === intent.messageId || preview === shown;
}

/** Marks `send` holds until the one-time NIP-RS carryover settles (block/buzz
 * `docs/buzz-v1-activity.md` "Moving over from NIP-RS", item 4): the relay
 * closes an account's carryover on its first mark, so a mark sent before it
 * would lose the person's NIP-RS unread for good, even after the flag goes off
 * again. They show over the relay's rows, so a read never undoes one, and are
 * never saved: what is saved is what the relay holds. */
class HeldMarks {
  private marks: Readonly<{
    intent: ReadIntent;
    shown: string | undefined;
  }>[] = [];

  add(intents: readonly ReadIntent[], list: ActivityList) {
    for (const intent of intents)
      this.marks.push({ intent, shown: list.rowFor(intent)?.preview?.id });
  }

  /** The held marks, in the order asked; none are held after. */
  take() {
    const intents = this.marks.map(({ intent }) => intent);
    this.marks = [];
    return intents;
  }

  clear() {
    this.marks = [];
  }

  /** `list`, or a copy of it with every held mark that still shows applied. */
  over(list: ActivityList) {
    if (!this.marks.length) return list;
    const view = list.clone();
    for (const { intent, shown } of this.marks)
      if (stillShown(intent, shown, view.rowFor(intent))) view.intend(intent);
    return view;
  }
}

/** When a failed read may run again: exponential backoff with jitter, or
 * the relay's `Retry-After` when that is longer. */
function retryDelay(error: unknown, failures: number, random: () => number) {
  const backoff = Math.min(
    BACKOFF_MAX_MS,
    BACKOFF_BASE_MS * 2 ** (failures - 1),
  );
  const asked = error instanceof ActivityReadError ? error.retryAfterMs : 0;
  const capped = Math.min(RETRY_AFTER_MAX_MS, asked);
  return Math.max(capped, backoff * (0.5 + random() / 2));
}

export class ActivityStore {
  private readonly host: ActivityApiHost;
  private readonly storage: ActivityStorage;
  private readonly now: () => number;
  private readonly random: () => number;
  private list: ActivityList;
  private status: ActivityStatus;
  private failures = 0;
  private retryAt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private reading: Promise<void> | undefined;
  private again = false;
  private closed = false;
  /** Bumped by `clear`, so a read or write begun before it is dropped. */
  private epoch = 0;
  private writing: Promise<unknown> = Promise.resolve();
  /** The carryover has settled, so marks go out. Nothing in this build
   * settles it yet, so outside tests no mark leaves. */
  private carried = false;
  private held = new HeldMarks();
  private state: ActivityState | undefined;
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<() => void>();

  constructor({ host, storage, now, random }: ActivityStoreOptions) {
    this.host = host;
    this.storage = storage;
    this.now = now ?? Date.now;
    this.random = random ?? Math.random;
    const saved = loadSaved(storage);
    this.list = new ActivityList(saved);
    this.status = saved ? "ready" : "empty";
  }

  /** A copy per change, so a consumer can compare snapshots by identity. */
  snapshot = (): ActivityState => {
    if (this.state) return this.state;
    const view = this.held.over(this.list);
    this.state = Object.freeze({
      status: this.status,
      rows: new Map(view.rows),
      totals: view.totals,
    });
    return this.state;
  };

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private emit() {
    this.state = undefined;
    if (this.closed) return;
    for (const listener of [...this.listeners]) listener();
  }

  private persist() {
    if (this.closed || this.list.marker === null) return;
    this.storage.save({
      v: 1,
      marker: this.list.marker,
      rows: this.list.wire(),
      totals: this.list.totals,
    });
  }

  private async request(path: string, body?: unknown) {
    const response = await this.host.request(path, body, this.lifetime.signal);
    if (!response.ok)
      throw new ActivityReadError(
        response.status,
        retryAfter(response, this.now()),
      );
    return response.json() as Promise<unknown>;
  }

  private async readPage(read: Parameters<typeof activityQuery>[0]) {
    return parseActivityPage(await this.request(activityQuery(read)));
  }

  /** Page one and its followers into a fresh list. */
  private async fill() {
    const first = await this.readPage({});
    const list = new ActivityList(first);
    let page = first;
    for (let pages = 1; page.next && pages < FILL_PAGES; pages++) {
      page = await this.readPage({ before: page.next });
      list.apply({ ...page, totals: null, marker: null });
    }
    return list;
  }

  /** The list after one read: `list` with a `since` page applied, or a
   * fresh one from page one. */
  private async readOnce(list: ActivityList) {
    if (list.marker !== null) {
      const page = await this.readPage({ since: list.marker });
      if (!page.reset) {
        list.apply(page);
        return list;
      }
    }
    return this.fill();
  }

  private failed(error: unknown) {
    this.failures++;
    const wait = retryDelay(error, this.failures, this.random);
    this.retryAt = this.now() + wait;
    const known = this.list.rows.size || this.list.marker !== null;
    this.status = known ? "stale" : "empty";
    clearTimeout(this.retryTimer);
    // Timers can fire a little early against the clock: this read is due.
    this.retryTimer = setTimeout(() => {
      this.retryAt = 0;
      void this.sync();
    }, wait);
  }

  private async readAndApply() {
    const epoch = this.epoch;
    try {
      const next = await this.readOnce(this.list);
      // Cleared or closed meanwhile: this read was for what came before.
      if (this.closed || epoch !== this.epoch) return;
      this.list = next;
      this.failures = 0;
      this.retryAt = 0;
      this.status = "ready";
      this.persist();
    } catch (error) {
      if (this.closed || epoch !== this.epoch) return;
      this.failed(error);
      this.again = false;
    }
  }

  private async run() {
    do {
      this.again = false;
      if (this.status === "empty") this.status = "loading";
      this.emit();
      await this.readAndApply();
      this.emit();
    } while (this.again && !this.closed);
  }

  /** Reads `since` (or page one with no marker). Concurrent calls share one
   * read, plus one more after it when asked meanwhile. Waits out a backoff. */
  sync = (): Promise<void> => {
    if (this.closed || this.now() < this.retryAt) return Promise.resolve();
    if (this.reading) {
      this.again = true;
      return this.reading;
    }
    this.reading = this.run().finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  };

  /** The relay's outcomes, every one unknown when the request failed. */
  private async write(intents: readonly ReadIntent[]) {
    try {
      const body = { intents: intents.map(intentWire) };
      return parseIntentResponse(
        await this.request("/me/read-state", body),
        intents.length,
      );
    } catch {
      return { outcomes: intents.map(() => "unknown" as const), rows: [] };
    }
  }

  /** Sends one batch and settles it: a mark the relay did not apply gives its
   * row back, and the rows the relay answers with replace the estimates. */
  private async post(
    batch: readonly ReadIntent[],
    before: readonly (ActivityRow | undefined)[],
  ) {
    const epoch = this.epoch;
    const { outcomes, rows } = await this.write(batch);
    if (this.closed || epoch !== this.epoch) return;
    for (let at = batch.length - 1; at >= 0; at--) {
      const row = before[at];
      if (row && outcomes[at] !== "applied") this.list.put(row, true);
    }
    for (const row of rows) this.list.put(row, true);
    this.persist();
    this.emit();
  }

  /** Sends marks one request at a time, in the order asked: their rows change
   * at once, and a mark the relay did not apply is undone. A `since` read
   * afterwards brings the totals the write changed. A mark asked for before a
   * `clear` sends nothing after it. Until the carryover settles, marks are
   * held (`HeldMarks`) and this returns at once. */
  send = async (intents: readonly ReadIntent[]) => {
    if (this.closed || !intents.length) return;
    if (!this.carried) {
      this.held.add(intents, this.list);
      this.emit();
      return;
    }
    const epoch = this.epoch;
    const before = intents.map((intent) => this.list.intend(intent));
    this.emit();
    const job = async () => {
      for (let at = 0; at < intents.length; at += ACTIVITY_MAX_INTENTS) {
        if (this.closed || epoch !== this.epoch) return;
        const end = at + ACTIVITY_MAX_INTENTS;
        await this.post(intents.slice(at, end), before.slice(at, end));
      }
    };
    const result = this.writing.then(job);
    this.writing = result.catch(() => {});
    await result;
    void this.sync();
  };

  /** Applies a live message to its rows (the contract's rule), until the
   * next `since` read corrects them. */
  observe(message: LiveActivityMessage) {
    if (this.closed) return;
    if (this.list.observe(message, Math.floor(this.now() / 1000))) this.emit();
  }

  /** The carryover has a known outcome for every scope: held marks go, in
   * the order asked, and later ones go at once. */
  settleCarryover() {
    if (this.closed || this.carried) return;
    this.carried = true;
    void this.send(this.held.take());
  }

  /** Access changed: forget the list. Reads and writes in flight are dropped
   * when they land, and the next read starts from page one. */
  clear() {
    this.epoch++;
    this.list = new ActivityList();
    this.status = "empty";
    this.held.clear();
    this.storage.clear();
    this.failures = 0;
    this.retryAt = 0;
    clearTimeout(this.retryTimer);
    this.emit();
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.lifetime.abort();
    this.listeners.clear();
  }
}

export const createActivityStore = (options: ActivityStoreOptions) =>
  new ActivityStore(options);
