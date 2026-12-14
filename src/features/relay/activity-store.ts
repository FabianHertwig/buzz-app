/**
 * One community's `/buzz/v1` activity list for one viewer: the rows, the
 * marker, the last totals the relay sent, and the writes that change them.
 * It follows `docs/buzz-v1-activity.md` "What a client does" in block/buzz:
 * a first page fills the list, a `since` read keeps it current, and the list
 * and marker survive restarts so a start is a `since` read.
 */

import {
  ACTIVITY_MAX_INTENTS,
  ACTIVITY_PAGE_LIMIT,
  activityQuery,
  activityRowWire,
  intentWire,
  parseActivityPage,
  parseIntentResponse,
  type ActivityApiHost,
  type ActivityPage,
  type ActivityRow,
  type ActivityTotals,
  type IntentOutcome,
  type ReadIntent,
} from "./activity-api";
import {
  adoptIntents,
  dropSavedIntents,
  loadFlags,
  saveWindowIntents,
  type ActivityStorage,
} from "./activity-storage";

/** `empty`: never loaded. `stale`: the last read failed; the rows shown are
 * the last good ones. */
export type ActivityStatus = "empty" | "loading" | "ready" | "stale";

/** The list has loaded at least once; a stale one still answers. */
export const listLoaded = (status: ActivityStatus) =>
  status === "ready" || status === "stale";

export type ActivityState = Readonly<{
  status: ActivityStatus;
  rows: ReadonlyMap<string, ActivityRow>;
  totals: ActivityTotals | null;
  /** A read has succeeded in this session. The saved list shows from the
   * start, but only a read says what the relay lists now, so the one-time
   * carryover and mute move wait for it. */
  refreshed: boolean;
  /** NIP-RS carryover has a known outcome for every scope it sent. */
  carried: boolean;
  /** Mutes kept in synced sidebar preferences have moved to the relay. */
  mutesMoved: boolean;
  /** The one-time self-heal from this installation's NIP-RS reads has a
   * known outcome for every mark it sent. */
  healed: boolean;
}>;

/** The most rows the list holds, in memory and saved: about 2 MB saved, in
 * the `localStorage` every community on the origin shares. Past it, read
 * rows go first, oldest first. */
const LIST_MAX_ROWS = 5_000;
/** The first-page fill stops at the cap; a list this long is still useful,
 * and `since` keeps what it holds current. */
const FILL_PAGES = LIST_MAX_ROWS / ACTIVITY_PAGE_LIMIT;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 5 * 60_000;
/** The longest `Retry-After` honoured, so a huge one can't overflow a timer
 * into an immediate retry. */
const RETRY_AFTER_MAX_MS = 60 * 60_000;
const NO_INTENTS = "[]";
/** A live reply in a thread the list lacks reads `since` after this long,
 * up to twice it with jitter, so replies close together share one read and
 * the people one message tags don't all read at once. */
const UNLISTED_READ_MS = 2_000;
/** The read that brings a mark's totals waits this long, so marks close
 * together share one. */
const WRITTEN_READ_MS = 1_000;
const CONVERSATIONS = new Set(["channel", "dm", "solo"]);

/** Every row key `intent` can land on, listed or not. */
const intentKeys = (intent: ReadIntent) =>
  intent.target.rootId
    ? [`thread:${intent.target.rootId}`]
    : [...CONVERSATIONS].map((kind) => `${kind}:${intent.target.channelId}`);

const unreadKeys = (list: ActivityList) =>
  new Set([...list.rows].filter(([, row]) => row.unread).map(([key]) => key));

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
    return parseActivityPage(
      { rows: raw.rows, totals: raw.totals, marker: raw.marker },
      LIST_MAX_ROWS,
    );
  } catch {
    return;
  }
}

/** A name for this window's entry among the saved marks. */
const windowId = () =>
  globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;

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
  /** The relay lists its thread for the viewer: a reply from someone else to
   * the viewer's message, or one that tags them. */
  listsThread?: boolean | undefined;
}>;

/** What a read in flight saw arrive, for replaying live messages onto its
 * answer: each one's place in arrival order, and the rows the read started
 * from. */
type Replay = Readonly<{
  arrival: ReadonlyMap<string, number>;
  before: ReadonlyMap<string, ActivityRow>;
}>;

/** The relay's row already reflects this message: its preview is the
 * message, or one that arrived live after it. The preview the read started
 * with predates it. The relay orders by arrival, not by the sender's clock,
 * so `createdAt` decides only when neither is known. */
function includes(
  row: ActivityRow,
  key: string,
  message: LiveActivityMessage,
  replay: Replay,
) {
  const { preview } = row;
  if (!preview) return false;
  if (preview.id === message.id) return true;
  const later = replay.arrival.get(preview.id);
  if (later !== undefined) return later > (replay.arrival.get(message.id) ?? 0);
  if (replay.before.get(key)?.preview?.id === preview.id) return false;
  // Seconds tie between different messages, so a tie counts as not included.
  return preview.createdAt > message.createdAt;
}

/** A live message as applied, with when it arrived (seconds) and whether it
 * counted as a mention. */
type LiveSeen = {
  readonly message: LiveActivityMessage;
  readonly at: number;
  mention: boolean;
};

/** The row an intent leaves until the relay answers. */
function optimistic(intent: ReadIntent, row: ActivityRow): ActivityRow {
  switch (intent.type) {
    case "mark_through":
      return { ...row, unread: false };
    case "mark_unread":
    case "carry_unread":
      // A muted row is never unread; the flag shows once it is unmuted.
      return { ...row, unread: !row.muted };
    case "set_state":
      return {
        ...row,
        muted: intent.state === "muted",
        unread: intent.state === "muted" ? false : row.unread,
      };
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

  /** A copy to show pending marks on, leaving this one the relay's. */
  clone() {
    const copy = new ActivityList();
    copy.rows = new Map(this.rows);
    copy.totals = this.totals;
    copy.marker = this.marker;
    return copy;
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

  /** Drops removed entries in one pass over the rows. A removed
   * conversation takes its threads with it. */
  private drop(removed: ActivityPage["removed"]) {
    if (!removed.length) return;
    const keys = new Set(removed.map(activityRowKey));
    const left = new Set(
      removed.filter((entry) => CONVERSATIONS.has(entry.kind)).map((e) => e.id),
    );
    for (const [key, row] of this.rows) {
      const leftWith = row.kind === "thread" && left.has(row.channelId);
      if (leftWith || keys.has(key)) this.rows.delete(key);
    }
  }

  apply(page: ActivityPage) {
    for (const row of page.rows) this.put(row, false);
    this.drop(page.removed);
    this.trim();
    if (page.totals) this.totals = page.totals;
    if (page.marker) this.marker = page.marker;
  }

  /** Keeps the list within `LIST_MAX_ROWS`: rows that are read and not
   * muted go first, oldest first. Totals stay the relay's. */
  trim() {
    const over = this.rows.size - LIST_MAX_ROWS;
    if (over <= 0) return;
    const kept = (row: ActivityRow) => Number(row.unread || row.muted);
    const order = [...this.rows].sort(
      ([, a], [, b]) => kept(a) - kept(b) || a.at - b.at,
    );
    for (const [key] of order.slice(0, over)) this.rows.delete(key);
  }

  /** Drops these channels' rows and threads, and what they counted. True
   * when any row went. */
  dropChannels(ids: ReadonlySet<string>) {
    let dropped = false;
    for (const [key, row] of this.rows) {
      if (!ids.has(row.channelId)) continue;
      this.adjust(row, { ...row, unread: false });
      this.rows.delete(key);
      dropped = true;
    }
    return dropped;
  }

  conversationKey(channelId: string) {
    return [...CONVERSATIONS]
      .map((kind) => `${kind}:${channelId}`)
      .find((key) => this.rows.has(key));
  }

  targetKey(intent: ReadIntent) {
    return intent.target.rootId
      ? `thread:${intent.target.rootId}`
      : this.conversationKey(intent.target.channelId);
  }

  /** The preview of the row `intent` targets, if listed. */
  previewOf(intent: ReadIntent) {
    const key = this.targetKey(intent);
    return key ? this.rows.get(key)?.preview : undefined;
  }

  /** Applies `intent` to its row, if listed; returns the row before. */
  intend(intent: ReadIntent) {
    const key = this.targetKey(intent);
    const row = key ? this.rows.get(key) : undefined;
    if (key && row) this.put(optimistic(intent, row), true);
    return key && row ? { key, row } : undefined;
  }

  /** Your own post moves your read position to it; anyone else's makes an
   * unmuted row unread. True when a listed row changed. `replay` re-applies
   * one seen while a read was in flight, leaving a row the relay's answer
   * already includes it in, and any read of it since. */
  observe(message: LiveActivityMessage, at: number, replay?: Replay) {
    const thread =
      !!message.rootId &&
      this.touch(`thread:${message.rootId}`, message, at, replay);
    const timeline = !message.rootId || message.broadcast;
    const conversation =
      timeline &&
      !message.agents &&
      this.touch(this.conversationKey(message.channelId), message, at, replay);
    return thread || conversation;
  }

  private touch(
    key: string | undefined,
    message: LiveActivityMessage,
    at: number,
    replay: Replay | undefined,
  ) {
    const row = key ? this.rows.get(key) : undefined;
    if (!key || !row) return false;
    if (replay && includes(row, key, message, replay)) return false;
    const { id, pubkey, createdAt } = message;
    const unread = !message.own && (row.unread || !row.muted);
    this.put({ ...row, at, preview: { id, pubkey, createdAt }, unread }, true);
    return true;
  }

  /** Whether the relay's row for this message's target already reflects it. */
  includedIn(message: LiveActivityMessage, replay: Replay) {
    const key = message.rootId
      ? `thread:${message.rootId}`
      : this.conversationKey(message.channelId);
    const row = key ? this.rows.get(key) : undefined;
    return !!key && !!row && includes(row, key, message, replay);
  }

  mentioned() {
    if (!this.totals) return false;
    const mention = Math.min(99, this.totals.mention + 1);
    this.totals = Object.freeze({ ...this.totals, mention });
    return true;
  }

  wire() {
    return [...this.rows.values()].map(activityRowWire);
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

/** A mark's scope, whether or not the list has its row. */
const scopeKey = (intent: ReadIntent) =>
  `${intent.target.channelId}/${intent.target.rootId ?? ""}`;

/** Resending `earlier` after `later` would undo it, per the contract's
 * intent rules: a read position only moves forward, `mark_unread` only
 * back. So only an unread and a read cross: a catch-up clears an earlier
 * Mark as unread, and a Mark as unread undoes an earlier catch-up, or an
 * earlier mention read when it unreads from a message. A mention read never
 * stands in for an earlier Mark as unread from it, which also brings back
 * the messages after it. Anything else lands
 * the same in either order (an older catch-up never moves a newer one back),
 * so it stays owed. */
function covers(later: ReadIntent, earlier: ReadIntent) {
  if (scopeKey(later) !== scopeKey(earlier)) return false;
  if (later.type === "mark_through") return earlier.type === "mark_unread";
  if (later.type !== "mark_unread") return false;
  return (
    earlier.type === "mark_through" ||
    (earlier.type === "mark_read" && later.messageId !== undefined)
  );
}

/** Unknown outcomes that a later intent, sent in the same drain and
 * applied, covers: resent, they would land after it. */
function replaced(
  intents: readonly ReadIntent[],
  outcomes: readonly IntentOutcome[],
) {
  const gone = new Set<ReadIntent>();
  intents.forEach((earlier, index) => {
    if (outcomes[index] !== "unknown") return;
    const later = intents.slice(index + 1);
    const moot = later.some(
      (intent, offset) =>
        outcomes[index + 1 + offset] === "applied" && covers(intent, earlier),
    );
    if (moot) gone.add(earlier);
  });
  return gone;
}

/** A message's `created_at`, when known here. */
export type TimeOf = (messageId: string) => number | undefined;

type MarkedAt = Readonly<{
  createdAt: number | undefined;
  shown: ActivityRow["preview"] | undefined;
  /** Messages that arrived live after the mark, in its scope. */
  arrived: Set<string>;
}>;

/** The scopes a live message touches, as `ActivityList.observe` does. */
function scopesOf(message: LiveActivityMessage) {
  const scopes: string[] = [];
  if (message.rootId) scopes.push(`${message.channelId}/${message.rootId}`);
  const timeline = !message.rootId || message.broadcast;
  if (timeline && !message.agents) scopes.push(`${message.channelId}/`);
  return scopes;
}

/** Marks from `send` the relay has not answered yet: held until the
 * carryover settles (the contract's step 4), then in flight, or owed a
 * retry. Snapshots show them over the relay's rows, so a read never undoes
 * one, a refusal needs no rollback, and nothing unsent is saved. */
class PendingMarks {
  shown: ReadIntent[] = [];
  private queued: ReadIntent[] = [];
  /** Each `mark_through`'s message time, when known here, and its row's
   * preview when it was made, which stands in only without that time, and
   * what arrived live since. */
  private readonly seen = new Map<ReadIntent, MarkedAt>();
  private release: (() => void) | undefined;
  gate: Promise<void>;

  constructor(open: boolean) {
    this.gate = open
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          this.release = resolve;
        });
  }

  add(intents: readonly ReadIntent[], list: ActivityList, timeOf: TimeOf) {
    for (const intent of intents)
      if (intent.type === "mark_through")
        this.seen.set(intent, {
          createdAt: timeOf(intent.messageId),
          shown: list.previewOf(intent),
          arrived: new Set(),
        });
    this.shown.push(...intents);
    this.queued.push(...intents);
  }

  /** Marks from an earlier run, ahead of anything this run asked for: they
   * were made first. Not the saved list's previews: a read may have saved a
   * newer message as one after the mark, and it must not stand in for what
   * was marked. A restored `mark_through` covers only its own message until
   * answered. */
  restore(intents: readonly ReadIntent[]) {
    const queued = this.queued;
    const shown = this.shown.filter((intent) => !queued.includes(intent));
    this.queued = [];
    this.shown = shown;
    this.add(intents, new ActivityList(), () => undefined);
    this.shown.push(...queued);
    this.queued.push(...queued);
  }

  /** A live message, which no mark made before it covers. */
  arrive(message: LiveActivityMessage) {
    const scopes = scopesOf(message);
    for (const [intent, marked] of this.seen)
      if (scopes.includes(scopeKey(intent))) marked.arrived.add(message.id);
  }

  /** The marks not yet sent, now leaving. */
  take() {
    const intents = this.queued;
    this.queued = [];
    return intents;
  }

  /** The relay has answered these, or they gave way; stop showing them. */
  settle(intents: readonly ReadIntent[]) {
    const done = new Set(intents);
    this.shown = this.shown.filter((intent) => !done.has(intent));
    // One that gave way while held is never sent.
    this.queued = this.queued.filter((intent) => !done.has(intent));
    for (const intent of done) this.seen.delete(intent);
  }

  /** `list`, or a copy of it with every pending mark applied. */
  over(list: ActivityList) {
    if (!this.shown.length) return list;
    const view = list.clone();
    for (const intent of this.shown)
      if (this.covers(intent, view)) view.intend(intent);
    return view;
  }

  /** A `mark_through` reads its row only while the row's preview is the
   * message it marked, or older: a message that came after it, held or in
   * flight, is still unread. One that arrived live after the mark is newer
   * whatever its sender's clock says. Otherwise, without the marked
   * message's time, what the row showed when marked stands in for it.
   * Seconds tie between different messages, so a tie with another message is
   * newer. */
  private covers(intent: ReadIntent, view: ActivityList) {
    if (intent.type !== "mark_through") return true;
    const preview = view.previewOf(intent);
    if (!preview || preview.id === intent.messageId) return true;
    const { createdAt, shown, arrived } = this.seen.get(intent) ?? {};
    if (arrived?.has(preview.id)) return false;
    if (createdAt !== undefined) return preview.createdAt < createdAt;
    return (
      !!shown &&
      (preview.id === shown.id || preview.createdAt < shown.createdAt)
    );
  }

  open() {
    this.release?.();
    this.release = undefined;
    this.gate = Promise.resolve();
  }

  clear() {
    this.shown = [];
    this.queued = [];
    this.seen.clear();
  }
}

export class ActivityStore {
  private readonly host: ActivityApiHost;
  private readonly storage: ActivityStorage;
  private readonly now: () => number;
  private readonly random: () => number;
  private list: ActivityList;
  private status: ActivityStatus;
  private carried: boolean;
  private mutesMoved: boolean;
  private healed: boolean;
  private pending: PendingMarks;
  /** Unknown outcomes owed a retry with the same operands, before anything
   * sent later; a later mark that covers one (an unread and a read that
   * cross) drops it instead. */
  private owed: ReadIntent[] = [];
  /** The owed marks a retry has in flight, which stay outstanding until it
   * answers. */
  private resending: readonly ReadIntent[] = [];
  /** Marks saved from an earlier run, still to be sent. */
  private restored = false;
  /** Settles once this window has taken over the marks of windows that
   * closed; until then nothing is sent, so those go first. */
  private readonly adopting: Promise<void>;
  /** This window holds its claim, so a read can take over the marks of
   * windows that closed since it started. */
  private owns = false;
  private readopting = false;
  /** Scopes this window has marked: a mark left unanswered by a window that
   * closed later may predate one of these, and never lands after it. */
  private readonly marked = new Set<string>();
  /** Channels whose rows a read dropped while the access check refused
   * them: a `since` read never sends those rows again. */
  private readonly fenced = new Set<string>();
  /** A read has been asked for, so the connection is up. */
  private asked = false;
  /** The outstanding marks as last saved, to save again only on a change. */
  private savedIntents = NO_INTENTS;
  /** The saved record holds a list, under a marker. */
  private savedList: boolean;
  /** The flags turned on but could not be saved yet. */
  private flagsOwed = false;
  /** This window's entry among the saved marks. */
  private readonly window = windowId();
  private refreshed = false;
  /** Bumped by `retain`, and when each channel's rows were dropped, so a
   * read or write begun before that never brings them back. */
  private evictions = 0;
  private readonly evicted = new Map<string, number>();
  /** The access check the last `retain` passed: a read or write begun
   * before it installs no row for a channel it refuses, loaded then or not. */
  private canRead: ((channelId: string) => boolean) | undefined;
  /** Marks that gave way: an answer still unknown never makes them owed. */
  private readonly gaveWay = new WeakSet<ReadIntent>();
  private failures = 0;
  private retryAt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private unlistedTimer: ReturnType<typeof setTimeout> | undefined;
  private writtenTimer: ReturnType<typeof setTimeout> | undefined;
  private reading: Promise<void> | undefined;
  /** The read in flight, until it has installed its answer: a write's
   * answer lands after it, never under a stale copy. */
  private installing: Promise<unknown> | undefined;
  /** Live messages applied while a read is in flight, applied again to what
   * it returns: the relay may have answered from before them. */
  private live: LiveSeen[] | undefined;
  private again = false;
  private closed = false;
  /** Bumped by `clear`, so a read or write begun before it is dropped. */
  private epoch = 0;
  private writing: Promise<unknown> = Promise.resolve();
  private state: ActivityState | undefined;
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<() => void>();
  private readonly readListeners = new Set<
    (rows: readonly ActivityRow[]) => void
  >();
  /** The rows unread as the relay last answered them: a read (with the live
   * messages it may predate) or a write's response, never a pending mark. */
  private confirmed: Set<string>;
  /** A clock reads and writes share, and when each row key's last write was
   * answered: a read begun before that may answer from before the write. */
  private clock = 0;
  private wrote = new Map<string, number>();

  /** The carryover had already settled when this store loaded: it ran in
   * an earlier start, not this one. */
  readonly carriedBefore: boolean;

  constructor({ host, storage, now, random }: ActivityStoreOptions) {
    this.host = host;
    this.storage = storage;
    this.now = now ?? Date.now;
    this.random = random ?? Math.random;
    const page = loadSaved(storage);
    this.list = new ActivityList(page);
    this.status = page ? "ready" : "empty";
    this.savedList = !!page;
    const flags = loadFlags(storage.flags);
    this.carried = flags.carried;
    this.mutesMoved = flags.mutesMoved;
    this.healed = flags.healed;
    this.carriedBefore = this.carried;
    this.pending = new PendingMarks(this.carried);
    this.confirmed = unreadKeys(this.list);
    // Marks closed windows never saw answered show again and go out again,
    // after the gate, in their original order.
    const windows = storage.windows;
    if (windows) {
      let claimed = false;
      this.adopting = windows
        .open(this.window)
        .then(() => {
          claimed = true;
          return windows.adopt((running) => this.adopt(running));
        })
        .catch(() => undefined)
        .finally(() => {
          this.owns = claimed;
          this.adoptedAll();
        });
    } else {
      this.adopt(() => false);
      this.adoptedAll();
      this.adopting = Promise.resolve();
    }
  }

  /** Takes over closed windows' marks. One a window that closed after this
   * one started left for a scope this one marked since gives way to it:
   * marks carry no time, and this window's is the one its person saw last.
   * After a clear, closed windows' marks are from before the access change,
   * and are dropped. */
  private adopt(running: (other: string) => boolean, late = false) {
    if (this.closed) return;
    const cleared = this.epoch !== 0;
    const keep = (intent: ReadIntent) =>
      !cleared && (!late || !this.marked.has(scopeKey(intent)));
    const intents = adoptIntents(
      this.storage.intents,
      this.window,
      running,
      keep,
    );
    if (!intents.length) return;
    this.pending.restore(intents);
    this.restored = true;
    this.emit();
    if (late) this.adoptedAll();
  }

  private adoptedAll() {
    if (this.closed) return;
    this.saveIntents();
    if (this.asked) this.resend();
  }

  /** A read is when another window's close matters (this one has focus
   * again, or reconnected): its unanswered marks are taken over then. */
  private readopt() {
    const windows = this.storage.windows;
    if (!this.owns || !windows || this.readopting) return;
    this.readopting = true;
    void windows
      .adopt((running) => this.adopt(running, true))
      .catch(() => undefined)
      .finally(() => {
        this.readopting = false;
      });
  }

  /** A copy per change, so a consumer can compare snapshots by identity. */
  snapshot = (): ActivityState => {
    this.state ??= this.view();
    return this.state;
  };

  private view(): ActivityState {
    const list = this.pending.over(this.list);
    return Object.freeze({
      status: this.status,
      rows: new Map(list.rows),
      totals: list.totals,
      refreshed: this.refreshed,
      carried: this.carried,
      mutesMoved: this.mutesMoved,
      healed: this.healed,
    });
  }

  /** A read has answered since this store was made (and since a `clear`). */
  readThisStart = () => this.refreshed;

  /** A mark is held, in flight or owed a retry: the relay has not answered
   * it yet. */
  marksPending = () => this.pending.shown.length > 0 || this.owed.length > 0;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** Rows a read showed read that the relay had last answered unread: read
   * elsewhere. Never one this device wrote to after the read began, or one
   * with a mark still pending or owed, since the read may predate it. */
  onReadElsewhere = (listener: (rows: readonly ActivityRow[]) => void) => {
    this.readListeners.add(listener);
    return () => void this.readListeners.delete(listener);
  };

  private emit() {
    this.state = undefined;
    if (this.closed) return;
    this.saveIntents();
    for (const listener of [...this.listeners]) listener();
  }

  /** Every mark the relay has not answered, in the order it will see them:
   * a retry in flight, owed retries, then the rest as asked. */
  private outstandingIntents() {
    return [
      ...new Set([...this.resending, ...this.owed, ...this.pending.shown]),
    ];
  }

  private outstanding() {
    return this.outstandingIntents().map(intentWire);
  }

  /** Saves the list and its marker, and the outstanding marks in their own
   * key. With no marker, nothing is listed to save: a restart reads page
   * one. */
  private persist() {
    if (this.closed) return;
    this.saveIntents();
    if (this.flagsOwed) this.persistFlags();
    const { marker } = this.list;
    // Channels a read's rows were dropped for are known only in memory: a
    // restart reads page one, so one granted back meanwhile isn't skipped.
    if (marker === null || this.fenced.size) return this.forgetList();
    const saved = this.storage.save({
      v: 1,
      marker,
      rows: this.list.wire(),
      totals: this.list.totals,
    });
    // A list too big to save frees what the last one took: a restart reads
    // page one rather than squeezing out other communities' saves.
    this.savedList = true;
    if (!saved) this.forgetList();
  }

  private forgetList() {
    if (!this.savedList) return;
    this.savedList = false;
    this.storage.clear();
  }

  /** Saves this window's outstanding marks when they differ from what is
   * saved; other windows' entries stay as they are. A save that fails is
   * tried again on the next change. */
  private saveIntents() {
    const quiet = !this.owed.length && !this.resending.length;
    if (quiet && !this.pending.shown.length && this.savedIntents === NO_INTENTS)
      return;
    const intents = this.outstanding();
    const saved = JSON.stringify(intents);
    if (saved === this.savedIntents) return;
    if (saveWindowIntents(this.storage.intents, this.window, intents))
      this.savedIntents = saved;
  }

  /** Saves the flags, keeping any another window saved on: an older window
   * still holding them off never turns them back off. */
  private persistFlags() {
    const saved = loadFlags(this.storage.flags);
    this.flagsOwed = !this.storage.flags.save({
      v: 1,
      carried: this.carried || saved.carried,
      mutesMoved: this.mutesMoved || saved.mutesMoved,
      healed: this.healed || saved.healed,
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

  /** What a landed read found read elsewhere (see `readElsewhere`);
   * undefined when it failed or was dropped. */
  private async readAndApply(): Promise<ActivityRow[] | undefined> {
    const epoch = this.epoch;
    const started = ++this.clock;
    const evictions = this.evictions;
    this.readmit();
    // A copy: what arrives meanwhile (`observe`) is replayed onto what the
    // relay returned, never mixed into the list the read starts from.
    const list = this.list.clone();
    const before = new Map(list.rows);
    const startTotals = list.totals;
    const live: LiveSeen[] = [];
    this.live = live;
    try {
      const next = await this.readOnce(list);
      // Closed, or cleared meanwhile: this read was for what came before.
      if (this.closed || epoch !== this.epoch) return undefined;
      this.fence(next, evictions);
      const arrival = new Map(live.map((seen, at) => [seen.message.id, at]));
      const replay = { arrival, before };
      // Totals the page brought count a mention its row already includes.
      const fresh = next.totals !== startTotals;
      for (const { message, at, mention } of live) {
        const counted = mention && !(fresh && next.includedIn(message, replay));
        next.observe(message, at, replay);
        if (counted) next.mentioned();
      }
      const read = this.readElsewhere(next, started);
      this.list = next;
      this.failures = 0;
      this.retryAt = 0;
      this.status = "ready";
      this.refreshed = true;
      this.persist();
      return read;
    } catch (error) {
      if (this.closed || epoch !== this.epoch) return undefined;
      this.failed(error);
      this.again = false;
      return undefined;
    } finally {
      if (this.live === live) this.live = undefined;
    }
  }

  /** The rows `next` reads that the relay last answered unread, and
   * updates that answer. A row the read may predate keeps its last answer,
   * so a read begun after the write decides it. */
  private readElsewhere(next: ActivityList, started: number) {
    const marked = new Set(
      [...this.pending.shown, ...this.owed].flatMap(intentKeys),
    );
    const predates = (key: string) =>
      marked.has(key) || (this.wrote.get(key) ?? 0) > started;
    const held = [...this.confirmed].filter(predates);
    const read = [...next.rows]
      .filter(([key, row]) => !row.unread && this.confirmed.has(key))
      .filter(([key]) => !predates(key))
      .map(([, row]) => row);
    const answered = [...unreadKeys(next)].filter((key) => !predates(key));
    this.confirmed = new Set([...answered, ...held]);
    return read;
  }

  private async run() {
    do {
      this.again = false;
      if (this.status === "empty") this.status = "loading";
      this.emit();
      const reading = this.readAndApply();
      this.installing = reading;
      const read = await reading;
      this.installing = undefined;
      this.emit();
      if (read?.length && !this.closed)
        for (const listener of [...this.readListeners]) listener(read);
      // A read asked for while owed marks go out runs after them. After a
      // failed read they wait for its backoff, as the read does.
      if (read && !this.again) await this.flushOwed();
    } while (this.again && !this.closed);
  }

  /** Reads `since` (or page one with no marker). Concurrent calls share one
   * read, plus one more after it when asked meanwhile. Waits out a backoff. */
  sync = (): Promise<void> => {
    if (this.closed || this.now() < this.retryAt) return Promise.resolve();
    this.asked = true;
    this.resend();
    this.readopt();
    if (this.reading) {
      this.again = true;
      return this.reading;
    }
    this.reading = this.run().finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  };

  /** One request. A mark's unknown outcome is owed a retry before the next
   * mark and stays shown meanwhile; the carryover and owed retries handle
   * their own unknowns. */
  private async post(intents: readonly ReadIntent[], mark: boolean) {
    const epoch = this.epoch;
    const sentAt = this.list.marker;
    const evictions = this.evictions;
    const { outcomes, rows } = await this.writeSendable(intents);
    // A read in flight installs first, and the next one may start from a
    // copy made before this answer lands, so wait until none is.
    while (this.installing) await this.installing;
    if (this.closed || epoch !== this.epoch) return outcomes;
    const answered = ++this.clock;
    for (const key of intents.flatMap(intentKeys))
      this.wrote.set(key, answered);
    for (const row of rows) this.list.put(row, true);
    this.list.trim();
    this.fence(this.list, evictions);
    this.rewind(sentAt);
    const returned = new Set(rows.map(activityRowKey));
    intents.forEach((intent, index) => {
      this.settle(intent, outcomes[index], mark, returned);
    });
    const applied = intents.filter((_, index) => outcomes[index] === "applied");
    this.confirm([...returned, ...applied.flatMap(intentKeys)]);
    this.persist();
    this.emit();
    return outcomes;
  }

  /** The relay's answer for `keys`, as the list now holds it. */
  private confirm(keys: readonly string[]) {
    for (const key of keys)
      if (this.list.rows.get(key)?.unread) this.confirmed.add(key);
      else this.confirmed.delete(key);
  }

  /** A write's rows are the relay's as of its answer. A read that installed
   * since it was sent may hold a newer change to one of them, such as another
   * device's flag, under a marker past it, so the next `since` would skip it.
   * Going back to the marker the write was sent at re-delivers it; rows are
   * idempotent. Sent with no marker, as page one was loading, going back
   * means reading page one again. */
  private rewind(marker: string | null) {
    // No marker now is already the furthest back: page one comes next.
    if (this.list.marker === null || this.list.marker === marker) return;
    this.list.marker = marker;
    void this.sync();
  }

  private settle(
    intent: ReadIntent,
    outcome: IntentOutcome | undefined,
    mark: boolean,
    returned: ReadonlySet<string>,
  ) {
    if (outcome === "applied" && this.replays(intent, returned))
      this.list.intend(intent);
    if (outcome === "unknown" && mark && !this.gaveWay.has(intent))
      this.owed.push(intent);
    else this.pending.settle([intent]);
  }

  /** An applied intent's row as the response returned it is the relay's
   * state, so only a target without one replays the intent locally. Never a
   * `carry_unread`: once the carryover has closed the relay applies it and
   * changes nothing, so replaying it would flag a read row unread. */
  private replays(intent: ReadIntent, returned: ReadonlySet<string>) {
    if (intent.type === "carry_unread") return false;
    const key = this.list.targetKey(intent);
    return !key || !returned.has(key);
  }

  /** Writes the intents still to be sent, checked as the request leaves:
   * one that gave way, or whose channel the last `retain` refuses, was
   * queued before that and comes back `blocked`, unsent. */
  private async writeSendable(intents: readonly ReadIntent[]) {
    const canRead = this.canRead ?? (() => true);
    const sendable = intents.filter(
      (intent) => !this.gaveWay.has(intent) && canRead(intent.target.channelId),
    );
    if (sendable.length === intents.length) return this.write(intents);
    const answer = sendable.length
      ? await this.write(sendable)
      : { outcomes: [], rows: [] };
    const outcome = new Map(
      sendable.map((intent, index) => [intent, answer.outcomes[index]]),
    );
    return {
      outcomes: intents.map((intent) => outcome.get(intent) ?? "blocked"),
      rows: answer.rows,
    };
  }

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

  /** Runs write jobs one at a time, in the order asked, so an owed retry
   * reaches the relay before a later mark for its scope. A job asked for
   * before a `clear` sends nothing after it. */
  private serial<T>(
    epoch: number,
    job: () => Promise<T>,
    dropped: () => T,
  ): Promise<T> {
    const result = this.writing.then(() =>
      this.closed || epoch !== this.epoch ? dropped() : job(),
    );
    this.writing = result.catch(() => {});
    return result;
  }

  /** Inside a write job only. Batches a `clear` cut off come back unknown. */
  private async postAll(intents: readonly ReadIntent[], mark: boolean) {
    const epoch = this.epoch;
    const outcomes: IntentOutcome[] = [];
    for (let at = 0; at < intents.length; at += ACTIVITY_MAX_INTENTS) {
      if (this.closed || epoch !== this.epoch) break;
      const batch = intents.slice(at, at + ACTIVITY_MAX_INTENTS);
      outcomes.push(...(await this.post(batch, mark)));
    }
    while (outcomes.length < intents.length) outcomes.push("unknown");
    return outcomes;
  }

  /** Marks saved from an earlier run go out, once, on the first read asked
   * for: the connection is up by then. */
  private resend() {
    if (!this.restored) return;
    this.restored = false;
    void this.dispatch();
  }

  /** Inside a write job only. Unknown outcomes go again, once each, with the
   * same operands. A second unknown waits for the next read rather than
   * looping, no longer shown. */
  private async retryOwed() {
    if (this.closed || !this.owed.length) return;
    const retry = this.owed;
    const epoch = this.epoch;
    this.owed = [];
    this.resending = retry;
    const outcomes = await this.postAll(retry, false);
    if (epoch !== this.epoch) return;
    const gone = replaced(retry, outcomes);
    this.owed.push(
      ...retry.filter(
        (intent, index) =>
          outcomes[index] === "unknown" &&
          !gone.has(intent) &&
          !this.gaveWay.has(intent),
      ),
    );
    this.resending = [];
    this.saveIntents();
  }

  private flushOwed() {
    return this.serial(
      this.epoch,
      () => this.retryOwed(),
      () => undefined,
    );
  }

  /** Sends marks, held until the carryover settles; their rows change at
   * once. Owed retries go first, then a `since` read brings the totals the
   * write changed. Returns each intent's outcome in order: `unknown` for one
   * that is owed a retry, or that went out with another call's batch. */
  send = async (
    intents: readonly ReadIntent[],
    timeOf: TimeOf = () => undefined,
  ): Promise<readonly IntentOutcome[]> => {
    const unknown = () => intents.map(() => "unknown" as const);
    if (this.closed || !intents.length) return unknown();
    for (const intent of intents) this.marked.add(scopeKey(intent));
    this.pending.add(intents, this.list, timeOf);
    this.emit();
    const sent = await this.dispatch();
    return intents.map(
      (intent) => sent.outcomes[sent.batch.indexOf(intent)] ?? "unknown",
    );
  };

  /** Sends the marks queued so far, once the carryover has settled; returns
   * them with their outcomes (none when a clear dropped them). */
  private async dispatch(): Promise<{
    batch: readonly ReadIntent[];
    outcomes: readonly IntentOutcome[];
  }> {
    await this.pending.gate;
    await this.adopting;
    const batch = this.pending.take();
    if (this.closed || !batch.length) return { batch, outcomes: [] };
    const epoch = this.epoch;
    const job = async (): Promise<readonly IntentOutcome[]> => {
      await this.retryOwed();
      // A clear during the retry: these marks are from before it.
      if (this.closed || epoch !== this.epoch) return [];
      this.supersede(batch);
      const outcomes = await this.postAll(batch, true);
      this.giveWay(replaced(batch, outcomes));
      return outcomes;
    };
    const outcomes = await this.serial(epoch, job, () => []);
    this.readWritten();
    return { batch, outcomes };
  }

  /** One `since` read soon brings the totals the marks sent meanwhile
   * changed; their rows came back with each write. */
  private readWritten() {
    if (this.writtenTimer) return;
    this.writtenTimer = setTimeout(() => {
      this.writtenTimer = undefined;
      void this.sync();
    }, WRITTEN_READ_MS);
  }

  /** A retry still unknown after its one resend gives way to a newer mark
   * that covers it rather than landing after it. */
  private supersede(intents: readonly ReadIntent[]) {
    this.giveWay(
      new Set(
        this.owed.filter((owed) =>
          intents.some((later) => covers(later, owed)),
        ),
      ),
    );
  }

  /** These owed marks are no longer resent or shown. */
  private giveWay(gone: ReadonlySet<ReadIntent>) {
    if (!gone.size) return;
    for (const intent of gone) this.gaveWay.add(intent);
    this.pending.settle([...gone]);
    this.owed = this.owed.filter((intent) => !gone.has(intent));
    // Subscribers may hold a snapshot that still shows them.
    this.emit();
  }

  /** `carry_unread` and `set_state` only: never held, and each outcome comes
   * back so the caller can retry until all are known. */
  carry = async (intents: readonly ReadIntent[]) => {
    if (this.closed || !intents.length) return [];
    const early = (intent: ReadIntent) =>
      intent.type === "carry_unread" || intent.type === "set_state";
    if (!intents.every(early))
      throw new Error("Only carryover and mute intents skip the hold");
    const outcomes = await this.serial(
      this.epoch,
      () => this.postAll(intents, false),
      () => intents.map(() => "unknown" as const),
    );
    void this.sync();
    return outcomes;
  };

  /** Applies a live message to its rows (the contract's rule), until the
   * next `since` read corrects them. */
  observe(message: LiveActivityMessage) {
    if (this.closed) return;
    const at = Math.floor(this.now() / 1000);
    this.live?.push({ message, at, mention: false });
    this.pending.arrive(message);
    if (this.list.observe(message, at)) this.emit();
    if (this.unlistedReply(message)) this.readUnlisted();
  }

  /** A reply whose thread the list should hold, and doesn't. */
  private unlistedReply(message: LiveActivityMessage) {
    if (!message.listsThread || !message.rootId) return false;
    return !this.list.rows.has(`thread:${message.rootId}`);
  }

  /** The relay has started a thread row the list lacks: one `since` read
   * soon brings it, rather than at the next focus or reconnect. */
  private readUnlisted() {
    if (this.unlistedTimer) return;
    const wait = UNLISTED_READ_MS * (1 + this.random());
    this.unlistedTimer = setTimeout(() => {
      this.unlistedTimer = undefined;
      void this.sync();
    }, wait);
  }

  /** A newly arrived message, already observed, that tags the viewer counts
   * until the next read brings the relay's own count. A read in flight may
   * answer without it, so it counts again on what that read returns. */
  mentioned(message: LiveActivityMessage) {
    if (this.closed) return;
    const seen = this.live?.find((entry) => entry.message.id === message.id);
    if (seen) seen.mention = true;
    if (this.list.mentioned()) this.emit();
  }

  /** The carryover has a known outcome for every scope; held intents go. */
  settleCarryover() {
    if (this.closed || this.carried) return;
    this.carried = true;
    this.persistFlags();
    this.pending.open();
    this.emit();
  }

  settleMutes() {
    if (this.closed || this.mutesMoved) return;
    this.mutesMoved = true;
    this.persistFlags();
    this.emit();
  }

  /** The self-heal has a known outcome for every mark it sent. */
  settleHeal() {
    if (this.closed || this.healed) return;
    this.healed = true;
    this.persistFlags();
    this.emit();
  }

  /** An answer keeps no row for a channel the last `retain` refuses,
   * whenever it was asked for. Rows it returned for channels dropped since it
   * was asked for are not kept either: it may predate the access change. Nor
   * is its marker then, as in `retain`. */
  private fence(list: ActivityList, since: number) {
    // `retain` lost a channel meanwhile (it counts only real losses): this
    // marker may skip the channel's rows for good, as its own reset says.
    if (since !== this.evictions) {
      const evicted = new Set<string>();
      for (const [id, at] of this.evicted) if (at > since) evicted.add(id);
      list.dropChannels(evicted);
      list.marker = null;
    }
    const refused = this.refusedIn(list);
    for (const id of refused) this.fenced.add(id);
    list.dropChannels(refused);
  }

  /** A channel a read's rows were dropped for is readable now (the roster
   * caught up with a join): the next read is page one, which sends them. */
  private readmit() {
    const canRead = this.canRead;
    if (!canRead || !this.fenced.size) return;
    const back = [...this.fenced].filter((id) => canRead(id));
    for (const id of back) this.fenced.delete(id);
    if (back.length) this.list.marker = null;
  }

  /** The channels in `list` the last `retain`'s access check refuses. */
  private refusedIn(list: ActivityList) {
    const canRead = this.canRead ?? (() => true);
    const channels = [...list.rows.values()].map((row) => row.channelId);
    return new Set(channels.filter((id) => !canRead(id)));
  }

  /** Access changed: drops the rows and threads of every channel `canRead`
   * refuses, and the marks owed for them, from memory, the saved list and
   * every window's saved marks. When this list lost something it reads page
   * one; otherwise it keeps its marker. */
  retain(canRead: (channelId: string) => boolean) {
    if (this.closed) return;
    this.canRead = canRead;
    const gone = new Set<string>();
    const refused = (channelId: string) => {
      if (!canRead(channelId)) gone.add(channelId);
    };
    for (const row of this.list.rows.values()) refused(row.channelId);
    for (const intent of this.outstandingIntents())
      refused(intent.target.channelId);
    // Every window's saved marks: a start would otherwise send them.
    dropSavedIntents(this.storage.intents, canRead);
    // Nothing lost here. A read in flight that brings a refused channel
    // drops it when it lands (`fence`), and keeps its marker.
    if (!gone.size) return;
    this.evictions++;
    for (const id of gone) this.evicted.set(id, this.evictions);
    this.list.dropChannels(gone);
    // A `since` read never sends a dropped row again, so a channel granted
    // back needs page one: without a marker, the next read and a restart
    // before it both read page one.
    this.list.marker = null;
    this.giveWay(
      new Set(
        this.outstandingIntents().filter((intent) =>
          gone.has(intent.target.channelId),
        ),
      ),
    );
    this.persist();
    this.emit();
    void this.sync();
  }

  /** Access changed: forget the list. Reads and writes in flight are dropped
   * when they land, and the next read starts from page one. Whether the
   * carryover, mute move and self-heal ran is kept, and stays saved in its
   * own key: they are already on the relay, and running them again would
   * carry stale NIP-RS unread. */
  clear() {
    this.epoch++;
    this.list = new ActivityList();
    this.status = "empty";
    this.refreshed = false;
    this.pending.clear();
    this.owed = [];
    this.confirmed = new Set();
    this.wrote.clear();
    this.resending = [];
    this.restored = false;
    this.saveIntents();
    this.savedList = false;
    this.evicted.clear();
    this.fenced.clear();
    this.canRead = undefined;
    this.storage.clear();
    this.failures = 0;
    this.retryAt = 0;
    clearTimeout(this.retryTimer);
    this.emit();
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.storage.windows?.close(this.window);
    clearTimeout(this.retryTimer);
    clearTimeout(this.unlistedTimer);
    clearTimeout(this.writtenTimer);
    this.lifetime.abort();
    this.pending.open();
    this.listeners.clear();
    this.readListeners.clear();
  }
}

export const createActivityStore = (options: ActivityStoreOptions) =>
  new ActivityStore(options);
