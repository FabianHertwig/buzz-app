/**
 * One community's `/buzz/v1` activity list for one viewer: the rows, the
 * marker, the last totals the relay sent, and the writes that change them.
 * It follows `docs/buzz-v1-activity.md` "What a client does" in block/buzz:
 * a first page fills the list, a `since` read keeps it current, and the list
 * and marker survive restarts so a start is a `since` read.
 */

import { freezeArray } from "../../shared/freeze-array";
import {
  ACTIVITY_MAX_INTENTS,
  ACTIVITY_PAGE_LIMIT,
  activityQuery,
  activityRowWire,
  followsQuery,
  intentWire,
  isActivityChannelUuid,
  parseActivityPage,
  parseFollowPage,
  parseIntentResponse,
  type ActivityApiHost,
  type ActivityPage,
  type ActivityRow,
  type ActivityTarget,
  type ActivityTotals,
  type IntentOutcome,
  type ReadIntent,
} from "./activity-api";
import type { ActivityFlagStorage, ActivityStorage } from "./activity-storage";

/** `empty`: never loaded. `stale`: the last read failed; the rows shown are
 * the last good ones. */
export type ActivityStatus = "empty" | "loading" | "ready" | "stale";

export type ActivityState = Readonly<{
  status: ActivityStatus;
  rows: ReadonlyMap<string, ActivityRow>;
  totals: ActivityTotals | null;
  /** The unread mentions `totals.mention` counts, by id, plus any in archived
   * channels and hidden DMs. Undefined until the relay names them. */
  mentions?: readonly string[] | undefined;
}>;

/** The most rows the list holds in memory and in `localStorage` (~2 MB max).
 * Past this cap, read and unmuted rows are evicted oldest first. */
export const LIST_MAX_ROWS = 5_000;
/** The first-page fill stops at the row cap; `since` keeps what it holds current. */
const FILL_PAGES = LIST_MAX_ROWS / ACTIVITY_PAGE_LIMIT;
/** The saved list's format. Bump it when the relay changes how it computes
 * rows or totals in a way `since` does not report, so each client refills
 * the list once. 2: block/buzz#10591 and #10592. */
const SAVED_LIST_VERSION = 2;
const SETTLE_SAMPLES_MAX = 200;

export type CarryResult = Readonly<{
  outcomes: readonly IntentOutcome[];
  retryAfterMs: number;
  failed: boolean;
  /** `sinceReadStarted` observed right when the write settled, before any
   * post-write `sync()` begins, so callers can require a read started *after*
   * the write to confirm an `"unknown"` outcome. */
  sinceReadStarted: number;
}>;

export type ActivityHealthSnapshot = Readonly<{
  writes: Readonly<{
    applied: number;
    blocked: number;
    invalid: number;
    unknown: number;
    held: number;
    dropped: number;
  }>;
  reads: Readonly<{
    since: number;
    fill: number;
    reset: number;
    failures: number;
    retryAfter: number;
  }>;
  settleSamples: readonly number[];
  readSamples?: readonly number[];
  firstReadyKind?: "fill" | "since";
}>;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 5 * 60_000;
/** The longest `Retry-After` honoured, so a huge one can't overflow a timer
 * into an immediate retry. */
const RETRY_AFTER_MAX_MS = 60 * 60_000;
/** Maximum intents queued in memory while writes are held or retrying; sized
 * to `LIST_MAX_ROWS` so a full mark-all sweep fits even across a transient
 * failure. Past this cap, the oldest intents are dropped. */
export const MAX_HELD_INTENTS = LIST_MAX_ROWS;
/** Attempts for a mark made with writes open before a non-transient `unknown`
 * outcome drops it, so a permanently failing mark cannot wedge the queue.
 * Network failures, 408, 429, and 5xx never consume an attempt. */
export const MAX_SEND_ATTEMPTS = 8;
/** Debounce delay for the post-write `since` read that refreshes totals after a
 * write batch settles, coalescing bursts into one `GET /me/activity?since=...`. */
export const POST_WRITE_SYNC_DEBOUNCE_MS = 1_000;
/** Longest wait before a live-message check fires during a stream, as a
 * multiple of `postWriteSyncDebounceMs`. */
const CHECK_MAX_WAIT_FACTOR = 1.5;
/** Spread added to live-deletion checks so deleting the latest message in a
 * large channel does not trigger a synchronized fleet read burst. */
export const DELETION_CHECK_JITTER_MS = 2_000;
/** Signals of this client's latest writes it remembers, so it can tell them
 * from another device's; forgetting one costs one extra read. */
export const OWN_SIGNALS_MAX = 16;
const CONVERSATIONS = new Set(["channel", "dm", "solo"]);

export const activityRowKey = (row: Pick<ActivityRow, "kind" | "id">) =>
  `${row.kind}:${row.id}`;

export class ActivityReadError extends Error {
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

/** Parse a loaded storage record as a relay page, or undefined when missing or
 * unreadable (the next start reads page one). */
function parseSavedPage(rawValue: unknown): ActivityPage | undefined {
  try {
    const raw = rawValue as Record<string, unknown> | undefined;
    if (raw?.v !== SAVED_LIST_VERSION && raw?.v !== 1) return;
    if (typeof raw.marker !== "string") return;
    const page = parseActivityPage(
      {
        rows: raw.rows,
        totals: raw.totals,
        marker: raw.marker,
        unread_mentions: { ids: raw.mentions },
      },
      LIST_MAX_ROWS,
    );
    // Keep saved threads available to Mark as read while the full list reloads.
    return raw.v === 1 ? { ...page, marker: null } : page;
  } catch {
    return;
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export const scopeKeyOf = (target: ActivityTarget) =>
  `${target.channelId}/${target.rootId ?? ""}`;

export type PendingMuteOrigin = "carry" | "live";
export type PendingMute = Readonly<{
  state: "muted" | "default";
  origin: PendingMuteOrigin;
}>;

type SavedFlags = {
  carried: boolean;
  mutesMoved: boolean;
  carryImport: boolean;
  pendingMutes: Map<string, PendingMute>;
  preferredMutes?: ReadonlySet<string>;
};

function loadFlags(storage?: ActivityFlagStorage): SavedFlags {
  const flags: SavedFlags = {
    carried: false,
    mutesMoved: false,
    carryImport: false,
    pendingMutes: new Map(),
  };
  try {
    const raw = storage?.load() as Record<string, unknown> | null | undefined;
    if (raw?.v !== 1) return flags;
    flags.carried = raw.carried === true;
    flags.mutesMoved = raw.mutesMoved === true;
    flags.carryImport = raw.carryImport === true;
    if (Array.isArray(raw.carriedMutes)) {
      for (const id of raw.carriedMutes) {
        if (typeof id === "string" && isActivityChannelUuid(id))
          flags.pendingMutes.set(id, { state: "muted", origin: "carry" });
      }
    }
    const mutes = raw.pendingMutes;
    if (mutes && typeof mutes === "object" && !Array.isArray(mutes)) {
      for (const [id, state] of Object.entries(mutes)) {
        if (
          isActivityChannelUuid(id) &&
          (state === "muted" || state === "default")
        )
          flags.pendingMutes.set(id, { state, origin: "live" });
      }
    }
    if (Array.isArray(raw.preferredMutes))
      flags.preferredMutes = new Set(
        raw.preferredMutes.filter(
          (id): id is string =>
            typeof id === "string" && isActivityChannelUuid(id),
        ),
      );
  } catch {
    // Unreadable flags read as never set.
  }
  return flags;
}

export type ActivityStoreOptions = Readonly<{
  host: ActivityApiHost;
  storage: ActivityStorage;
  now?: () => number;
  random?: () => number;
  /** Initial carryover gate (default `false`: writes held until opened). */
  carried?: boolean;
  /** Initial NIP-RS settled gate (default `false`: writes held until opened). */
  nipRsSettled?: boolean;
  /** Debounce delay before the post-write `since` read refreshes totals
   * (default `POST_WRITE_SYNC_DEBOUNCE_MS`; 0 reads immediately). */
  postWriteSyncDebounceMs?: number;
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
  /** Your own message, sent from this client. */
  sentHere?: boolean;
  /** Whether the message tags the viewer with `p`. */
  mentionsViewer?: boolean;
  /** Someone else's reply to a message of yours, or in a thread you follow. */
  listsThread?: boolean;
}>;

export type CapturedRowPreview = Readonly<{
  at: number | undefined;
  previewId: string | null | undefined;
}>;

/** What a listed row shows, as a mark queued now will later be compared to. */
export const capturePreview = (
  row: ActivityRow | undefined,
): CapturedRowPreview => ({
  at: row?.at,
  previewId: row ? (row.preview?.id ?? null) : undefined,
});

/** A mark waiting in memory for the relay. Marks are never saved: one not
 * yet sent when the app quits is lost, as with any unsent NIP-RS mark. */
type HeldIntent = {
  /** What the row showed when the mark was queued. Your own messages from
   * elsewhere move it on. */
  at: number | undefined;
  previewId: string | null | undefined;
} & Readonly<{
  /** Queue order, so carryover can tell marks queued before a plan pass. */
  seq: number;
  intent: ReadIntent;
  /** Queued while writes were held behind carryover/NIP-RS settle (retried
   * without the open-write attempt cap). */
  duringHold?: true | undefined;
  attempts?: number | undefined;
}>;

/** The row an intent leaves until the relay answers. */
function optimistic(intent: ReadIntent, row: ActivityRow): ActivityRow {
  switch (intent.type) {
    case "mark_through": {
      const { unreadFrom: _, ...rest } = row;
      return { ...rest, unread: false, readThrough: intent.messageId };
    }
    case "mark_unread":
      // A muted row is never unread; the flag shows once it is unmuted.
      return { ...row, unread: !row.muted };
    case "set_state":
      return intent.state === "muted"
        ? { ...row, muted: true, unread: false }
        : { ...row, muted: false };
    default:
      return row;
  }
}

type AppliedState = {
  intent: ReadIntent;
  readSeq: number;
  /** The list's marker when the write was sent. */
  marker: string | null;
  /** A read showed the row otherwise. */
  rewound?: boolean;
};

/** Scopes a live message applies to, whether or not their rows are listed yet. */
function messageTargets(message: LiveActivityMessage): ActivityTarget[] {
  if (message.agents) return [];
  const targets: ActivityTarget[] = [];
  if (message.rootId)
    targets.push({ channelId: message.channelId, rootId: message.rootId });
  if (!message.rootId || message.broadcast)
    targets.push({ channelId: message.channelId });
  return targets;
}

/** The rows and totals in memory, and every local change to them. Totals
 * move with a row's unread between relay reads; the next read's totals
 * replace the estimate. */
class ActivityList {
  rows: Map<string, ActivityRow>;
  totals: ActivityTotals | null;
  marker: string | null;
  mentions: readonly string[] | undefined;

  constructor(page?: ActivityPage) {
    this.rows = new Map(page?.rows.map((row) => [activityRowKey(row), row]));
    this.totals = page?.totals ?? null;
    this.marker = page?.marker ?? null;
    this.mentions = page?.unreadMentions ?? undefined;
  }

  put(next: ActivityRow, estimate: boolean) {
    const key = activityRowKey(next);
    if (estimate) this.adjust(this.rows.get(key), next);
    this.rows.set(key, next);
  }

  private adjust(previous: ActivityRow | undefined, next: ActivityRow) {
    if (previous?.unread === next.unread) return;
    const row = next.unread ? next : previous;
    if (!row) return;
    this.adjustTotal(row.kind, next.unread ? 1 : -1);
  }

  adjustTotal(kind: ActivityRow["kind"], delta: number) {
    const current = this.totals;
    if (!current || !delta) return;
    this.totals = Object.freeze({
      ...current,
      [kind]: Math.max(0, current[kind] + delta),
    });
  }

  /** Drops removed rows and any threads belonging to removed conversations in
   * one pass. */
  private drop(removed: ActivityPage["removed"]) {
    if (!removed.length) return;
    const keys = new Set(removed.map(activityRowKey));
    const left = new Set(
      removed
        .filter((entry) => CONVERSATIONS.has(entry.kind))
        .map((entry) => entry.id),
    );
    for (const [key, row] of this.rows) {
      const leftWith = row.kind === "thread" && left.has(row.channelId);
      if (leftWith || keys.has(key)) this.rows.delete(key);
    }
  }

  /** Keeps the list within `LIST_MAX_ROWS`: read and unmuted rows go first,
   * oldest first. Totals stay the relay's. */
  trim() {
    const over = this.rows.size - LIST_MAX_ROWS;
    if (over <= 0) return;
    const kept = (row: ActivityRow) => Number(row.unread || row.muted);
    const order = [...this.rows].sort(
      ([, a], [, b]) => kept(a) - kept(b) || a.at - b.at,
    );
    for (const [key] of order.slice(0, over)) this.rows.delete(key);
  }

  apply(page: ActivityPage, trim = true) {
    for (const row of page.rows) this.put(row, false);
    this.drop(page.removed);
    if (trim) this.trim();
    if (page.totals) {
      this.totals = page.totals;
      if (page.unreadMentions !== null) this.mentions = page.unreadMentions;
    }
    if (page.marker) this.marker = page.marker;
  }

  conversationKey(channelId: string) {
    return [...CONVERSATIONS]
      .map((kind) => `${kind}:${channelId}`)
      .find((key) => this.rows.has(key));
  }

  /** Row key for `target` if currently listed, verifying `channelId` on
   * threads so a thread id cannot match across channels. */
  keyFor(target: ActivityTarget) {
    if (!target.rootId) return this.conversationKey(target.channelId);
    const key = `thread:${target.rootId}`;
    return this.rows.get(key)?.channelId === target.channelId ? key : undefined;
  }

  private targetKey(intent: ReadIntent) {
    return this.keyFor(intent.target);
  }

  /** Applies `intent` to its row, if listed; returns the row it had. */
  intend(intent: ReadIntent) {
    const key = this.targetKey(intent);
    const row = key ? this.rows.get(key) : undefined;
    if (!row) return;
    this.put(optimistic(intent, row), true);
    return row;
  }

  /** The confirmed row targeted by `intent`, if currently listed. */
  rowFor(intent: ReadIntent) {
    const key = this.targetKey(intent);
    return key ? this.rows.get(key) : undefined;
  }

  /** Whether a held intent still applies to the confirmed row for
   * `entry.intent`. Non-`mark_through` intents (such as `mark_unread`) stay
   * active once their row is listed, even if queued before the first read.
   * A `mark_through` stays active when the row's preview is the marked
   * message itself, or still matches the preview captured when queued
   * (falling back to `at` when the row had no preview, since live `observe`
   * writes client `at` while the relay writes its arrival `at`). */
  matches(entry: HeldIntent) {
    const row = this.rowFor(entry.intent);
    if (!row) return false;
    if (entry.intent.type !== "mark_through") return true;
    const previewId = row.preview?.id ?? null;
    if (previewId === entry.intent.messageId) return true;
    if (entry.at === undefined) return previewId === null;
    if (entry.previewId !== null) return previewId === entry.previewId;
    return previewId === null && row.at === entry.at;
  }

  /** A shallow copy with still-applicable held intents overlaid for
   * `snapshot()` without mutating the confirmed list that `persist()` saves. */
  withHeld(entries: readonly HeldIntent[]) {
    if (!entries.length) return this;
    const view = new ActivityList();
    view.rows = new Map(this.rows);
    view.totals = this.totals;
    view.marker = this.marker;
    // Per docs/buzz-v1-activity.md, `mark_through` clears an earlier manual
    // `mark_unread` on the same scope; suppress superseded `mark_unread`
    // overlays even when a later preview change (such as another post or a
    // deleted message leaving `preview: null`) makes the `mark_through` itself
    // no longer match the row's current preview.
    const lastThrough = new Map<string, number>();
    entries.forEach(({ intent }, i) => {
      if (intent.type === "mark_through")
        lastThrough.set(scopeKeyOf(intent.target), i);
    });
    entries.forEach((entry, i) => {
      if (entry.intent.type === "mark_unread") {
        const throughAt = lastThrough.get(scopeKeyOf(entry.intent.target));
        if (throughAt !== undefined && i < throughAt) return;
      }
      if (this.matches(entry)) view.intend(entry.intent);
    });
    return view;
  }

  /** A broadcast read in its thread can leave a channel looking read
   * while an older mention still counts against the channel position. */
  needsOwnPostCheck({ channelId, rootId }: LiveActivityMessage) {
    if (this.totals?.mention !== 0) return true;
    const key = this.conversationKey(channelId);
    const conversation = key && this.rows.get(key);
    if (!conversation || conversation.unread || conversation.muted) return true;
    if (!rootId) return false;
    const thread = this.rows.get(`thread:${rootId}`);
    return (
      !thread || thread.channelId !== channelId || thread.unread || thread.muted
    );
  }

  /** Keys of listed rows that `message` applies to. */
  targets(message: LiveActivityMessage) {
    return messageTargets(message).flatMap((target) => {
      const key = this.keyFor(target);
      return key ? [key] : [];
    });
  }

  /** Applies a live message and returns the listed rows it changed. Someone
   * else's makes an unmuted row unread, and one you sent here reads it unless
   * it was marked unread. Your
   * own from elsewhere leaves unread alone: if you posted it on another device
   * it read the row, but if the relay sent it at its scheduled time it did
   * not. */
  observe(message: LiveActivityMessage, at: number) {
    const rows: ActivityRow[] = [];
    for (const key of this.targets(message)) {
      const next = this.touch(key, message, at);
      if (next) rows.push(next);
    }
    return rows;
  }

  touch(key: string | undefined, message: LiveActivityMessage, at: number) {
    const row = key ? this.rows.get(key) : undefined;
    if (!row || row.channelId !== message.channelId) return;
    const { id, pubkey, createdAt } = message;
    const unread = message.own
      ? row.unread && (!message.sentHere || !!row.unreadFrom)
      : row.unread || !row.muted;
    const next = { ...row, at, preview: { id, pubkey, createdAt }, unread };
    if (!unread && (row.unread || readHere.has(row))) readHere.add(next);
    this.put(next, true);
    return next;
  }

  wire() {
    return [...this.rows.values()].map(activityRowWire);
  }
}

/** Rows a message you sent here reads at once. The relay has not said so, and
 * still has a row that was marked unread as unread. */
const readHere = new WeakSet<ActivityRow>();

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

/** Fixed-size summary of live `observe()` updates and marks to one scope while
 * a read is in flight, preserving newer previews, unread state, and totals
 * even for rows the completing read adds for the first time. */
type LiveRowUpdate = {
  target: ActivityTarget;
  /** Unread state before the first update during this read, matching what
   * `page.totals` was computed against for rows omitted from `page.rows`. */
  startUnread: boolean;
  /** Latest live preview and receipt `at` applied locally during this read.
   * Undefined if only marks were. */
  preview?: Readonly<{
    id: string;
    pubkey: string;
    createdAt: number;
    at: number;
  }>;
  /** Latest definite read/unread live message (`sentHere` -> `"read"`, someone
   * else's -> `"unread"` with its event id). Undefined if only own messages
   * from elsewhere arrived. */
  definite?:
    | Readonly<{ state: "read" }>
    | Readonly<{ state: "unread"; messageId: string }>
    /** A mark on the row while it showed that message, applied after it. */
    | Readonly<{
        state: "marked";
        row: ActivityRow;
      }>;
};

export class ActivityStore {
  private readonly host: ActivityApiHost;
  private readonly storage: ActivityStorage;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly postWriteSyncDebounceMs: number;
  private list: ActivityList;
  private status: ActivityStatus;
  private failures = 0;
  private retryAt = 0;
  private retryClearable = false;
  private lastReadSuccessAt = 0;
  /** When a write echo last refreshed each row, since the last list read. */
  private echoedAt = new Map<string, number>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private reading: Promise<void> | undefined;
  private again = false;
  private closed = false;
  /** Monotonic sequence numbers for `since` reads that started and completed
   * without a reset, used by shadow persistence checks. */
  private sinceStarted = 0;
  private sinceCompleted = 0;
  /** Monotonic sequence incremented whenever any GET (`since` or `fill`)
   * starts, so a POST echo can tell a read that began after its dispatch. */
  private readSeq = 0;
  /** The latest read whose answer applied or will: a check's can be dropped,
   * so a check counts once applied. */
  private covering = 0;
  /** Bumped by `clear`, so a read or write begun before it is dropped. */
  private epoch = 0;
  private refreshed = false;
  private carried: boolean;
  private mutesMoved: boolean;
  private carryImport: boolean;
  private readonly _pendingMutes: Map<string, PendingMute>;
  private _preferredMutes: ReadonlySet<string> | undefined;
  private preferredMutesOwed = false;
  private readonly clearedPendingMutes = new Map<string, PendingMuteOrigin>();
  private pendingVersion = 0;
  private emitQueued = false;
  /** Applied `set_state`s per channel, with `readSeq` when they were
   * answered: a read started by then can predate the write, so its rows
   * get the state back, and the list keeps any marker it went back to. */
  private readonly appliedStates = new Map<string, AppliedState>();
  /** The marker the list holds while any applied state is rewound: the
   * first one's, so the oldest. */
  private rewoundMarker: { marker: string | null } | undefined;
  private flagsOwed = false;
  private flagsQueued = false;
  private nipRsSettled: boolean;
  private heldSeq = 0;
  private held: HeldIntent[] = [];
  private heldInFlight: HeldIntent[] = [];
  private heldDropped = 0;
  private heldFailures = 0;
  private heldRetryClearable = false;
  private heldRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private postWriteSyncTimer: ReturnType<typeof setTimeout> | undefined;
  private postWriteSyncDueAt = 0;
  /** Time (ms) at which the latest own message from elsewhere has waited a
   * full debounce delay to settle on the relay; 0 when none is pending. */
  private checkSettleAt = 0;
  /** Hard deadline (ms) for the current check window so a stream cannot put
   * off asking the relay forever; 0 when none is active. */
  private checkMaxWaitAt = 0;
  /** Fixed-size per-row summary of live `observe()` updates applied while a
   * read is in flight, merged on top of the response before trimming so newer
   * previews and totals are preserved. */
  private liveDuringRead: Map<string, LiveRowUpdate> | undefined;
  /** Deleted target IDs observed while a read is in flight, checked against
   * the resulting rows when that read applies. */
  private deletedDuringRead: Set<string> | undefined;
  /** Set when a deletion may have lowered `totals.mention`, until a read that
   * started after it applies. If that `since` read returns `totals: null` (the
   * relay omits count-only changes past its `since` overlap), one `limit=1`
   * page-one read refreshes `totals.mention` without moving `marker` or
   * replacing rows. */
  private pendingMentionTotalsCheck = false;
  /** Check again if a read discarded a `liveDuringRead` override or exceeded
   * the per-read deleted ID cap. */
  private recheckDuringRead = false;
  private staleSyncTimer: ReturnType<typeof setTimeout> | undefined;
  private staleSyncAt = 0;
  private flushingHeld = false;
  private carrying = 0;
  /** Incremented whenever a write starts (`flushHeld` or `carry`), so an
   * in-flight own-message check can drop its reply and keep the old marker for
   * the post-write refresh. */
  private writeSeq = 0;
  private pendingCheckRead = false;
  private checkDueOnWriteFailure = false;
  /** Latest `readSeq` (`since` or `fill`) that updated each row key, preventing
   * a slower POST's echoed rows from overwriting a newer `since` read. */
  private readonly rowReadSeq = new Map<string, number>();
  // Only the reading handle retains the marks whose outcomes it needs.
  private readonly appliedMarks = new WeakMap<ReadIntent, number>();
  /** The `readSeq` of the latest list read applied. */
  private landedRead = 0;

  private ownSignals: readonly string[] = [];
  private sendingFollows: Promise<unknown> = Promise.resolve();
  private readonly inFlight = new Set<ReadIntent>();
  /** Intents already counted once toward `writeOutcomes.unknown` so backoff
   * retries during an outage never multiply `unknown` counts. */
  private readonly countedUnknown = new WeakSet<ReadIntent>();
  private readonly writeOutcomes = {
    applied: 0,
    blocked: 0,
    invalid: 0,
    unknown: 0,
  };
  private readonly readCounts = {
    since: 0,
    fill: 0,
    reset: 0,
    failures: 0,
    retryAfter: 0,
  };
  /** Dispatch-to-answer times of the batches that applied a `mark_through`. */
  private readonly settleSamples: number[] = [];
  /** Round-trip times of each successful `GET /me/activity` request. */
  private readonly readSamples: number[] = [];
  private firstReadyKind: "fill" | "since" | undefined;
  /** Monotonic counter incremented whenever health metrics (write outcomes,
   * read counts, held queue, or settle samples) change, so subscribers can
   * detect health updates in O(1) without calling `snapshot()`. */
  private healthSeq = 0;
  private writing: Promise<unknown> = Promise.resolve();
  private hydrated: Promise<void> | undefined;
  private state: ActivityState | undefined;
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<() => void>();

  constructor({
    host,
    storage,
    now,
    random,
    carried,
    nipRsSettled = false,
    postWriteSyncDebounceMs = POST_WRITE_SYNC_DEBOUNCE_MS,
  }: ActivityStoreOptions) {
    this.host = host;
    this.storage = storage;
    this.now = now ?? Date.now;
    this.random = random ?? Math.random;
    this.postWriteSyncDebounceMs = Math.max(0, postWriteSyncDebounceMs);
    const flags = loadFlags(storage.flags);
    this.carried = carried ?? flags.carried;
    this.mutesMoved = flags.mutesMoved;
    this.carryImport = flags.carryImport;
    this._pendingMutes = flags.pendingMutes;
    this._preferredMutes = flags.preferredMutes;
    this.nipRsSettled = nipRsSettled;
    let rawSaved: unknown;
    try {
      rawSaved = storage.load();
    } catch {
      rawSaved = undefined;
    }
    if (isPromiseLike(rawSaved)) {
      this.list = new ActivityList();
      this.status = "empty";
      const epoch = this.epoch;
      this.hydrated = Promise.resolve(rawSaved)
        .then((loaded) => {
          if (this.closed || epoch !== this.epoch || this.refreshed) return;
          const saved = parseSavedPage(loaded);
          if (!saved || this.list.marker !== null) return;
          this.list = new ActivityList(saved);
          this.status = "ready";
          this.emit();
        })
        .catch(() => {})
        .finally(() => {
          this.hydrated = undefined;
        });
    } else {
      const saved = parseSavedPage(rawSaved);
      this.list = new ActivityList(saved);
      this.status = saved ? "ready" : "empty";
    }
  }

  get relayStatus(): ActivityStatus {
    return this.status;
  }

  get isRefreshed() {
    return this.refreshed;
  }

  /** Whether the relay applied this `mark_through` or `mark_unread`. */
  applied(intent: ReadIntent) {
    return this.appliedMarks.has(intent);
  }

  /** Whether `intent` is still waiting for the relay's answer. */
  queued(intent: ReadIntent) {
    return [...this.heldInFlight, ...this.held].some(
      (entry) => entry.intent === intent,
    );
  }

  /** Whether a list read started after the relay applied `intent` has landed;
   * for one from before a restart, any list read. */
  readSince(intent: ReadIntent | undefined) {
    const applied = intent ? this.appliedMarks.get(intent) : 0;
    return this.landedRead > (applied ?? Infinity);
  }

  /** The row as the relay last had it, without the marks still waiting;
   * undefined while only a message sent here has read it. */
  confirmedRow(target: ActivityTarget) {
    const row = this.list.rowFor({ type: "mark_unread", target });
    return row && !readHere.has(row) ? row : undefined;
  }

  /** The confirmed rows marked unread from a message. */
  rowsMarkedUnread() {
    return [...this.list.rows.values()].filter((row) => row.unreadFrom);
  }

  /** Whether a list read, or a write echo of `row`, landed within the last
   * `ms`. */
  rowWithin(row: ActivityRow, ms: number) {
    const at = Math.max(
      this.lastReadSuccessAt,
      this.echoedAt.get(activityRowKey(row)) ?? 0,
    );
    return at > 0 && this.now() - at < ms;
  }

  /** Resolves after the first successful read this session, starting one if
   * none is running; a read in backoff resolves when its retry succeeds. */
  whenRefreshed(): Promise<void> {
    if (this.refreshed) return Promise.resolve();
    void this.sync();
    return new Promise((resolve) => {
      const stop = this.subscribe(() => {
        if (!this.refreshed) return;
        stop();
        resolve();
      });
    });
  }
  get isCarried() {
    return this.carried;
  }

  get isMutesMoved() {
    return this.mutesMoved;
  }

  /** Whether the relay advertised `buzz-v1-carry-state` in NIP-11. */
  get supportsCarryState() {
    return this.host.carryState === true;
  }

  get supportsFollowSync() {
    return this.host.followSync === true;
  }

  /** The viewer's thread follows that changed after `after`. */
  readFollows = async (after: number) =>
    parseFollowPage(await this.request(followsQuery(after)));

  /** Sends follows beside the mark queue, so neither waits for the other. The
   * rows they change are left to the caller's next `refresh()`. */
  sendFollows = (intents: readonly ReadIntent[]) => {
    const sent = this.write(intents);
    this.sendingFollows = sent;
    return sent;
  };

  /** Whether the relay advertised `buzz-v1-read-state-signal` in NIP-11. */
  get supportsReadStateSignal() {
    return this.host.readStateSignal === true;
  }

  /** Whether this client's own write sent the read-state signal with this
   * content. The read after every write already covers it. */
  sentSignal(content: string) {
    return this.ownSignals.includes(content);
  }

  /** Whether a `carry_state` import was already saved, here or by another
   * window; if so, the carried mutes still pending in shared storage become the
   * only import list, so a restart or stale window resumes just those. */
  resumeCarryImport() {
    const saved = loadFlags(this.storage.flags);
    this.carryImport ||= saved.carryImport;
    if (!this.carryImport) return false;
    this.persistFlags();
    for (const [id, entry] of saved.pendingMutes)
      if (entry.origin === "carry" && !this._pendingMutes.has(id))
        this._pendingMutes.set(id, entry);
    return true;
  }

  /** Saves the `carry_state` import decision with its pending mutes before the
   * first write. */
  saveCarryImport() {
    if (this.closed || this.carryImport) return;
    this.carryImport = true;
    this.persistFlags();
  }

  /** Persisted unsettled or reversed mute states (with carry/live origin) that
   * must survive restarts until confirmed on the relay. */
  get pendingMutes(): ReadonlyMap<string, PendingMute> {
    return this._pendingMutes;
  }

  /** The muted preferences the relay was last brought up to date with, kept
   * across restarts so a change made while the app was closed is noticed. */
  get preferredMutes(): ReadonlySet<string> | undefined {
    return this._preferredMutes;
  }

  savePreferredMutes(muted: ReadonlySet<string>) {
    if (this.closed) return;
    const ids = [...muted].filter(isActivityChannelUuid);
    const saved = this._preferredMutes;
    if (saved?.size === ids.length && ids.every((id) => saved.has(id))) return;
    this._preferredMutes = new Set(ids);
    this.preferredMutesOwed = true;
    this.persistFlagsSoon();
  }

  /** Changes whenever `pendingMutes` does; subscribers hear of it. */
  get pendingMutesVersion() {
    return this.pendingVersion;
  }

  private pendingMutesChanged() {
    this.pendingVersion++;
    this.persistFlagsSoon();
    if (this.emitQueued) return;
    this.emitQueued = true;
    queueMicrotask(() => {
      this.emitQueued = false;
      this.emit();
    });
  }

  setPendingMute(
    channelId: string,
    state: "muted" | "default",
    origin: PendingMuteOrigin = "live",
  ) {
    if (this.closed || !isActivityChannelUuid(channelId)) return;
    this.clearedPendingMutes.delete(channelId);
    const effectiveOrigin: PendingMuteOrigin =
      state === "muted" ? origin : "live";
    const current = this._pendingMutes.get(channelId);
    if (current?.state === state && current.origin === effectiveOrigin) return;
    this._pendingMutes.set(channelId, { state, origin: effectiveOrigin });
    this.pendingMutesChanged();
  }

  clearPendingMute(channelId: string, expected?: PendingMute) {
    if (this.closed) return;
    const existing = this._pendingMutes.get(channelId);
    if (!existing || (expected !== undefined && existing !== expected)) return;
    this._pendingMutes.delete(channelId);
    if (this.clearedPendingMutes.get(channelId) !== "live")
      this.clearedPendingMutes.set(channelId, existing.origin);
    this.pendingMutesChanged();
  }

  get writesOpen() {
    return this.carried && this.nipRsSettled;
  }

  get heldCount() {
    return this.heldInFlight.length + this.held.length;
  }

  /** Target keys with held or in-flight writes (`channelId` for channel-wide
   * writes, `channelId/rootId` for thread writes), for shadow comparison. */
  pendingWriteKeys(): ReadonlySet<string> {
    const intents = [
      ...this.heldInFlight.map((entry) => entry.intent),
      ...this.held.map((entry) => entry.intent),
      ...this.inFlight,
    ];
    return new Set(
      intents.map(({ target }) =>
        target.rootId === undefined
          ? target.channelId
          : `${target.channelId}/${target.rootId}`,
      ),
    );
  }

  get hasAnyPendingWrite() {
    return this.pendingWriteKeys().size > 0;
  }

  get healthVersion(): number {
    return this.healthSeq;
  }

  /** Point-in-time snapshot of write outcomes, read counts, and settle latencies. */
  healthSnapshot(): ActivityHealthSnapshot {
    return Object.freeze({
      writes: Object.freeze({
        ...this.writeOutcomes,
        held: this.heldInFlight.length + this.held.length,
        dropped: this.heldDropped,
      }),
      reads: Object.freeze({ ...this.readCounts }),
      settleSamples: freezeArray([...this.settleSamples]),
      readSamples: freezeArray([...this.readSamples]),
      ...(this.firstReadyKind !== undefined
        ? { firstReadyKind: this.firstReadyKind }
        : {}),
    });
  }

  /** List reads that succeeded. Unlike `healthVersion`, writes and failed reads
   * leave it alone. */
  get listReads() {
    return this.readCounts.since + this.readCounts.fill;
  }

  get sinceReadStarted() {
    return this.sinceStarted;
  }

  get lastReadStarted() {
    return this.readSeq;
  }

  /** The latest `lastReadStarted` whose answer is not dropped. */
  get coveringRead() {
    return this.covering;
  }

  get sinceReadCompleted() {
    return this.sinceCompleted;
  }

  /** Opens or closes the carryover write gate; flushes held intents once both
   * gates are open. */
  setCarried(value = true) {
    if (this.closed || this.carried === value) return;
    this.carried = value;
    if (this.writesOpen) this.flushHeld();
    this.emit();
  }

  /** Resolves once initial async storage hydration completes (immediately when
   * storage loaded synchronously or has already hydrated). */
  whenHydrated = (): Promise<void> => this.hydrated ?? Promise.resolve();

  /** The newest queued mark so far: carryover reads it as each plan pass
   * pins its read state, so the marks that pass already reflects count as
   * queued before the carry. */
  get heldCursor() {
    return this.heldSeq;
  }

  /** Marks one-time NIP-RS carryover done, drops each held `mark_through` at
   * or before `heldCursor` on a scope the move just carried as unread (the
   * plan already reflected it, so sending it after `carry_unread` would clear
   * the carry), persists the flag, and opens the write hold once NIP-RS has
   * settled. */
  settleCarryover(carriedScopes?: ReadonlySet<string>, heldCursor = 0) {
    if (this.closed || this.carried) return;
    this.carried = true;
    this.held = this.held.filter(
      (entry) =>
        !carriedScopes ||
        entry.seq > heldCursor ||
        entry.intent.type !== "mark_through" ||
        !carriedScopes.has(scopeKeyOf(entry.intent.target)),
    );
    this.persistFlags();
    if (this.writesOpen) this.flushHeld();
    this.emit();
  }

  /** Marks one-time mute move done and persists the flag. */
  settleMutes() {
    if (this.closed || this.mutesMoved) return;
    this.mutesMoved = true;
    this.persistFlags();
    this.emit();
  }
  /** Opens or closes the NIP-RS settled write gate; flushes held intents once
   * both gates are open. */
  setNipRsSettled(value = true) {
    if (this.closed || this.nipRsSettled === value) return;
    this.nipRsSettled = value;
    if (this.writesOpen) this.flushHeld();
    this.emit();
  }

  /** A copy per change, so a consumer can compare snapshots by identity.
   * Held intents are overlaid here only, never written into `this.list`. */
  snapshot = (): ActivityState => {
    if (!this.state) {
      const overlaid =
        this.heldInFlight.length || this.held.length
          ? this.list.withHeld([...this.heldInFlight, ...this.held])
          : undefined;
      this.state = Object.freeze({
        status: this.status,
        rows: overlaid ? overlaid.rows : new Map(this.list.rows),
        totals: (overlaid ?? this.list).totals,
        mentions: this.list.mentions,
      });
    }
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

  /** Saves the flags once per microtask, so a burst of mute changes (the move
   * seeds one per muted channel) is one storage write. */
  private persistFlagsSoon() {
    if (this.flagsQueued) return;
    this.flagsQueued = true;
    queueMicrotask(() => {
      if (this.flagsQueued) this.persistFlags();
    });
  }

  private persistFlags() {
    this.flagsQueued = false;
    const storage = this.storage.flags;
    if (this.closed || !storage) return;
    // Merge with what another window saved: flags only turn on, its pending
    // mutes stay unless this window settled them, and a carried import never
    // overwrites or clears another window's live mute.
    const saved = loadFlags(storage);
    for (const [id, clearedOrigin] of this.clearedPendingMutes) {
      if (
        clearedOrigin === "live" ||
        saved.pendingMutes.get(id)?.origin !== "live"
      )
        saved.pendingMutes.delete(id);
    }
    for (const [id, entry] of this._pendingMutes) {
      const shared = saved.pendingMutes.get(id);
      if (entry.origin === "carry" && shared?.origin !== "carry") {
        // Once the import is saved, shared storage alone lists unfinished
        // imports, so drop one another window finished.
        if (saved.carryImport && !shared) this._pendingMutes.delete(id);
        if (shared || saved.carryImport) continue;
      }
      saved.pendingMutes.set(id, entry);
    }
    const pendingEntries = [...saved.pendingMutes];
    const preferredMutes = this.preferredMutesOwed
      ? this._preferredMutes
      : saved.preferredMutes;
    const liveEntries = pendingEntries.filter(
      ([, entry]) => entry.origin === "live",
    );
    const carriedIds = pendingEntries
      .filter(([, entry]) => entry.origin === "carry")
      .map(([id]) => id);
    const ok = storage.save({
      v: 1,
      carried: this.carried || saved.carried,
      mutesMoved: this.mutesMoved || saved.mutesMoved,
      ...(this.carryImport || saved.carryImport ? { carryImport: true } : {}),
      ...(liveEntries.length
        ? {
            pendingMutes: Object.fromEntries(
              liveEntries.map(([id, entry]) => [id, entry.state]),
            ),
          }
        : {}),
      ...(carriedIds.length ? { carriedMutes: carriedIds } : {}),
      ...(preferredMutes ? { preferredMutes: [...preferredMutes] } : {}),
    });
    this.flagsOwed = !ok;
    if (!ok) return;
    this.clearedPendingMutes.clear();
    this.preferredMutesOwed = false;
  }

  private persist(saveList = true) {
    if (this.closed) return;
    if (this.flagsOwed) this.persistFlags();
    if (!saveList || this.list.marker === null) return;
    void Promise.resolve(
      this.storage.save({
        v: SAVED_LIST_VERSION,
        marker: this.list.marker,
        rows: this.list.wire(),
        totals: this.list.totals,
        mentions: this.list.mentions,
      }),
    ).catch(() => false);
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
    const startedAt = this.now();
    const page = parseActivityPage(await this.request(activityQuery(read)));
    this.readSamples.push(Math.max(0, this.now() - startedAt));
    if (this.readSamples.length > SETTLE_SAMPLES_MAX) this.readSamples.shift();
    return page;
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

  private get writeActive() {
    return this.flushingHeld || this.carrying > 0;
  }

  private mergeRow(pageRow: ActivityRow, update: LiveRowUpdate): ActivityRow {
    const { preview, definite } = update;
    const marked = definite?.state === "marked" ? definite.row : undefined;
    const pageId = pageRow.preview?.id;
    // Under a mark alone, a page row with another message is the newer one.
    if (
      preview
        ? preview.id === pageId && !marked
        : !marked || marked.preview?.id !== pageId
    )
      return pageRow;
    let unread = pageRow.unread;
    if (marked) unread = marked.unread;
    else if (definite?.state === "read") {
      if (!pageRow.unreadFrom) unread = false;
    } else if (definite?.state === "unread" && pageId !== definite.messageId)
      unread = true;
    const { unreadFrom, readThrough, readAt, readPreview } = marked ?? pageRow;
    const merged = {
      ...pageRow,
      unreadFrom,
      readThrough,
      readAt,
      readPreview,
      unread: unread && !pageRow.muted,
    };
    if (!preview) return merged;
    const { id, pubkey, createdAt, at } = preview;
    const next = { ...merged, preview: { id, pubkey, createdAt }, at };
    if (pageRow.unread && !next.unread) readHere.add(next);
    return next;
  }

  /** Applies a `since` page beneath any fixed-size per-scope live updates
   * recorded while it was in flight, reconciling totals by net change for both
   * present and omitted rows and trimming last so newly unread rows are not
   * evicted. */
  private applyPageWithLive(
    list: ActivityList,
    page: ActivityPage,
    live: ReadonlyMap<string, LiveRowUpdate>,
  ) {
    if (
      !live.size ||
      (!page.rows.length && !page.removed.length && page.totals === null)
    ) {
      list.apply(page);
      return;
    }
    const prevUnread =
      page.totals === null
        ? new Map(
            page.rows.map((row) => {
              const key = activityRowKey(row);
              return [key, list.rows.get(key)?.unread ?? row.unread];
            }),
          )
        : undefined;
    const { marker } = list;
    list.apply(page, false);
    const inPage = new Set(page.rows.map(activityRowKey));
    for (const update of live.values()) {
      const key = list.keyFor(update.target);
      const current = key ? list.rows.get(key) : undefined;
      if (!key || !current) continue;
      if (inPage.has(key)) {
        const merged = this.mergeRow(current, update);
        const baseline = prevUnread?.get(key) ?? current.unread;
        list.rows.set(key, merged);
        // The page may hold a newer change than the mark, made elsewhere: the
        // read that follows the mark asks for it again. A newer message needs no
        // help: the relay repeats recent ones.
        if (
          update.definite?.state === "marked" &&
          merged.unread !== current.unread
        )
          list.marker = marker;
        list.adjustTotal(merged.kind, Number(merged.unread) - Number(baseline));
      } else if (page.totals !== null) {
        list.adjustTotal(
          current.kind,
          Number(current.unread) - Number(update.startUnread),
        );
      }
    }
    list.trim();
  }

  /** The list after one read: `list` with a `since` page applied, or a
   * fresh one from page one (`page` undefined). Live updates observed while the
   * read is in flight are merged, as its answer can predate them. When
   * `shouldDrop` turns true before applying, leaves `list` and its marker
   * untouched. */
  private async readOnce(
    list: ActivityList,
    isCheck: boolean,
    checkMentionTotals: boolean,
    shouldDrop: () => boolean,
  ) {
    const readSeq = ++this.readSeq;
    if (!isCheck) this.covering = readSeq;
    const live = new Map<string, LiveRowUpdate>();
    this.liveDuringRead = live;
    try {
      if (list.marker !== null) {
        const sinceSeq = ++this.sinceStarted;
        const page = await this.readPage({ since: list.marker });
        if (shouldDrop())
          return {
            list,
            sinceSeq,
            readSeq,
            page,
            dropped: true as const,
          };
        if (!page.reset) {
          let countPage: ActivityPage | undefined;
          if (
            checkMentionTotals &&
            page.totals === null &&
            (list.totals?.mention ?? 0) > 0
          ) {
            if (this.again) {
              // Carry the count check to the already-queued refresh so it runs
              // first instead of delaying row updates behind `limit=1`.
              this.pendingMentionTotalsCheck = true;
            } else {
              // Consume deletions that arrived during `since` (the recount
              // starts after them) while keeping `deletedDuringRead` for
              // preview checks and catching any deletions after `limit=1`
              // starts.
              this.pendingMentionTotalsCheck = false;
              countPage = await this.readPage({ limit: 1 });
              if (shouldDrop())
                return {
                  list,
                  sinceSeq,
                  readSeq,
                  page,
                  dropped: true as const,
                };
            }
          }
          this.applyPageWithLive(list, page, live);
          if (countPage?.totals && list.totals)
            list.totals = Object.freeze({
              ...list.totals,
              mention: countPage.totals.mention,
            });
          return {
            list,
            sinceSeq,
            readSeq,
            page,
            dropped: false as const,
          };
        }
        this.readCounts.reset++;
      }
      const filled = await this.fill();
      if (shouldDrop())
        return {
          list: filled,
          sinceSeq: undefined,
          readSeq,
          page: undefined,
          dropped: true as const,
        };
      if (live.size) {
        for (const update of live.values()) {
          const key = filled.keyFor(update.target);
          const current = key ? filled.rows.get(key) : undefined;
          // The page may hold a newer change than a mark, made elsewhere. The
          // read that follows the mark brings it if the page is older.
          if (!current || update.definite?.state === "marked") continue;
          filled.put(this.mergeRow(current, update), true);
        }
        filled.trim();
      }
      return {
        list: filled,
        sinceSeq: undefined,
        readSeq,
        page: undefined,
        dropped: false as const,
      };
    } finally {
      if (this.liveDuringRead === live) this.liveDuringRead = undefined;
    }
  }

  /** Whether a failure reflects a connectivity or server outage without a
   * relay `Retry-After`, so a reconnect may clear its backoff. */
  private static isOutageError(error: unknown) {
    return (
      !(error instanceof ActivityReadError) ||
      ((error.status === 408 || error.status >= 500) &&
        error.retryAfterMs === 0)
    );
  }

  private failed(error: unknown) {
    this.failures++;
    this.readCounts.failures++;
    if (error instanceof ActivityReadError && error.retryAfterMs > 0)
      this.readCounts.retryAfter++;
    this.retryClearable = ActivityStore.isOutageError(error);
    this.healthSeq++;
    const wait = retryDelay(error, this.failures, this.random);
    this.retryAt = this.now() + wait;
    const known =
      this.list.rows.size ||
      this.list.marker !== null ||
      this.list.totals !== null;
    this.status = known ? "stale" : "empty";
    clearTimeout(this.retryTimer);
    // Timers can fire a little early against the clock: this read is due.
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.retryAt = 0;
      void this.sync();
    }, wait);
  }

  private async readAndApply(isCheck: boolean) {
    const epoch = this.epoch;
    if (this.hydrated) {
      await this.hydrated;
      if (this.closed || epoch !== this.epoch) return;
    }
    if (isCheck && this.writeActive) {
      this.deferCheckForActiveWrite(epoch);
      return;
    }
    const writeSeqAtStart = this.writeSeq;
    const checkMentionTotals = this.pendingMentionTotalsCheck;
    this.pendingMentionTotalsCheck = false;
    const deleted = new Set<string>();
    this.deletedDuringRead = deleted;
    this.recheckDuringRead = false;
    try {
      const { list, sinceSeq, readSeq, page, dropped } = await this.readOnce(
        this.list,
        isCheck,
        checkMentionTotals,
        () =>
          this.closed ||
          epoch !== this.epoch ||
          (isCheck && this.writeSeq !== writeSeqAtStart),
      );
      // Cleared or closed meanwhile: this read was for what came before.
      if (this.closed || epoch !== this.epoch) return;
      if (dropped) {
        if (checkMentionTotals) this.pendingMentionTotalsCheck = true;
        // A write started during this check; drop the reply and keep the old
        // marker for the post-write refresh, leaving a check due if the write
        // fails instead of refreshing.
        if (!this.again && this.postWriteSyncTimer === undefined)
          this.rearmDroppedCheck(epoch);
        return;
      }
      this.firstReadyKind ??= page ? "since" : "fill";
      this.list = list;
      this.covering = readSeq;
      this.landedRead = readSeq;
      for (const [channelId, applied] of this.appliedStates)
        if (readSeq > applied.readSeq) this.appliedStates.delete(channelId);
        else this.restate(applied);
      this.holdMarker();
      if (page) {
        // Removed keys keep their `readSeq` too, so a slower POST echo cannot
        // re-insert a row this read removed.
        for (const row of [...page.rows, ...page.removed])
          this.rowReadSeq.set(activityRowKey(row), readSeq);
      } else {
        this.rowReadSeq.clear();
        for (const row of this.list.rows.values())
          this.rowReadSeq.set(activityRowKey(row), readSeq);
      }
      this.readCounts[page ? "since" : "fill"]++;
      this.healthSeq++;
      if (sinceSeq !== undefined) this.sinceCompleted = sinceSeq;
      this.refreshed = true;
      this.failures = 0;
      this.retryAt = 0;
      this.retryClearable = false;
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.lastReadSuccessAt = this.now();
      this.echoedAt.clear();
      this.status = "ready";
      this.persist(
        !page ||
          page.rows.length > 0 ||
          page.removed.length > 0 ||
          page.totals !== null ||
          checkMentionTotals,
      );
      const checksMention =
        this.pendingMentionTotalsCheck && this.hasUnreadMentions();
      this.pendingMentionTotalsCheck = checksMention;
      if (
        this.recheckDuringRead ||
        this.hasPreview(deleted) ||
        (checksMention && !this.again)
      )
        this.scheduleCheck(deleted.size > 0 ? DELETION_CHECK_JITTER_MS : 0);
      if (this.heldRetryTimer === undefined) this.flushHeld();
    } catch (error) {
      if (this.closed || epoch !== this.epoch) return;
      if (checkMentionTotals) this.pendingMentionTotalsCheck = true;
      this.failed(error);
      this.again = false;
    } finally {
      if (this.deletedDuringRead === deleted) {
        this.deletedDuringRead = undefined;
        this.recheckDuringRead = false;
      }
    }
  }

  private async run() {
    do {
      this.again = false;
      const isCheck = this.pendingCheckRead;
      this.pendingCheckRead = false;
      if (this.status === "empty") this.status = "loading";
      this.emit();
      await this.readAndApply(isCheck);
      this.emit();
    } while (this.again && !this.closed);
  }

  private startSync(isCheck: boolean): Promise<void> {
    if (this.closed || this.now() < this.retryAt) return Promise.resolve();
    clearTimeout(this.staleSyncTimer);
    this.staleSyncTimer = undefined;
    this.staleSyncAt = 0;
    if (this.reading) {
      this.pendingCheckRead = this.again
        ? this.pendingCheckRead && isCheck
        : isCheck;
      this.again = true;
      return this.reading;
    }
    this.pendingCheckRead = isCheck;
    this.reading = this.run().finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  }

  /** Reads `since` (or page one with no marker). Concurrent calls share one
   * read, plus one more after it when asked meanwhile. Waits out a backoff. */
  sync = (): Promise<void> => this.startSync(false);

  /** Clears read and write backoffs caused by network or server errors (with
   * no relay `Retry-After`) when the connection returns. Returns whether a
   * pending read retry was cleared so callers can start a replacement read. */
  reconnect(): boolean {
    if (this.closed) return false;
    const clearedRead =
      this.retryClearable &&
      (this.retryTimer !== undefined || this.retryAt > 0);
    if (clearedRead) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.failures = 0;
      this.retryAt = 0;
      this.retryClearable = false;
    }
    if (this.heldRetryClearable && this.heldRetryTimer !== undefined) {
      clearTimeout(this.heldRetryTimer);
      this.heldRetryTimer = undefined;
      this.heldFailures = 0;
      this.heldRetryClearable = false;
      this.flushHeld();
    }
    return clearedRead;
  }

  /** `sync()` in place of the read scheduled after a write, unless a
   * live message still needs time to settle on the relay. */
  syncNow = (): Promise<void> => {
    if (this.checkSettleAt <= this.now()) this.clearPendingSyncTimer();
    return this.sync();
  };

  /** Refreshes `since` after a DM visibility change: shares a settling check
   * that will start after this confirmation, otherwise consumes any eligible
   * post-write sync timer with an immediate read. */
  observeVisibilityChange = (): Promise<void> => {
    if (this.closed) return Promise.resolve();
    if (
      this.postWriteSyncTimer !== undefined &&
      this.checkSettleAt > this.now()
    )
      return Promise.resolve();
    return this.syncNow();
  };

  /** Reads the rows a carry or a follow changed. That covers the read a mark
   * scheduled too, but not a check still settling. */
  refresh = () => {
    this.checkDueOnWriteFailure = false;
    void this.syncNow();
  };

  /** Runs `sync()` immediately when no successful read landed within
   * `minAgeMs`; otherwise schedules one trailing read at floor expiry so
   * changes made on another device during the window still arrive without
   * requiring another focus or write. */
  syncIfStale = (minAgeMs: number): Promise<void> => {
    if (this.closed) return Promise.resolve();
    if (this.lastReadSuccessAt > 0) {
      const elapsed = this.now() - this.lastReadSuccessAt;
      if (elapsed < minAgeMs) {
        const wait = Math.max(0, minAgeMs - elapsed);
        const dueAt = this.now() + wait;
        if (this.staleSyncTimer === undefined || dueAt < this.staleSyncAt) {
          clearTimeout(this.staleSyncTimer);
          this.staleSyncAt = dueAt;
          const epoch = this.epoch;
          this.staleSyncTimer = setTimeout(() => {
            this.staleSyncTimer = undefined;
            this.staleSyncAt = 0;
            if (!this.closed && epoch === this.epoch) void this.sync();
          }, wait);
        }
        return Promise.resolve();
      }
    }
    return this.sync();
  };

  private maxCheckWaitMs() {
    return Math.ceil(this.postWriteSyncDebounceMs * CHECK_MAX_WAIT_FACTOR);
  }

  private dropQueuedCheck() {
    if (this.again && this.pendingCheckRead) {
      this.again = false;
      this.pendingCheckRead = false;
    }
  }

  private clearPendingSyncTimer() {
    clearTimeout(this.postWriteSyncTimer);
    this.postWriteSyncTimer = undefined;
    this.postWriteSyncDueAt = 0;
    this.checkSettleAt = 0;
    this.checkMaxWaitAt = 0;
    this.checkDueOnWriteFailure = false;
    this.dropQueuedCheck();
  }

  private deferCheckForActiveWrite(epoch = this.epoch) {
    if (this.closed || epoch !== this.epoch) return;
    if (this.postWriteSyncDebounceMs > 0) {
      const now = this.now();
      this.checkSettleAt = Math.max(this.checkSettleAt, now);
      this.armSyncTimer(epoch, now + this.postWriteSyncDebounceMs);
    } else {
      this.checkDueOnWriteFailure = true;
    }
  }

  private runCheck() {
    if (this.closed) return;
    if (this.writeActive) {
      this.deferCheckForActiveWrite();
      return;
    }
    void this.startSync(true);
  }

  private rearmDroppedCheck(epoch: number) {
    if (this.closed || epoch !== this.epoch) return;
    if (this.postWriteSyncDebounceMs > 0 || this.writeActive) {
      this.deferCheckForActiveWrite(epoch);
    } else {
      this.pendingCheckRead = true;
      this.again = true;
    }
  }

  private armSyncTimer(epoch: number, dueAt: number) {
    if (this.closed || epoch !== this.epoch) return;
    const delay = Math.max(0, dueAt - this.now());
    clearTimeout(this.postWriteSyncTimer);
    this.postWriteSyncDueAt = dueAt;
    this.postWriteSyncTimer = setTimeout(() => {
      this.postWriteSyncTimer = undefined;
      this.postWriteSyncDueAt = 0;
      if (this.closed || epoch !== this.epoch) return;
      const now = this.now();
      // Skip the check while a write is pending; a successful write's refresh
      // covers both, and a failed write leaves this timer due.
      if (this.writeActive) {
        this.armSyncTimer(epoch, now + this.postWriteSyncDebounceMs);
        return;
      }
      // Timers can fire slightly early on fractional delays; finish the wait
      // before reading so the relay has had the full settle window.
      if (now < dueAt) {
        this.armSyncTimer(epoch, dueAt);
        return;
      }
      const isCheck = this.checkSettleAt > 0;
      if (this.checkSettleAt > now) {
        this.checkMaxWaitAt = now + this.maxCheckWaitMs();
        this.armSyncTimer(
          epoch,
          Math.min(this.checkSettleAt, this.checkMaxWaitAt),
        );
      } else {
        this.checkSettleAt = 0;
        this.checkMaxWaitAt = 0;
      }
      if (isCheck) this.runCheck();
      else void this.sync();
    }, delay);
  }

  private schedulePostWriteSync(epoch: number) {
    if (this.closed || epoch !== this.epoch) return;
    this.checkDueOnWriteFailure = false;
    this.dropQueuedCheck();
    if (this.postWriteSyncDebounceMs <= 0) {
      this.clearPendingSyncTimer();
      void this.sync();
      return;
    }
    const now = this.now();
    // Restarting the full post-write delay covers every earlier check too.
    this.checkSettleAt = 0;
    this.checkMaxWaitAt = now + this.maxCheckWaitMs();
    this.armSyncTimer(epoch, now + this.postWriteSyncDebounceMs);
  }

  /** Asks the relay what a live message or deletion changed beyond its listed
   * rows. Short bursts coalesce into one read within the bounded wait; a
   * stream keeps reading at the bound and schedules a trailing read only when
   * the latest change still needs time to settle. */
  private scheduleCheck(jitterMs = 0) {
    if (this.postWriteSyncDebounceMs <= 0) {
      this.runCheck();
      return;
    }
    const now = this.now();
    const settleAt = now + this.postWriteSyncDebounceMs;
    const jitter = jitterMs > 0 ? Math.floor(this.random() * jitterMs) : 0;
    this.checkSettleAt = Math.max(this.checkSettleAt, settleAt);
    if (this.postWriteSyncTimer === undefined) {
      this.checkMaxWaitAt = now + this.maxCheckWaitMs() + jitterMs;
      this.armSyncTimer(this.epoch, settleAt + jitter);
      return;
    }
    if (jitterMs === 0) {
      this.checkMaxWaitAt = Math.min(
        this.checkMaxWaitAt,
        now + this.maxCheckWaitMs(),
      );
      const dueAt = Math.min(this.checkSettleAt, this.checkMaxWaitAt);
      if (
        (this.checkSettleAt <= this.checkMaxWaitAt &&
          dueAt !== this.postWriteSyncDueAt) ||
        dueAt < this.postWriteSyncDueAt
      )
        this.armSyncTimer(this.epoch, dueAt);
      return;
    }
    const dueAt = Math.min(settleAt + jitter, this.checkMaxWaitAt);
    if (dueAt > this.postWriteSyncDueAt) this.armSyncTimer(this.epoch, dueAt);
  }

  /** The relay's outcomes, plus any capped `Retry-After` wait from an HTTP
   * 429/503 error. HTTP 400 is terminal (`invalid`) and HTTP 404 is terminal
   * (`unknown`, non-retryable) so malformed or unmounted requests never stall
   * the write queue. */
  private async write(intents: readonly ReadIntent[]) {
    this.writeSeq++;
    for (const intent of intents) this.inFlight.add(intent);
    const countUnknown = (intent: ReadIntent | undefined) => {
      if (!intent || this.countedUnknown.has(intent)) return;
      this.countedUnknown.add(intent);
      this.writeOutcomes.unknown++;
    };
    try {
      const parsed = parseIntentResponse(
        await this.request("/me/read-state", {
          intents: intents.map(intentWire),
        }),
        intents.length,
      );
      if (parsed.signal !== undefined)
        this.ownSignals = [...this.ownSignals, parsed.signal].slice(
          -OWN_SIGNALS_MAX,
        );
      parsed.outcomes.forEach((outcome, at) => {
        if (outcome === "unknown") countUnknown(intents[at]);
        else this.writeOutcomes[outcome]++;
      });
      return {
        ...parsed,
        retryAfterMs: 0,
        failed: false,
        terminal: false,
        transient: false,
        error: undefined as unknown,
      };
    } catch (error) {
      const status =
        error instanceof ActivityReadError ? error.status : undefined;
      const invalid = status === 400;
      if (invalid) this.writeOutcomes.invalid += intents.length;
      else intents.forEach(countUnknown);
      const terminal = invalid || status === 404;
      const transient =
        status === undefined ||
        status === 408 ||
        status === 429 ||
        status >= 500;
      const asked = error instanceof ActivityReadError ? error.retryAfterMs : 0;
      return {
        outcomes: intents.map(() =>
          invalid ? ("invalid" as const) : ("unknown" as const),
        ),
        rows: [],
        follows: [],
        retryAfterMs: terminal ? 0 : Math.min(RETRY_AFTER_MAX_MS, asked),
        failed: true,
        terminal,
        transient,
        error,
      };
    } finally {
      for (const intent of intents) this.inFlight.delete(intent);
      this.healthSeq++;
    }
  }

  /** Resolves once every dispatched write currently in flight has settled. */
  whenFlushed = async (): Promise<void> => {
    await Promise.all([this.writing, this.sendingFollows]);
  };

  /** Resolves once the running reads, if any, have settled. */
  whenRead = async (): Promise<void> => this.reading?.catch(() => {});

  /** Keeps a mark that just changed `previous` into `row` over the answer of a
   * read in flight, unless a live message arrived after what it covers. */
  private keepMark(
    previous: ActivityRow | undefined,
    row: ActivityRow | undefined,
  ) {
    const live = this.liveDuringRead;
    if (!live || !previous || !row) return;
    const target: ActivityTarget =
      row.kind === "thread"
        ? { channelId: row.channelId, rootId: row.rootId ?? row.id }
        : { channelId: row.channelId };
    const scope = scopeKeyOf(target);
    const update = live.get(scope) ?? { target, startUnread: previous.unread };
    const messageId = row.preview?.id;
    if (update.preview && update.preview.id !== messageId) return;
    update.definite = { state: "marked", row };
    live.set(scope, update);
  }

  private trimHeld() {
    if (this.held.length <= MAX_HELD_INTENTS) return;
    const drop = this.held.length - MAX_HELD_INTENTS;
    this.held.splice(0, drop);
    this.heldDropped += drop;
  }

  /** Applies echoed rows from a POST response unless a `since`/`fill` read
   * started after dispatch already updated that row. */
  private applyEchoedRows(
    rows: readonly ActivityRow[],
    readSeqAtDispatch: number,
  ): ActivityRow[] {
    const applied: ActivityRow[] = [];
    for (const row of rows) {
      const key = activityRowKey(row);
      const lastSeq = this.rowReadSeq.get(key) ?? 0;
      if (lastSeq > readSeqAtDispatch) continue;
      const previous = this.list.rows.get(key);
      this.list.put(row, true);
      this.keepMark(previous, row);
      // Writes can keep deferring the list read that clears these timestamps.
      this.echoedAt.delete(key);
      this.echoedAt.set(key, this.now());
      if (this.echoedAt.size > LIST_MAX_ROWS)
        this.echoedAt.delete(this.echoedAt.keys().next().value as string);
      applied.push(row);
    }
    return applied;
  }

  /** Sends held marks in order once both gates are open: one POST at a time,
   * with everything queued meanwhile batched into the next. */
  private flushHeld() {
    if (
      this.closed ||
      !this.writesOpen ||
      !this.held.length ||
      this.flushingHeld ||
      this.heldRetryTimer !== undefined
    )
      return;
    this.flushingHeld = true;
    this.writeSeq++;
    const epoch = this.epoch;
    const job = async () => {
      try {
        while (
          !this.closed &&
          epoch === this.epoch &&
          this.writesOpen &&
          this.held.length
        ) {
          const batch = this.held.splice(0, this.batchSize());
          this.heldInFlight = batch;
          const dispatchedAt = this.now();
          const readSeqAtDispatch = this.readSeq;
          const { outcomes, rows, failed, terminal, transient, error } =
            await this.write(batch.map((entry) => entry.intent));
          this.heldInFlight = [];
          if (this.closed || epoch !== this.epoch) return;
          const retry: HeldIntent[] = [];
          const applied: ReadIntent[] = [];
          // Keep send order intact, but do not re-light `this.list` (or totals)
          // when an applied `mark_unread` already has a later same-scope
          // `mark_through` queued whose preview may have moved.
          const laterThrough = new Set(
            this.held
              .filter((queued) => queued.intent.type === "mark_through")
              .map((queued) => scopeKeyOf(queued.intent.target)),
          );
          batch.forEach((entry, at) => {
            const outcome = outcomes[at];
            if (outcome === "unknown") {
              // Retry the same operands in order, as the relay contract asks:
              // network failures, 408, 429, 5xx, and marks held behind the
              // carryover gate never consume an attempt; per-intent unknown
              // responses and non-terminal 4xx drop after MAX_SEND_ATTEMPTS.
              // Another window's newer write in the backoff can still lose to a
              // retry (no cross-window ordering).
              if (!terminal && (transient || entry.duringHold)) {
                retry.push(entry);
              } else {
                const attempts = (entry.attempts ?? 0) + 1;
                if (!terminal && attempts < MAX_SEND_ATTEMPTS)
                  retry.push({ ...entry, attempts });
                else this.heldDropped++;
              }
              return;
            }
            if (outcome !== "applied") return;
            if (
              entry.intent.type === "mark_through" ||
              entry.intent.type === "mark_unread"
            )
              this.appliedMarks.set(entry.intent, this.readSeq);
            const row = this.list.rowFor(entry.intent);
            const newerRead =
              row !== undefined &&
              (this.rowReadSeq.get(activityRowKey(row)) ?? 0) >
                readSeqAtDispatch;
            if (newerRead || !this.list.matches(entry)) return;
            if (
              entry.intent.type === "mark_unread" &&
              laterThrough.has(scopeKeyOf(entry.intent.target))
            )
              return;
            this.keepMark(
              this.list.intend(entry.intent),
              this.list.rowFor(entry.intent),
            );
            applied.push(entry.intent);
          });
          if (retry.length) {
            this.held.unshift(...retry);
            this.trimHeld();
          }
          if (
            batch.some(
              ({ intent }, at) =>
                intent.type === "mark_through" && outcomes[at] === "applied",
            )
          ) {
            this.settleSamples.push(Math.max(0, this.now() - dispatchedAt));
            if (this.settleSamples.length > SETTLE_SAMPLES_MAX)
              this.settleSamples.shift();
          }
          const appliedRows = this.applyEchoedRows(rows, readSeqAtDispatch);
          this.list.trim();
          if (appliedRows.length || applied.length) this.persist();
          this.healthSeq++;
          this.emit();
          if (retry.length) {
            this.heldRetryClearable =
              failed && ActivityStore.isOutageError(error);
            const delay = retryDelay(error, ++this.heldFailures, this.random);
            this.heldRetryTimer = setTimeout(() => {
              this.heldRetryTimer = undefined;
              this.flushHeld();
            }, delay);
            return;
          }
          this.heldFailures = 0;
          this.heldRetryClearable = false;
        }
        if (!this.closed && epoch === this.epoch && !this.held.length)
          this.schedulePostWriteSync(epoch);
      } finally {
        if (epoch === this.epoch) {
          this.flushingHeld = false;
          if (!this.closed && this.checkDueOnWriteFailure) {
            this.checkDueOnWriteFailure = false;
            this.runCheck();
          }
        }
      }
    };
    const result = this.writing.then(job);
    this.writing = result.catch(() => {});
  }

  /** Up to `ACTIVITY_MAX_INTENTS` held marks, stopping before an opposite-
   * direction change on the same scope so read position settles before a
   * following unread flag (or vice versa): `mark_through` <-> `mark_unread`,
   * and `mark_read` <-> `mark_unread` from a message, which undoes it. */
  private batchSize() {
    const seen = new Map<string, Set<string>>();
    let take = 0;
    for (const { intent } of this.held) {
      if (take === ACTIVITY_MAX_INTENTS) break;
      const kind =
        intent.type === "mark_unread" && intent.messageId
          ? "mark_unread_from"
          : intent.type;
      const opposite = {
        mark_through: ["mark_unread", "mark_unread_from"],
        mark_read: ["mark_unread_from"],
        mark_unread: ["mark_through"],
        mark_unread_from: ["mark_through", "mark_read"],
      }[kind as string];
      if (opposite) {
        const key = scopeKeyOf(intent.target);
        const kinds = seen.get(key) ?? new Set();
        if (opposite.some((other) => kinds.has(other))) break;
        seen.set(key, kinds.add(kind));
      }
      take++;
    }
    return Math.max(1, take);
  }

  /** Queues every mark through the single ordered write queue (capped at
   * `MAX_HELD_INTENTS` while writes are held or retrying) and overlays it onto
   * `snapshot()` without mutating the confirmed list before relay confirmation.
   * Once open, a mark goes out at once, or with the next batch while a POST is
   * in flight. Transient failures (network errors, 408, 429, 5xx) and marks
   * held behind the move retry in order until they land; per-intent `unknown`
   * outcomes and other non-terminal 4xx drop after `MAX_SEND_ATTEMPTS`; HTTP
   * 400/404 are terminal. */
  send = async (
    intents: readonly ReadIntent[],
    captured?: ReadonlyMap<ReadIntent, CapturedRowPreview>,
  ) => {
    if (this.closed || !intents.length) return;
    const duringHold = this.writesOpen ? undefined : true;
    for (const intent of intents) {
      this.held.push({
        seq: ++this.heldSeq,
        intent,
        ...(captured?.get(intent) ?? capturePreview(this.list.rowFor(intent))),
        ...(duringHold ? { duringHold } : {}),
      });
    }
    if (!this.writesOpen || this.heldRetryTimer !== undefined) this.trimHeld();
    this.healthSeq++;
    this.emit();
    if (this.writesOpen) this.writeSeq++;
    // A running flush picks these up with its next batch.
    if (!this.writesOpen || this.flushingHeld || this.heldRetryTimer) return;
    this.flushHeld();
    await this.writing;
  };

  /** `carry_unread`, `carry_state`, `set_state`, and whole-thread
   * `mark_unread` (sent by carryover after `carry_unread` settles) only: never
   * held by the carryover gate, and returns each intent's outcome plus any
   * `Retry-After` wait so callers stop immediately on rate-limit/error
   * responses and back off cleanly. */
  carry = async (
    intents: readonly ReadIntent[],
    deferred?: { refresh?: () => void },
  ): Promise<CarryResult> => {
    if (this.closed || !intents.length)
      return {
        outcomes: [],
        retryAfterMs: 0,
        failed: false,
        sinceReadStarted: this.sinceStarted,
      };
    const early = (intent: ReadIntent) =>
      intent.type === "carry_unread" ||
      intent.type === "carry_state" ||
      intent.type === "set_state" ||
      (intent.type === "mark_unread" &&
        Boolean(intent.target.rootId) &&
        intent.messageId === undefined);
    if (!intents.every(early))
      throw new Error(
        "Only carryover, mute, and manual thread unread intents skip the hold",
      );
    const epoch = this.epoch;
    this.carrying++;
    this.writeSeq++;
    const job = async (): Promise<CarryResult> => {
      try {
        const outcomes: IntentOutcome[] = [];
        const gone = () => this.closed || epoch !== this.epoch;
        // Never treat an HTTP error (including request-level 400) as settled
        // carryover: the failed batch and the rest come back `unknown`, so
        // carryover retries instead of closing without carries.
        const stop = (retryAfterMs: number): CarryResult => {
          outcomes.push(
            ...intents.slice(outcomes.length).map(() => "unknown" as const),
          );
          return {
            outcomes,
            retryAfterMs,
            failed: true,
            sinceReadStarted: this.sinceStarted,
          };
        };
        for (let at = 0; at < intents.length; at += ACTIVITY_MAX_INTENTS) {
          if (gone()) return stop(0);
          const readSeqAtDispatch = this.readSeq;
          const markerAtDispatch = this.list.marker;
          const write = await this.write(
            intents.slice(at, at + ACTIVITY_MAX_INTENTS),
          );
          if (gone()) return stop(write.retryAfterMs);
          let stated = false;
          write.outcomes.forEach((outcome, index) => {
            const intent = intents[at + index];
            if (outcome !== "applied" || intent?.type !== "set_state") return;
            const applied: AppliedState = {
              intent,
              readSeq: this.readSeq,
              marker: markerAtDispatch,
            };
            this.appliedStates.set(intent.target.channelId, applied);
            stated = this.restate(applied) || stated;
          });
          this.holdMarker();
          const echoed = this.applyEchoedRows(write.rows, readSeqAtDispatch);
          this.list.trim();
          if (echoed.length || stated) this.persist();
          this.emit();
          if (write.failed || write.retryAfterMs > 0)
            return stop(write.retryAfterMs);
          outcomes.push(...write.outcomes);
        }
        return {
          outcomes,
          retryAfterMs: 0,
          failed: false,
          sinceReadStarted: this.sinceStarted,
        };
      } finally {
        this.carrying--;
      }
    };
    const result = this.writing.then(job);
    this.writing = result.catch(() => {});
    const settled = await result;
    if (!settled.failed) {
      const refresh = () => {
        if (!this.closed && epoch === this.epoch) this.refresh();
      };
      if (deferred) deferred.refresh = refresh;
      else refresh();
    } else if (
      !this.closed &&
      epoch === this.epoch &&
      this.checkDueOnWriteFailure
    ) {
      this.checkDueOnWriteFailure = false;
      this.runCheck();
    }
    return settled;
  };

  /** Shows an applied `set_state` on its listed row. A read that showed the
   * row otherwise may hold a newer change made elsewhere, so `holdMarker()`
   * keeps the list at the marker from when the write was sent. */
  private restate(applied: AppliedState) {
    const { intent } = applied;
    if (intent.type !== "set_state") return false;
    const previous = this.list.intend(intent);
    if (!previous) return false;
    // Whether an unmuted row is unread is for the relay to say.
    const row = this.list.rowFor(intent);
    if (row && !row.muted && (previous.muted || readHere.has(previous)))
      readHere.add(row);
    if (previous.muted !== (intent.state === "muted")) {
      applied.rewound = true;
      this.rewoundMarker ??= { marker: applied.marker };
    }
    return true;
  }

  /** Keeps the list at the rewound marker through every read that started
   * before a rewound state's answer, so the next one brings the newer
   * change again. */
  private holdMarker() {
    if (![...this.appliedStates.values()].some((applied) => applied.rewound))
      this.rewoundMarker = undefined;
    else if (this.rewoundMarker) this.list.marker = this.rewoundMarker.marker;
  }

  private hasPreview(ids: ReadonlySet<string>) {
    if (!ids.size) return false;
    for (const row of this.list.rows.values())
      if (row.preview && ids.has(row.preview.id)) return true;
    return false;
  }

  private hasUnreadMentions() {
    return (this.list.totals?.mention ?? 0) > 0;
  }

  /** Applies a live message to its rows (the contract's rule), until the
   * next `since` read corrects them. Ask when your own post could
   * clear unread state or list a row. A reply for people to your
   * message or in a thread you follow lists its thread, so if it is not
   * listed, ask. Ask too when someone mentions you. */
  observe(message: LiveActivityMessage) {
    if (this.closed) return;
    const at = Math.floor(this.now() / 1000);
    const elsewhere = message.own && !message.sentHere;
    const mentions =
      !message.own && !message.agents && !!message.mentionsViewer;
    // Your own message adds nothing to read, so a waiting mark still covers
    // its row.
    const covering = elsewhere
      ? [...this.heldInFlight, ...this.held].filter((entry) =>
          this.list.matches(entry),
        )
      : [];
    const live = this.liveDuringRead;
    if (live) {
      const preview = {
        id: message.id,
        pubkey: message.pubkey,
        createdAt: message.createdAt,
        at,
      };
      for (const target of messageTargets(message)) {
        const scope = scopeKeyOf(target);
        const key = this.list.keyFor(target);
        let update = live.get(scope);
        if (!update) {
          if (live.size >= LIST_MAX_ROWS) {
            this.recheckDuringRead = true;
            continue;
          }
          const previous = key ? this.list.rows.get(key) : undefined;
          update = {
            target,
            startUnread: previous?.unread ?? false,
            preview,
          };
          live.set(scope, update);
        } else {
          update.preview = preview;
        }
        if (!message.own) {
          update.definite = { state: "unread", messageId: message.id };
        } else if (message.sentHere) {
          update.definite = { state: "read" };
        }
      }
    }
    // Check before a local send reads the row. An outstanding read can
    // still install a mention count from before this post.
    const checkOwn =
      message.own &&
      !message.agents &&
      (this.reading !== undefined ||
        this.status !== "ready" ||
        this.list.needsOwnPostCheck(message));
    if (this.list.observe(message, at).length) {
      for (const entry of covering)
        Object.assign(entry, capturePreview(this.list.rowFor(entry.intent)));
      this.emit();
    }
    if (message.agents) return;
    const missingThread =
      message.listsThread && !this.list.rows.has(`thread:${message.rootId}`);
    if (checkOwn || missingThread || mentions) this.scheduleCheck();
  }

  /** An archive removes the channel for all live subscribers at once. */
  observeChannelRemoval() {
    if (!this.closed) this.scheduleCheck(DELETION_CHECK_JITTER_MS);
  }

  /** Reconciles listed rows and `totals.mention` when a live deletion removes
   * a row's preview or a message that could be an unread mention. Does not
   * guess the fallback preview or mention count locally: only the relay knows. */
  observeDeletions(ids: ReadonlySet<string>, possibleMention = false) {
    if (this.closed || !ids.size) return;
    // The recount's `limit=1` page has no mention ids to replace these with.
    this.list.mentions = this.list.mentions?.filter((id) => !ids.has(id));
    if (this.liveDuringRead) {
      for (const update of this.liveDuringRead.values()) {
        if (update.preview && ids.has(update.preview.id)) {
          delete update.preview;
          this.recheckDuringRead = true;
          if (update.definite && update.definite.state !== "marked")
            delete update.definite;
        } else if (
          update.definite?.state === "unread" &&
          ids.has(update.definite.messageId)
        ) {
          delete update.definite;
          this.recheckDuringRead = true;
        }
      }
    }
    if (this.deletedDuringRead) {
      if (possibleMention) this.pendingMentionTotalsCheck = true;
      for (const id of ids) {
        if (this.deletedDuringRead.size < LIST_MAX_ROWS)
          this.deletedDuringRead.add(id);
        else this.recheckDuringRead = true;
      }
      return;
    }
    const checksMention = possibleMention && this.hasUnreadMentions();
    if (this.hasPreview(ids) || checksMention) {
      if (checksMention) this.pendingMentionTotalsCheck = true;
      this.scheduleCheck(DELETION_CHECK_JITTER_MS);
    }
  }

  private stopTimers() {
    for (const timer of [
      this.retryTimer,
      this.heldRetryTimer,
      this.postWriteSyncTimer,
      this.staleSyncTimer,
    ])
      clearTimeout(timer);
    this.retryTimer = undefined;
    this.heldRetryTimer = undefined;
    this.clearPendingSyncTimer();
    this.pendingCheckRead = false;
    this.staleSyncTimer = undefined;
    this.staleSyncAt = 0;
  }

  /** Forgets the cached list and queued marks, so the next read starts from
   * page one. */
  clear() {
    this.epoch++;
    this.stopTimers();
    this.appliedStates.clear();
    this.rewoundMarker = undefined;
    this.liveDuringRead = undefined;
    this.deletedDuringRead = undefined;
    this.pendingMentionTotalsCheck = false;
    this.recheckDuringRead = false;
    this.refreshed = false;
    this.lastReadSuccessAt = 0;
    this.echoedAt.clear();
    if (this.held.length || this.heldInFlight.length) this.healthSeq++;
    this.held = [];
    this.heldInFlight = [];
    this.flushingHeld = false;
    this.heldFailures = 0;
    this.heldRetryClearable = false;
    this.rowReadSeq.clear();
    this.list = new ActivityList();
    this.status = "empty";
    void Promise.resolve(this.storage.clear()).catch(() => {});
    this.failures = 0;
    this.retryAt = 0;
    this.retryClearable = false;
    this.emit();
  }

  dispose() {
    if (this.closed) return;
    if (this.flagsQueued) this.persistFlags();
    this.closed = true;
    this.stopTimers();
    this.retryClearable = false;
    this.heldRetryClearable = false;
    this.liveDuringRead = undefined;
    this.deletedDuringRead = undefined;
    this.pendingMentionTotalsCheck = false;
    this.recheckDuringRead = false;
    this.held = [];
    this.heldInFlight = [];
    this.lifetime.abort();
    this.listeners.clear();
    this.storage.close?.();
  }
}

export const createActivityStore = (options: ActivityStoreOptions) =>
  new ActivityStore(options);
