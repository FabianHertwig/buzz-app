import { ReadError, readErrorKind, transientStatus } from "./errors";
import { isRetryableRead, retryRead } from "./read-retry";
import { readSubthread, subthreadMessages } from "./subthread";
import { threadBounds, type ThreadCursor, unserved } from "./thread-window";
import { isThreadContent, threadReference } from "./thread-reference";
export { threadReference } from "./thread-reference";
import type { ChannelMessage } from "./contracts";
import type { EventData, ReadFilter, RelayEvent } from "./events";
import { newer } from "./events";
import type { LocalEvents } from "./outbox";
import { readOverlays, readOwnPage } from "./own-messages";
import type { Priority, RelayReader } from "./reader";
import { isSignInRefusal, type RecoveryStatus } from "./recovery";
import { cachedByteSize } from "./budget";
import { compareMessages, MessageClock } from "./message-order";
import { applySortedRowDeltas, MessageProjection } from "./message-projection";
import { RESUME_READ_AGE } from "./live";
import { freezeArray } from "../../shared/freeze-array.ts";

const NOOP_PROFILER = {
  measure: <T>(_stage: string, _id: string, work: () => T) => work(),
};

const AUX = new Set([5, 7, 9005, 40003, 39005, 39006]);
const PAGE_SIZE = 50;
const INITIAL_WINDOW_SIZE = 10;
const MAX_PAGES = 50;
/** Bounds the lookup of the viewer's latest message past their nested replies. */
const MAX_OWN_PAGES = 4;
const MAX_EVENTS = 25_000;
const MAX_BYTES = 32 * 1024 * 1024;
/** The relay's `thread_window` row allowlist excludes legacy diffs (kind 40008). */
const THREAD_WINDOW_KINDS = [9, 40002];
const OVERLAY_KINDS = [5, 7, 9005, 40003, 39005];
/** How far before its early reads a hinted opening's catch-up read looks,
 * for clock skew between this client and the authors. */
const CATCH_UP_MARGIN_S = 60;
const inChannel = (event: EventData, channelId: string) =>
  event.tags.some(([name, value]) => name === "h" && value === channelId);

export type ThreadSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  root: ChannelMessage | undefined;
  /** Live root evidence, withdrawn when stream continuity is unknown. */
  rootVerified?: true | undefined;
  replies: readonly ChannelMessage[];
  error: string | undefined;
  /** Continuation is possible, not a claim about total thread size or exhaustion. */
  canLoadMore: boolean;
  limited: boolean;
  /** Set once a window is read or resumed; older pages are demand-loaded. */
  direction?: "older";
  /** The in-flight or failed read, distinct from the traversal direction. */
  readKind?: "older" | "refresh" | undefined;
  /** Exact navigation target, folded independently of bounded thread traversal. */
  target?: ChannelMessage | undefined;
  targetStatus?: "loading" | "ready" | "unavailable" | "error" | undefined;
  /** Rows include a closed view's resumed rows, until this view's first
   * refresh settles either way. */
  resumed?: true | undefined;
  /** History not read yet may hold the parent of a reply shown without it. */
  seeking?: true | undefined;
  /** A read failed and waits on session recovery, which retries it. */
  recovering?: true | undefined;
  /** The relay answered without this view's message or its thread root, as
   * after a deletion; a failed read never sets it. */
  missing?: true | undefined;
  /** The viewer's latest message directly in this thread (or branch), while
   * older replies are not loaded and no loaded reply settles it: `"pending"`
   * until the lookup ends, `"none"` when the relay holds no reply of theirs,
   * `"unknown"` when the lookup could not tell. Absent when the loaded rows
   * already answer. Never part of `replies`: the gap before it is not loaded. */
  earlierOwn?: ChannelMessage | "pending" | "none" | "unknown" | undefined;
}>;
/** What a closed ordinary thread last showed. A view opened from it shows
 * these rows at once, as display only: they are never evidence, and the
 * view's first refresh replaces them. */
export type ThreadResume = Readonly<{
  root: ChannelMessage;
  replies: readonly ChannelMessage[];
  canLoadMore: boolean;
  limited: boolean;
  /** The last answer about the viewer's latest message, until a new one. */
  earlierOwn?: ChannelMessage | "none" | undefined;
}>;
/** Every ID a deletion among these events names, valid or not. */
export function deletionTargets(events: Iterable<EventData>) {
  const ids = new Set<string>();
  for (const event of events)
    if (event.kind === 5 || event.kind === 9005)
      for (const [name, id] of event.tags) if (name === "e" && id) ids.add(id);
  return ids;
}
/** A resume without the rows any of these retained events deletes. A thread
 * view admits a deletion only beside its target, so a tombstone retained
 * alone would not hide a resumed row. */
export function resumeAfter(
  resume: ThreadResume,
  events: readonly EventData[],
): ThreadResume | undefined {
  const deleted = deletionTargets(events);
  if (deleted.has(resume.root.id)) return undefined;
  const replies = resume.replies.filter((row) => !deleted.has(row.id));
  const { earlierOwn } = resume;
  const gone = typeof earlierOwn === "object" && deleted.has(earlierOwn.id);
  return replies.length === resume.replies.length && !gone
    ? resume
    : Object.freeze({
        ...resume,
        replies,
        earlierOwn: gone ? undefined : earlierOwn,
      });
}
export type ThreadRetarget =
  | "selected"
  | "different"
  | "unavailable"
  | "transient"
  | "error"
  | "cancelled";
export type ThreadView = {
  snapshot(): ThreadSnapshot;
  subscribe(listener: () => void): () => void;
  /** Start an opted-in branch with an exact selection and its source root. */
  refresh(selection?: {
    messageId: string;
    sourceThreadId?: string | undefined;
  }): Promise<void>;
  /** Reads older replies; with `through`, keeps paging in this one read until
   * a reply at or before the time it returns is loaded. */
  loadMore(through?: () => number): Promise<void>;
  /** Change exact selection only when verified ancestry belongs to this thread. */
  retarget(messageId: string, signal: AbortSignal): Promise<ThreadRetarget>;
  dispose(): void;
};
/** Why an exact read can't show its target: this channel holds no such message
 * (`not-found`), or the read failed (`unavailable`). A failed thread read also
 * fails a target that is its `root`. Undefined while the read may still show it. */
export function threadFailure(
  snapshot: ThreadSnapshot,
  root: boolean,
): "not-found" | "unavailable" | undefined {
  if (root && snapshot.status === "error") return "unavailable";
  if (snapshot.targetStatus === "unavailable") return "not-found";
  if (snapshot.targetStatus === "error") return "unavailable";
  return undefined;
}

/** Transient failures a quiet reconnect/recovery retry can fix: external
 * cancellation (such as a stream drop invalidating an in-flight read),
 * timeouts, disconnects, 408/429/5xx, admission pauses, and edge/proxy 401/403
 * (which `relayReadError` classifies as `unavailable`, not `denied`).
 * Denials, invalid/malformed responses, 4xx rejections, and missing events are
 * terminal. */
function isTransientThreadError(error: unknown): boolean {
  if (readErrorKind(error) === "cancelled") return true;
  if (error instanceof ReadError) {
    if (error.kind === "denied" || error.kind === "invalid-response")
      return false;
    return (
      error.status === undefined ||
      transientStatus(error.status) ||
      error.status === 401 ||
      error.status === 403
    );
  }
  return isRetryableRead(error);
}

/** Session-owned evidence. Finite page cursors NEVER come from the live/local display union. */
export function createThreadView({
  channelId,
  messageId,
  relayAuthor,
  signingAuthority,
  viewer,
  latestOwn = () => false,
  agentOwner,
  reader: sourceReader,
  targetReader: sourceTargetReader = sourceReader,
  admitTarget,
  admitDiscovery = (events) => events,
  discoveryResolved,
  seed,
  resume,
  localHistory,
  local,
  canAccess,
  canRefresh = canAccess,
  visible,
  notify,
  exact = false,
  openedRoot,
  subthread = false,
  priority = "foreground",
  admit = (events) => events,
  clock = new MessageClock(),
  dropped: openedDropped = false,
  now = Date.now,
  recover,
  maxEvents = MAX_EVENTS,
}: {
  channelId: string;
  messageId: string;
  relayAuthor: string;
  /** Explicit NIP-11 self; only it may attribute messages to others. */
  signingAuthority?: string | undefined;
  viewer?: string | undefined;
  /** Whether to look up the viewer's latest message when it is not loaded. */
  latestOwn?: (() => boolean) | undefined;
  agentOwner?: ((pubkey: string) => string | undefined) | undefined;
  reader: RelayReader;
  targetReader?: RelayReader;
  admitDiscovery?: (events: readonly RelayEvent[]) => readonly RelayEvent[];
  discoveryResolved?: (id: string) => void;
  admitTarget?: (events: readonly RelayEvent[]) => readonly RelayEvent[];
  seed: RelayEvent | undefined;
  /** Ignored by exact views and by a view of a reply. */
  resume?: ThreadResume | undefined;
  /** When present, the view displays only already admitted local history. */
  localHistory?: readonly RelayEvent[] | undefined;
  local: LocalEvents | undefined;
  canAccess(): boolean;
  /** Cached membership can display saved rows but cannot authorize a network retry. */
  canRefresh?(): boolean;
  visible(events: readonly RelayEvent[]): readonly RelayEvent[];
  notify(listener: () => void): void;
  exact?: boolean;
  /** The root the opening named for this thread, a hint only. When it names
   * the opened message itself, an exact read answered without that message
   * confirms the root missing. It never shows two messages share a thread. */
  openedRoot?: string | undefined;
  /** Project the branch anchored by the opening message. */
  subthread?: boolean;
  /** Admission for every read this view makes. A passive reader, one that
   * only decorates a link, takes `background` so an opened or previewed
   * conversation's reads start ahead of it. */
  priority?: Priority | undefined;
  /** The session's send clock; rendered replies raise its channel watermark. */
  clock?: MessageClock;
  /** Exact finite reads enter session reconciliation only after a complete fold. */
  admit?:
    | ((events: readonly RelayEvent[]) => readonly RelayEvent[])
    | undefined;
  /** Opened while the stream was down, or before it was up: the first read
   * is the snapshot its establishment refresh must reach. */
  dropped?: boolean;
  /** The store's clock: a thread resumes with no read on the same age rule. */
  now?: (() => number) | undefined;
  /** Set for a view a person reads, not one that decorates a link. A transient
   * read failure keeps the state its read began in, for session recovery to
   * retry, and older pages are read for a loaded reply's missing parent.
   * Called when `recovery()` may have changed. */
  recover?: (() => void) | undefined;
  maxEvents?: number | undefined;
}) {
  // Only a view with `recover` is a session recovery source. The existing
  // selection/page controllers still own cancellation and stale-result fencing.
  const retrying = (source: RelayReader): RelayReader => ({
    read: (filters, settings) =>
      retryRead(
        (signal) => source.read(filters, { priority, ...settings, signal }),
        settings?.signal ?? new AbortController().signal,
        (error) => canRefresh() && isRetryableRead(error),
      ),
  });
  const reader = retrying(sourceReader);
  const targetReader = retrying(sourceTargetReader);
  const acceptTarget = admitTarget ?? admit;
  // Only a view created exact reads through a reader that returns rows
  // unadmitted; a retarget makes a view exact but keeps its reader.
  const unadmitted = exact;
  const subthreadId = subthread ? messageId : undefined;
  let branchOpening: Parameters<ThreadView["refresh"]>[0];
  let disposed = false;
  let rootId: string | undefined;
  let discoveryRevision = 0;
  let verifiedRootId: string | undefined;
  let rootProofAtDrop: string | undefined;
  let rootProofEpoch = 0;
  let rootUnavailable = false;
  // The relay's answer lacked the opened message or its root.
  let missing = false;
  let targetStatus: ThreadSnapshot["targetStatus"] = exact
    ? "loading"
    : undefined;
  const remoteById = new Map<string, RelayEvent>();
  const remoteSummaries = new Map<string, RelayEvent>();
  let remotePayloadBytes = 0;
  let remoteVersion = 0;
  const pendingAdded = new Map<string, RelayEvent>();
  const pendingRemoved = new Set<string>();
  let projectedOwn = new Map<string, RelayEvent>();
  const projection = new MessageProjection(
    channelId,
    relayAuthor,
    NOOP_PROFILER,
    clock,
    signingAuthority,
    agentOwner,
    true,
  );
  let lastDisplayedRoot: string | undefined;
  let lastApart: string | undefined;
  let lastIncrementalReplies = false;
  let staged: readonly RelayEvent[] = [];
  let selectionStaged: readonly RelayEvent[] = [];
  let selectionController: AbortController | undefined;
  let selectionRevision = 0;
  // A selected reply stays in the rows after a retarget back to the root.
  let selectedReply = false;
  let cursor: ThreadCursor | undefined;
  let pages = 0;
  const isReply = (event: RelayEvent) =>
    !AUX.has(event.kind) &&
    event.id !== rootId &&
    inChannel(event, channelId) &&
    threadReference(event)?.rootId === rootId;
  /** Replies a strict refresh must reach from its newest page. The selected
   * target is retained beyond traversal by design. */
  const unverified = () => {
    const ids = new Set<string>();
    for (const event of remoteById.values()) {
      if (
        isReply(event) &&
        event.id !== subthreadId &&
        !(exact && event.id === messageId)
      )
        ids.add(event.id);
    }
    return ids;
  };
  /** The replies held when the stream dropped, or read while it was down,
   * until the refresh after it is back completes. The re-established stream
   * replays its last minutes before that refresh; those replies are newer
   * than any gap, not overlap with it. */
  let held: Set<string> | undefined;
  /** The stream is down: a completed refresh keeps `held`, taking one from
   * its replies if the view has none. Only its establishment refresh clears it. */
  let dropped = openedDropped;
  /** The view was ready, with no read running, when the stream dropped, and
   * its replies came from a refresh started at most `RESUME_READ_AGE` before:
   * they reached the live stream then. Cleared by any establishment. */
  let liveAtDrop = false;
  /** When the refresh whose replies the view holds started. */
  let readAt = -Infinity;
  let catchingUp: AbortController | undefined;
  let controller: AbortController | undefined;
  /** A refresh requested while a read runs; the stream's return carries over. */
  let again: false | "refresh" | "established" = false;
  /** An older page asked for while a read runs or a quiet failure waits, read
   * after it: `true`, or the frontier to read to. */
  let older: (() => number) | boolean = false;
  /** The read that failed transiently, which session recovery retries. */
  let failed: "refresh" | "older" | undefined;
  /** True when the last transient failure was an external cancellation from a
   * stream drop: wait for the live stream to reconnect instead of sending
   * timed reads while disconnected. */
  let cancelledByDrop = false;
  /** True while a recovery retry is in flight, so `recovering` stays steady
   * instead of flickering off and back on between attempts. */
  let retryingRecovery = false;
  /** Earliest timestamp for a timed retry after a server-requested pause. */
  let retryAt = 0;
  /** Last terminal failure was an auth/access refusal that reauthorization
   * (`retryAll`) may clear. */
  let denied = false;
  /** The read running is one for a missing parent, or `null` once the relay
   * rejected one: no other follows. See `advance`. */
  let seek: AbortController | null | undefined;
  /** Resumed rows shown beside the evidence until the first refresh settles.
   * That refresh reads as a fresh view would, in the background. */
  let shown: ThreadResume | undefined;
  /** The viewer's latest message and its edits, when found beyond the loaded
   * rows; `"none"` when the relay has none. Kept apart from `remote`, which
   * must not show a reply across a gap. */
  let own: readonly RelayEvent[] | "none" | undefined;
  /** Set once the lookup starts: one per opened thread. */
  let ownLookup: AbortController | undefined;
  /** The lookup ended, with or without an answer. */
  let ownSettled = false;
  /** What a closed view of this thread last answered, until this one does. */
  let ownResumed: ThreadResume["earlierOwn"];
  /** At the last publish: whether the loaded rows leave the question open, and
   * the found message as folded, unless deleted. */
  let ownWanted = false;
  let ownRow: ChannelMessage | undefined;
  function resetOwn() {
    ownLookup?.abort();
    ownLookup = undefined;
    ownStaged = [];
    ownSettled = false;
    own = undefined;
  }
  /** Replies whose edits and deletions are being read. Held so live ones find
   * their target meanwhile; never shown or answered with. */
  let ownStaged: readonly RelayEvent[] = [];
  const ownEvents = () => (own === "none" ? [] : (own ?? []));
  let snapshot: ThreadSnapshot = Object.freeze({
    status: "idle",
    root: undefined,
    replies: freezeArray([]),
    error: undefined,
    canLoadMore: false,
    limited: false,
  });
  const listeners = new Set<() => void>();
  // The last fold's local and profile inputs: its operations and the agent
  // owners it looked up.
  let localInputs: ReturnType<LocalEvents["snapshot"]> = [];
  let resumedOwners = new Map<string, string | undefined>();
  // Resumed rows re-verified against a changed owner, kept stable per verdict.
  const reattributed = new WeakMap<ChannelMessage, ChannelMessage>();
  function related<T extends EventData>(
    events: readonly T[],
    selectedId = exact ? messageId : undefined,
  ): T[] {
    if (!rootId && !selectedId) return [];
    const rows = events.filter(
      (event) =>
        !AUX.has(event.kind) &&
        event.kind !== 39007 &&
        inChannel(event, channelId) &&
        (event.id === rootId ||
          (!!selectedId && event.id === selectedId) ||
          (!!rootId && threadReference(event)?.rootId === rootId)),
    );
    const extraIds = new Set<string>();
    if (selectedId) extraIds.add(selectedId);
    for (const event of staged) extraIds.add(event.id);
    for (const event of selectionStaged) extraIds.add(event.id);
    for (const event of ownEvents()) extraIds.add(event.id);
    for (const event of ownStaged) extraIds.add(event.id);
    for (const event of rows) extraIds.add(event.id);
    const hasId = (id: string) => remoteById.has(id) || extraIds.has(id);
    const result = new Map(rows.map((event) => [event.id, event]));
    // Aux closure includes deletion of an auxiliary, not just direct row overlays.
    for (let hop = 0; hop < 2; hop++) {
      for (const event of events) {
        if (!AUX.has(event.kind) || result.has(event.id)) continue;
        if (
          event.tags.some(
            ([name, value]) => name === "e" && !!value && hasId(value),
          )
        ) {
          result.set(event.id, event);
          extraIds.add(event.id);
        }
      }
    }
    return [...result.values()];
  }
  function union(...batches: readonly (readonly RelayEvent[])[]) {
    const events = new Map<string, RelayEvent>();
    const summaries = new Map<string, RelayEvent>();
    for (const event of batches.flat()) {
      if (event.kind === 39005) {
        const target = event.tags.find(([name]) => name === "e")?.[1];
        if (!target || event.pubkey !== relayAuthor) continue;
        const previous = summaries.get(target);
        const latest = newer(previous, event);
        if (latest !== event) continue;
        if (previous) events.delete(previous.id);
        summaries.set(target, event);
      }
      events.set(event.id, event);
    }
    // Match the fold before budgeting; messages and tombstones remain evidence.
    return [...events.values()];
  }
  /** A fold that changed nothing keeps the snapshot and notifies no one. */
  function emit(next: ThreadSnapshot) {
    // A parent retained but not shown, as a deleted one is, is not coming.
    const canSeek =
      seek !== null &&
      (next.direction
        ? next.canLoadMore
        : next.status === "idle" || next.status === "loading");
    let seeking = false;
    if (canSeek) {
      let known: Set<string> | undefined;
      for (const row of next.replies) {
        const parentId = row.replyParentId;
        if (!parentId || parentId === rootId || remoteById.has(parentId))
          continue;
        known ??= new Set(next.replies.map((entry) => entry.id));
        if (!known.has(parentId)) {
          seeking = true;
          break;
        }
      }
    }
    next = {
      ...next,
      seeking: seeking || undefined,
      recovering: failed || retryingRecovery ? true : undefined,
      missing: missing || undefined,
    };
    const keys = Object.keys(next) as (keyof ThreadSnapshot)[];
    if (keys.every((key) => next[key] === snapshot[key])) return;
    snapshot = Object.freeze(next);
    for (const listener of listeners) notify(listener);
  }
  function publishStatus(patch: Partial<ThreadSnapshot>) {
    if (disposed) return;
    emit({
      ...snapshot,
      ...patch,
      ...(exact
        ? {
            target: targetStatus === "ready" ? snapshot.target : undefined,
            targetStatus,
          }
        : {}),
    });
  }
  /** This thread's local operations; others never reach its fold. */
  function localOperations() {
    const operations = (canAccess() ? (local?.snapshot() ?? []) : []).filter(
      // Failed reply intent stays visible for same-event retry, just like channel
      // messages; failed edits/reactions must not change the rendered content.
      (item) => item.delivery !== "failed" || isThreadContent(item.event),
    );
    const events = new Set(related(operations.map((item) => item.event)));
    return operations.filter((item) => events.has(item.event));
  }
  function flushProjection(
    operations: ReturnType<LocalEvents["snapshot"]>,
    recheckOwners = false,
    fromPublish = false,
  ) {
    const addedMap = new Map(pendingAdded);
    const removedSet = new Set(pendingRemoved);
    pendingAdded.clear();
    pendingRemoved.clear();
    const nextOwn = new Map<string, RelayEvent>();
    for (const event of ownEvents())
      if (!remoteById.has(event.id)) nextOwn.set(event.id, event);
    for (const id of projectedOwn.keys()) {
      if (!nextOwn.has(id) && !remoteById.has(id)) removedSet.add(id);
    }
    for (const [id, event] of nextOwn) {
      const wasRemoved = removedSet.delete(id);
      if (wasRemoved || projectedOwn.get(id) !== event) addedMap.set(id, event);
    }
    projectedOwn = nextOwn;
    const added = addedMap.size ? [...addedMap.values()] : [];
    const removed = removedSet.size ? [...removedSet] : [];
    const result = projection.applyDelta({
      added,
      removed,
      operations,
      recheckOwners,
    });
    if (!fromPublish) lastIncrementalReplies = false;
    return result;
  }
  function publish(patch: Partial<ThreadSnapshot> = {}, recheckOwners = false) {
    if (disposed) return;
    const operations = localOperations();
    localInputs = operations;
    const lookedResumed = new Map<string, string | undefined>();
    resumedOwners = lookedResumed;
    // Folded with the thread, so later edits and deletions reach it too.
    const earlier = ownEvents().find(isThreadContent);
    const apart =
      earlier &&
      !remoteById.has(earlier.id) &&
      !operations.some((item) => item.event.id === earlier.id)
        ? earlier.id
        : undefined;
    // A resumed row was attributed by the owner its agent had when the thread
    // closed. Verify it again as the fold would, against the owner now.
    const attributed = (row: ChannelMessage) => {
      const relayed = row.relayedFrom;
      if (!relayed) return row;
      const owner = agentOwner?.(relayed.agent);
      lookedResumed.set(relayed.agent, owner);
      const verified = !row.signerId && owner === row.authorId;
      if (verified === relayed.verified) return row;
      const cached = reattributed.get(row);
      if (cached?.relayedFrom?.verified === verified) return cached;
      const next = Object.freeze({
        ...row,
        relayedFrom: Object.freeze({ ...relayed, verified }),
      });
      reattributed.set(row, next);
      return next;
    };
    const { rows: projectedRows, changed } = flushProjection(
      operations,
      recheckOwners,
      true,
    );
    // A verified deletion folded away the root this thread was opened at, so
    // that root is missing. The fold drops a root only for a deletion it
    // applies (see `deletionApplies`); a reply's deletion, a deletion the fold
    // ignores, or an unread root never marks it.
    if (
      !subthreadId &&
      rootId &&
      rootId === messageId &&
      projection.hasInput(rootId) &&
      projection.hasDeletionTargeting(rootId) &&
      !(rootUnavailable && !exact ? false : projection.hasRow(rootId))
    )
      missing = true;
    const displayedRoot = subthreadId ?? rootId;
    const canIncrementallyUpdate =
      !subthreadId &&
      !rootUnavailable &&
      !shown &&
      !projection.hasHuddles() &&
      (!exact || targetStatus === "ready");
    let nextRoot: ChannelMessage | undefined;
    let replies: readonly ChannelMessage[] = snapshot.replies;
    let target: ChannelMessage | undefined;
    let handledIncrementally = false;
    if (canIncrementallyUpdate) {
      target =
        targetStatus === "ready" && messageId !== apart
          ? projection.row(messageId)
          : undefined;
      if (targetStatus === "ready" && !target) targetStatus = "unavailable";
      if (!exact || targetStatus === "ready") {
        nextRoot =
          displayedRoot && displayedRoot !== apart
            ? projection.row(displayedRoot)
            : undefined;
        if (
          lastIncrementalReplies &&
          lastDisplayedRoot === displayedRoot &&
          lastApart === apart
        ) {
          const updated = applySortedRowDeltas(
            snapshot.replies,
            changed,
            displayedRoot,
            apart,
          );
          if (updated !== undefined) {
            for (const [id, { after }] of changed) {
              if (after && id !== displayedRoot && id !== apart)
                clock.observe(
                  channelId,
                  after.createdAtMs ?? after.createdAt * 1000,
                );
            }
            replies = updated;
          } else {
            const nextReplies = projectedRows.filter(
              (row) => row.id !== displayedRoot && row.id !== apart,
            );
            for (const row of nextReplies)
              clock.observe(channelId, row.createdAtMs ?? row.createdAt * 1000);
            replies = freezeArray(nextReplies);
          }
        } else {
          const nextReplies = projectedRows.filter(
            (row) => row.id !== displayedRoot && row.id !== apart,
          );
          for (const row of nextReplies)
            clock.observe(channelId, row.createdAtMs ?? row.createdAt * 1000);
          replies =
            snapshot.replies.length === nextReplies.length &&
            snapshot.replies.every((row, index) => row === nextReplies[index])
              ? snapshot.replies
              : freezeArray(nextReplies);
          lastIncrementalReplies = true;
          lastDisplayedRoot = displayedRoot;
          lastApart = apart;
        }
        handledIncrementally = true;
      }
    }
    if (!handledIncrementally) {
      lastIncrementalReplies = false;
      const sourceRows =
        rootUnavailable && !exact
          ? []
          : apart
            ? projectedRows.filter((row) => row.id !== apart)
            : projectedRows;
      let rows = sourceRows;
      if (subthreadId) {
        if (
          rootUnavailable ||
          !sourceRows.some((row) => row.id === rootId) ||
          !sourceRows.some((row) => row.id === subthreadId)
        )
          rows = [];
        else if (subthreadId !== rootId)
          rows = subthreadMessages(
            sourceRows,
            subthreadId,
            targetStatus === "ready" ? messageId : undefined,
          );
      }
      target =
        targetStatus === "ready"
          ? rows.find((row) => row.id === messageId)
          : undefined;
      if (targetStatus === "ready" && !target) targetStatus = "unavailable";
      const readable = rows.filter(
        (row) => !exact || row.id !== messageId || targetStatus === "ready",
      );
      const nextReplies = readable.filter(
        (row) =>
          row.id !== displayedRoot &&
          (!rootUnavailable || row.id === messageId),
      );
      for (const row of nextReplies)
        clock.observe(channelId, row.createdAtMs ?? row.createdAt * 1000);
      nextRoot = !rootUnavailable
        ? readable.find((row) => row.id === displayedRoot)
        : undefined;
      if (shown && !rootUnavailable) {
        // Evidence wins. A resumed row fills in only an event not read yet, and
        // never one a retained deletion names, valid or not: the refresh decides.
        const isRead = (id: string) =>
          projection.hasInput(id) || projection.hasDeletionTargeting(id);
        const resumed = shown.replies
          .filter((row) => !isRead(row.id))
          .map(attributed);
        if (resumed.length) {
          nextReplies.push(...resumed);
          nextReplies.sort(compareMessages);
        }
        if (!isRead(shown.root.id)) nextRoot ??= attributed(shown.root);
      }
      replies =
        snapshot.replies.length === nextReplies.length &&
        snapshot.replies.every((row, index) => row === nextReplies[index])
          ? snapshot.replies
          : freezeArray(nextReplies);
    }
    const { canLoadMore, limited } = { ...snapshot, ...patch };
    ownWanted =
      !!viewer &&
      (canLoadMore || limited) &&
      latestOwn() &&
      !hasSettlingOwn(replies);
    ownRow =
      rootUnavailable && !exact
        ? undefined
        : earlier
          ? projection.row(earlier.id)
          : undefined;
    if (
      own === "none" ||
      ownRow ||
      (typeof ownResumed === "object" &&
        projection.hasDeletionTargeting(ownResumed.id))
    )
      ownResumed = undefined;
    emit({
      ...snapshot,
      ...patch,
      earlierOwn: ownWanted
        ? own === "none"
          ? "none"
          : (ownRow ?? ownResumed ?? (ownSettled ? "unknown" : "pending"))
        : undefined,
      root: nextRoot,
      rootVerified:
        nextRoot && nextRoot.id === verifiedRootId ? true : undefined,
      replies,
      resumed: shown ? true : undefined,
      ...(exact ? { target, targetStatus } : {}),
    });
    // Whatever left it open, such as a deletion of the loaded reply that
    // settled it, starts the lookup.
    if (ownWanted && !ownLookup && !ownSettled) queueMicrotask(lookUpOwn);
  }
  function hasSettlingOwn(replies: readonly ChannelMessage[]) {
    for (let index = replies.length - 1; index >= 0; index--) {
      if (settlesOwn(replies[index] as ChannelMessage)) return true;
    }
    return false;
  }
  /** A loaded reply of the viewer's, directly in this thread, that no unloaded
   * one can follow. A selected target older than the loaded range is not. */
  function settlesOwn(row: ChannelMessage) {
    const level = subthreadId ?? rootId;
    return (
      row.authorId === viewer &&
      (!row.replyParentId || row.replyParentId === level) &&
      (!cursor ||
        row.createdAt > cursor.created_at ||
        (row.createdAt === cursor.created_at && row.id <= cursor.id))
    );
  }
  /** Reads only the viewer's latest message directly in this thread, once,
   * when the loaded rows can't tell whether they have posted here. */
  async function lookUpOwn() {
    const root = rootId;
    const level = subthreadId ?? root;
    if (
      disposed ||
      !viewer ||
      !root ||
      !level ||
      ownLookup ||
      snapshot.status !== "ready" ||
      !ownWanted ||
      !latestOwn() ||
      !canRefresh()
    )
      return;
    const owned = new AbortController();
    ownLookup = owned;
    const { signal } = owned;
    try {
      const read = (filters: readonly ReadFilter[]) =>
        targetReader.read(filters, { signal });
      let next: { until: number; before_id: string } | undefined;
      for (let page = 0; page < MAX_OWN_PAGES; page++) {
        // A tag for the root also matches the viewer's nested replies.
        const found = await readOwnPage(
          read,
          {
            kinds: [9, 40002, 40008],
            authors: [viewer],
            "#h": [channelId],
            "#e": [level],
            ...next,
          },
          (events) =>
            visible(events).filter((event) => {
              const reference = threadReference(event);
              return (
                isThreadContent(event) &&
                inChannel(event, channelId) &&
                reference?.rootId === root &&
                reference.parentId === level
              );
            }),
        );
        if (signal.aborted) return;
        // Answered another way meanwhile, or no reply box is left to ask.
        if (!ownWanted || !latestOwn()) {
          resetOwn();
          return publish();
        }
        // The newest is nearly always the answer, and its edits must not share
        // a read's limit with other messages'. The rest only matter if it was
        // deleted since the relay answered.
        for (const newest of [true, false]) {
          if (!found.latest) break;
          const events = newest ? [found.latest] : await found.others();
          if (signal.aborted) return;
          if (!events.length) break;
          ownStaged = found.candidates();
          const overlays = await readOverlays(read, events);
          if (signal.aborted) return;
          for (const event of events) {
            own = visible([
              event,
              ...overlays.filter((overlay) =>
                overlay.tags.some(
                  ([name, value]) => name === "e" && value === event.id,
                ),
              ),
            ]);
            publish();
            if (!ownWanted) return resetOwn();
            if (ownRow) {
              ownSettled = true;
              return;
            }
            own = undefined;
          }
        }
        next = found.next;
        if (!next) {
          own = "none";
          break;
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      // The loaded messages stand in after a failure. One that may pass is
      // asked again by the next refresh or reconnect.
      if (isTransientThreadError(error)) ownLookup = undefined;
    } finally {
      if (!signal.aborted) ownStaged = [];
    }
    ownSettled = true;
    publish();
  }
  const totalListBytes = (count: number, payloadBytes: number) =>
    2 + Math.max(0, count - 1) + payloadBytes;
  function exceedMemoryLimit() {
    controller?.abort();
    selectionController?.abort();
    selectionStaged = [];
    remoteById.clear();
    remoteSummaries.clear();
    remotePayloadBytes = 0;
    remoteVersion++;
    pendingAdded.clear();
    pendingRemoved.clear();
    projectedOwn.clear();
    projection.clear();
    lastIncrementalReplies = false;
    lastApart = undefined;
    staged = [];
    rootId = undefined;
    cursor = undefined;
    pages = 0;
    again = false;
    older = false;
    failed = undefined;
    cancelledByDrop = false;
    retryingRecovery = false;
    retryAt = 0;
    denied = false;
    shown = undefined;
    resetOwn();
    ownResumed = undefined;
    if (exact) targetStatus = "error";
    publish({
      status: "error",
      limited: true,
      canLoadMore: false,
      error:
        "Thread view exceeded its memory limit. Refresh to read from the beginning.",
    });
    recover?.();
    return false;
  }
  function queueRemoteAdd(event: RelayEvent) {
    pendingRemoved.delete(event.id);
    pendingAdded.set(event.id, event);
  }
  function queueRemoteRemove(id: string) {
    pendingAdded.delete(id);
    pendingRemoved.add(id);
  }
  function retainDelta(incoming: readonly RelayEvent[], commit = true) {
    if (!incoming.length) return true;
    const toAdd = new Map<string, RelayEvent>();
    const toRemove = new Set<string>();
    const nextSummaries = new Map<string, RelayEvent>();
    let addedBytes = 0;
    let removedBytes = 0;
    let addedCount = 0;
    let removedCount = 0;
    for (const event of incoming) {
      if (event.kind === 39005) {
        const target = event.tags.find(([name]) => name === "e")?.[1];
        if (!target || event.pubkey !== relayAuthor) continue;
        const previous =
          nextSummaries.get(target) ?? remoteSummaries.get(target);
        const latest = newer(previous, event);
        if (latest !== event) continue;
        if (previous) {
          if (toAdd.has(previous.id)) {
            addedBytes -= cachedByteSize(previous);
            addedCount--;
            toAdd.delete(previous.id);
          } else if (
            remoteById.has(previous.id) &&
            !toRemove.has(previous.id)
          ) {
            toRemove.add(previous.id);
            removedBytes += cachedByteSize(previous);
            removedCount++;
          }
        }
        nextSummaries.set(target, event);
      }
      const existing = toAdd.get(event.id) ?? remoteById.get(event.id);
      if (existing) {
        if (existing === event && !toRemove.has(event.id)) continue;
        if (toAdd.has(event.id)) {
          addedBytes += cachedByteSize(event) - cachedByteSize(existing);
          toAdd.set(event.id, event);
        } else if (toRemove.has(event.id)) {
          toRemove.delete(event.id);
          removedBytes -= cachedByteSize(existing);
          removedCount--;
          if (existing !== event) {
            addedBytes += cachedByteSize(event) - cachedByteSize(existing);
            toAdd.set(event.id, event);
          }
        } else {
          addedBytes += cachedByteSize(event) - cachedByteSize(existing);
          toAdd.set(event.id, event);
        }
      } else {
        toAdd.set(event.id, event);
        addedBytes += cachedByteSize(event);
        addedCount++;
      }
    }
    const nextCount = remoteById.size + addedCount - removedCount;
    const nextPayloadBytes = remotePayloadBytes + addedBytes - removedBytes;
    if (
      nextCount > maxEvents ||
      totalListBytes(nextCount, nextPayloadBytes) > MAX_BYTES
    )
      return exceedMemoryLimit();
    if (commit && (toAdd.size || toRemove.size)) {
      for (const id of toRemove) {
        remoteById.delete(id);
        queueRemoteRemove(id);
      }
      for (const [id, event] of toAdd) {
        remoteById.set(id, event);
        queueRemoteAdd(event);
      }
      for (const [target, event] of nextSummaries)
        remoteSummaries.set(target, event);
      remotePayloadBytes = nextPayloadBytes;
      remoteVersion++;
    }
    return true;
  }
  function retainAll(events: readonly RelayEvent[], commit = true) {
    const nextMap = new Map<string, RelayEvent>();
    const nextSummaries = new Map<string, RelayEvent>();
    let nextPayloadBytes = 0;
    for (const event of events) {
      if (event.kind === 39005) {
        const target = event.tags.find(([name]) => name === "e")?.[1];
        if (!target || event.pubkey !== relayAuthor) continue;
        const previous = nextSummaries.get(target);
        const latest = newer(previous, event);
        if (latest !== event) continue;
        if (previous) {
          nextMap.delete(previous.id);
          nextPayloadBytes -= cachedByteSize(previous);
        }
        nextSummaries.set(target, event);
      }
      const existing = nextMap.get(event.id);
      if (existing) nextPayloadBytes -= cachedByteSize(existing);
      nextMap.set(event.id, event);
      nextPayloadBytes += cachedByteSize(event);
    }
    if (
      nextMap.size > maxEvents ||
      totalListBytes(nextMap.size, nextPayloadBytes) > MAX_BYTES
    )
      return exceedMemoryLimit();
    if (commit) {
      let mutated = false;
      for (const id of remoteById.keys()) {
        if (!nextMap.has(id)) {
          remoteById.delete(id);
          queueRemoteRemove(id);
          mutated = true;
        }
      }
      for (const [id, event] of nextMap) {
        if (remoteById.get(id) !== event) {
          remoteById.set(id, event);
          queueRemoteAdd(event);
          mutated = true;
        }
      }
      remoteSummaries.clear();
      for (const [target, event] of nextSummaries)
        remoteSummaries.set(target, event);
      remotePayloadBytes = nextPayloadBytes;
      if (mutated) remoteVersion++;
    }
    return true;
  }
  function receive(events: readonly RelayEvent[]) {
    if (disposed || !canAccess() || (!rootId && !exact)) return;
    const fresh = events.filter((event) => !remoteById.has(event.id));
    if (!fresh.length) return;
    const incoming = related(fresh);
    if (!incoming.length) return;
    if (retainDelta(incoming)) {
      publish();
      advance();
    }
  }
  /** Reads the next older page once no read runs or waits on recovery: one
   * asked for, else, in the background, one that may hold the parent of a
   * reply shown without it. Each page that lands advances again. */
  function advance() {
    if (disposed || controller || failed) return;
    if (older) {
      const through = older === true ? undefined : older;
      older = false;
      void run(false, false, through);
    } else if (
      recover &&
      // A resumed view has no page of its own to read on from yet.
      cursor &&
      snapshot.status === "ready" &&
      snapshot.seeking
    )
      void run(false, false, undefined, true);
  }
  if (localHistory && canAccess()) {
    const events = visible(localHistory);
    const selected = events.find(
      (event) =>
        event.id === messageId &&
        isThreadContent(event) &&
        inChannel(event, channelId),
    );
    const selectedRoot = selected
      ? (threadReference(selected)?.rootId ?? selected.id)
      : undefined;
    // The opening can name a saved root before an exact reply is available.
    // A locally known reply from another thread cannot select that root.
    const wantedRoot = openedRoot ?? selectedRoot;
    if (!selectedRoot || selectedRoot === wantedRoot) {
      rootId = wantedRoot;
      if (!subthreadId && resume?.root.id === wantedRoot) shown = resume;
      if (exact && selected) targetStatus = "ready";
      if (retainAll(related(events)))
        publish({
          status:
            rootId && (shown || remoteById.has(rootId)) ? "ready" : "loading",
        });
    }
  } else if (
    !subthreadId &&
    seed &&
    canAccess() &&
    isThreadContent(seed) &&
    inChannel(seed, channelId)
  ) {
    rootId = threadReference(seed)?.rootId ?? seed.id;
    if (seed.id === rootId) retainDelta([seed]);
    publish();
  }
  if (
    !localHistory &&
    resume &&
    !exact &&
    canAccess() &&
    resume.root.id === messageId &&
    (!rootId || rootId === messageId)
  ) {
    rootId = messageId;
    shown = resume;
    ownResumed = resume.earlierOwn;
    publish({
      status: "ready",
      direction: "older",
      canLoadMore: resume.canLoadMore,
      limited: resume.limited,
    });
  }
  function purge(clear = false) {
    // A purged view no longer holds what the stream delivered before the drop.
    liveAtDrop = false;
    verifiedRootId = undefined;
    rootProofAtDrop = undefined;
    readAt = -Infinity;
    catchingUp?.abort();
    catchingUp = undefined;
    controller?.abort();
    selectionController?.abort();
    selectionController = undefined;
    selectionStaged = [];
    controller = undefined;
    again = false;
    older = false;
    failed = undefined;
    cancelledByDrop = false;
    retryingRecovery = false;
    retryAt = 0;
    denied = false;
    staged = [];
    shown = undefined;
    if (exact) targetStatus = "loading";
    if (clear || !canAccess()) {
      retainAll([]);
      staged = [];
      rootId = undefined;
      missing = false;
      cursor = undefined;
      pages = 0;
      held = undefined;
      own = undefined;
      ownResumed = undefined;
    } else {
      retainAll(visible([...remoteById.values()]));
      if (own && own !== "none") {
        own = visible(own);
        if (!own.some(isThreadContent)) own = undefined;
      }
    }
    // An unanswered lookup was cut short: the next refresh asks again.
    ownLookup?.abort();
    ownStaged = [];
    if (!own) {
      ownLookup = undefined;
      ownSettled = false;
    }
    publish({
      status: "idle",
      canLoadMore: false,
      limited: false,
      error: canAccess()
        ? "Thread read interrupted. Refresh to continue."
        : "This channel is no longer available.",
      readKind: undefined,
    });
    recover?.();
  }
  // Exact selection shares the same bounded evidence and live reconciliation
  // as initial navigation, but never uses the selected row as a page cursor.
  async function readTarget(
    id: string,
    owned: AbortController,
    expectedRoot?: string,
    selecting = false,
  ): Promise<ThreadRetarget> {
    if (!/^[0-9a-f]{64}$/.test(id)) return "unavailable";
    const proofEpoch = rootProofEpoch;
    const active = () =>
      !disposed &&
      !owned.signal.aborted &&
      (selecting ? selectionController : controller) === owned;
    let pending: readonly RelayEvent[] = [];
    const stage = (events: readonly RelayEvent[]) => {
      pending = events;
      if (selecting) selectionStaged = events;
      else staged = events;
      return retainDelta([...staged, ...selectionStaged], false);
    };
    const target = targetReader.read(
      [{ ids: [id], "#h": [channelId], limit: 1 }],
      { signal: owned.signal },
    );
    // The overlay read overlaps the target read; its rows are staged only
    // after the target is.
    const overlaysRead = targetReader.read(
      [{ kinds: OVERLAY_KINDS, "#e": [id], limit: 500 }],
      { signal: owned.signal },
    );
    overlaysRead.catch(() => undefined);
    const response = await target;
    if (!active()) return "cancelled";
    // The reader verifies the wire response; this pure visibility check does
    // not reconcile the bare candidate into this or another published view.
    // Only the complete target/overlay fold enters shared admission below.
    const event = visible(response).find(
      (event) =>
        event.id === id &&
        isThreadContent(event) &&
        inChannel(event, channelId),
    );
    if (!active()) return "cancelled";
    if (!event) return "unavailable";
    const resolvedRoot = threadReference(event)?.rootId ?? event.id;
    if (expectedRoot && resolvedRoot !== expectedRoot) return "different";
    // Staging makes live overlay deletions resolvable without exposing an
    // incomplete selected fold. Existing displayed content remains untouched.
    if (!stage([event])) return "error";
    if (subthreadId && subthreadId !== resolvedRoot && id !== subthreadId) {
      const branch = await readSubthread(
        [event],
        { channel: channelId, root: resolvedRoot, anchor: subthreadId },
        [9, 40002, 40008],
        async (filters) =>
          visible(
            await targetReader.read(filters, {
              signal: owned.signal,
            }),
          ),
        remoteById,
      );
      if (!active()) return "cancelled";
      if (!branch.events.length) {
        stage([]);
        return "different";
      }
    }
    const overlays = await overlaysRead;
    if (!active()) return "cancelled";
    if (!stage(union(pending, related(overlays, id)))) return "error";
    const ids = union([...remoteById.values()], pending)
      .filter(
        (event) =>
          AUX.has(event.kind) &&
          event.tags.some(([name, value]) => name === "e" && value === id),
      )
      .map((event) => event.id);
    if (ids.length) {
      const tombstones = await targetReader.read(
        [{ kinds: [5, 9005], "#e": ids, limit: 500 }],
        { signal: owned.signal },
      );
      if (!active()) return "cancelled";
      if (!stage(union(pending, related(tombstones, id)))) return "error";
    }
    // Live deletions received while reads were held are retained only by this
    // reader; admit them with the fold so every reader withdraws the overlay.
    const staging = new Set(pending.map((event) => event.id));
    const liveDeletions: RelayEvent[] = [];
    for (const event of remoteById.values()) {
      if (
        (event.kind === 5 || event.kind === 9005) &&
        event.tags.some(
          ([name, value]) => name === "e" && staging.has(value ?? ""),
        )
      )
        liveDeletions.push(event);
    }
    const accepted = acceptTarget(union(pending, liveDeletions));
    if (!active()) return "cancelled";
    if (!accepted.some((event) => event.id === id)) {
      stage([]);
      return "unavailable";
    }
    // Rejected first-open evidence must never latch a root that later live
    // traffic could populate. Resolve identity only after final admission.
    if (!selecting) rootId = resolvedRoot;
    if (!retainDelta(related(accepted, id))) return "error";
    stage([]);
    if (selecting || subthreadId) {
      flushProjection(localOperations());
      if (!projection.foldRemoteRow(id)) {
        publish();
        return "unavailable";
      }
    }
    if (proofEpoch === rootProofEpoch && !threadReference(event))
      verifiedRootId = id;
    return "selected";
  }
  async function retarget(
    id: string,
    signal: AbortSignal,
  ): Promise<ThreadRetarget> {
    if (disposed || localHistory || signal.aborted || !canAccess())
      return "cancelled";
    if (!/^[0-9a-f]{64}$/.test(id)) return "unavailable";
    // A route hint is never evidence that two messages belong to one thread.
    if (!rootId || !snapshot.root) return "different";
    selectionController?.abort();
    selectionStaged = [];
    const owned = new AbortController();
    const cancel = () => owned.abort();
    signal.addEventListener("abort", cancel, { once: true });
    selectionController = owned;
    try {
      const result = await readTarget(id, owned, rootId, true);
      if (disposed || owned.signal.aborted || selectionController !== owned)
        return "cancelled";
      if (result !== "selected") return result;
      selectionRevision++;
      messageId = id;
      exact = true;
      if (id !== rootId) selectedReply = true;
      targetStatus = "ready";
      publish(
        controller
          ? {}
          : { status: "ready", error: undefined, readKind: undefined },
      );
      return snapshot.targetStatus === "ready" ? "selected" : "unavailable";
    } catch (error) {
      if (disposed || owned.signal.aborted || selectionController !== owned)
        return "cancelled";
      if (recover && canAccess() && isTransientThreadError(error))
        return "transient";
      return "error";
    } finally {
      // Stops a read started alongside another that this ended without.
      owned.abort();
      signal.removeEventListener("abort", cancel);
      if (selectionController === owned) {
        selectionStaged = [];
        selectionController = undefined;
      }
    }
  }

  /** Demand for an older page. A failed refresh waits on session recovery; an
   * explicit demand after a failed older-page continuation retries at once. */
  async function more(through?: () => number) {
    if (!failed) return run(false, false, through);
    older = through ?? (older || true);
    if (failed === "older") {
      const next = older === true ? undefined : older;
      older = false;
      return run(false, false, next);
    }
    // The wait shows as the read it is for.
    publishStatus({ status: "loading", readKind: "older" });
  }
  /** A hinted opening's early reads can miss what reached the thread before
   * the view knew its root, which live traffic drops until then. Admitting
   * anything about the thread since they started recovers it. */
  function catchUp(root: string, rows: readonly string[], since: number) {
    catchingUp?.abort();
    const owned = new AbortController();
    catchingUp = owned;
    reader
      .read(
        [
          {
            kinds: THREAD_WINDOW_KINDS,
            "#h": [channelId],
            "#e": [root],
            since,
            limit: 500,
          },
          { kinds: OVERLAY_KINDS, "#e": [root, ...rows], since, limit: 500 },
        ],
        { signal: owned.signal, fresh: true },
      )
      .then((events) => {
        if (!disposed && !owned.signal.aborted && canAccess()) admit(events);
      })
      .catch(() => undefined);
  }
  async function run(
    replace: boolean,
    established = false,
    through?: () => number,
    /** For a missing parent, not a person: see `advance`. */
    sought = false,
  ) {
    if (disposed || localHistory) return;
    // A read someone asked for takes the place of one for a missing parent.
    if (controller && controller === seek) controller.abort();
    else if (controller) {
      if (established) again = "established";
      else if (replace) again ||= "refresh";
      else older = through ?? (older || true);
      return;
    }
    if (!canAccess()) {
      purge();
      return;
    }
    if (!replace && !snapshot.canLoadMore) return;
    // A retry stays as quiet as the failure it follows.
    const wasFailed = !!failed || retryingRecovery;
    const background =
      established || sought || (replace && (!!shown || wasFailed));
    failed = undefined;
    cancelledByDrop = false;
    retryingRecovery = wasFailed;
    retryAt = 0;
    const owned = new AbortController();
    controller = owned;
    if (seek !== null) seek = sought ? owned : undefined;
    // A read for a missing parent yields to the reads a person waits on.
    const yielding = sought ? { priority: "background" as const } : {};
    const startedAt = now();
    const proofEpoch = rootProofEpoch;
    // A read after the drop can fail or replace the rows the stream kept live,
    // so only an untouched view may skip its establishment refresh.
    liveAtDrop = false;
    // Cleared as this refresh starts, not when the stream came back: a refresh
    // it supersedes still completes against the replies held across the drop.
    if (established) dropped = false;
    const active = () =>
      !disposed && !owned.signal.aborted && controller === owned;
    const targetPages = replace ? Math.max(1, pages) : 1;
    let nextCursor = replace ? undefined : cursor;
    let nextPages = replace ? 0 : pages;
    let span = 1;
    /** A frontier before the root needs every reply, so a page toward it asks
     * for twice as many, unless it retries a failure the size may have caused.
     * It counts as two, so a refresh re-reads that range. */
    const pageLimit = () => {
      if (nextPages === 0) return INITIAL_WINDOW_SIZE;
      const root = rootId ? remoteById.get(rootId) : undefined;
      const whole = !!root && !!through && through() < root.created_at;
      span = whole && !wasFailed && nextPages + 1 < MAX_PAGES ? 2 : 1;
      return PAGE_SIZE * span;
    };
    let fetched: readonly RelayEvent[] = [];
    let branchSelection: { revision: number; id: string } | undefined;
    // Repair retains already-verified presentation; only a new/unavailable
    // selection waits for its initial fold. Never unmount a reader on reconnect.
    if (exact && replace && targetStatus !== "ready") targetStatus = "loading";
    // A stream establishment (a reconnect, or a minute renewal) repairs a ready
    // view in the background: it stays ready unless the repair changes it.
    if (!background || snapshot.status !== "ready")
      publishStatus({
        status: "loading",
        error: undefined,
        // A quiet retry leaves a page asked for behind it showing as that
        // page.
        readKind: replace && !(background && older) ? "refresh" : "older",
      });
    const readRoot = (
      id: string,
      fresh = false,
      source = reader,
      route: { consistency?: "strong" } = {},
    ) =>
      source.read([{ ids: [id], "#h": [channelId], limit: 1, ...route }], {
        signal: owned.signal,
        fresh,
        ...yielding,
      });
    const readWindow = (id: string, fresh = false) =>
      reader.read(
        [
          {
            kinds: THREAD_WINDOW_KINDS,
            "#h": [channelId],
            "#e": [id],
            depth_limit: 100,
            limit: pageLimit(),
            include_aux: true,
            thread_window: true,
            ...(nextCursor
              ? { until: nextCursor.created_at, before_id: nextCursor.id }
              : {}),
          },
        ],
        { signal: owned.signal, fresh, ...yielding },
      );
    // An exact view's first read reads the root its opening names while the
    // target read confirms it, saving a round trip; a different answer leaves
    // these reads unused. They start fresh, never joining an older shared
    // read. A retarget makes a view exact but keeps its admitting reader,
    // which must read the root before the window.
    const hinted =
      unadmitted &&
      replace &&
      readAt === -Infinity &&
      !subthreadId &&
      openedRoot &&
      openedRoot !== messageId &&
      /^[0-9a-f]{64}$/.test(openedRoot)
        ? openedRoot
        : undefined;
    const early = hinted
      ? {
          root: hinted,
          rootRead: readRoot(hinted, true),
          window: readWindow(hinted, true),
          // Replies the view already had, as opposed to ones live traffic
          // brought while these reads were out.
          before: new Set(remoteById.keys()),
        }
      : undefined;
    early?.rootRead.catch(() => undefined);
    early?.window.catch(() => undefined);
    try {
      if (exact && replace) {
        const revision = selectionRevision;
        const selectedId = messageId;
        const anchor = subthreadId ?? selectedId;
        const anchorResult = await readTarget(
          anchor,
          owned,
          branchOpening?.sourceThreadId,
        );
        if (!active()) return;
        if (anchorResult !== "selected" && revision === selectionRevision) {
          // The relay answered without a message opened as its own thread's
          // root, so that root is missing. A selected reply's absence says
          // nothing about its root, and a failed read throws before this.
          if (
            anchorResult === "unavailable" &&
            !subthreadId &&
            openedRoot === selectedId
          )
            missing = true;
          targetStatus = "unavailable";
          retryingRecovery = false;
          publish({ status: "ready", canLoadMore: false });
          return;
        }
        if (revision === selectionRevision) {
          // Prove the selection after the source read so deep branches can use
          // their loaded ancestry without spending bounded exact queries.
          if (subthreadId) branchSelection = { revision, id: selectedId };
          else {
            targetStatus = "ready";
            publish();
            if (snapshot.targetStatus !== "ready") {
              retryingRecovery = false;
              publish({ status: "ready", canLoadMore: false });
              return;
            }
          }
        }
      }
      let discoveredRoot: readonly RelayEvent[] | undefined;
      if (!rootId) {
        // A fresh request avoids older preview reads, but a replica may
        // still lag a live deletion. Stay on the writer until discovery
        // succeeds, including queued refreshes and retries after errors.
        const discover = () =>
          readRoot(
            messageId,
            true,
            targetReader,
            discoveryRevision ? { consistency: "strong" } : undefined,
          );
        let revision = discoveryRevision;
        let selected = await discover();
        if (!active()) return;
        if (revision !== discoveryRevision && selected.length) {
          revision = discoveryRevision;
          selected = await discover();
          if (!active()) return;
          if (revision !== discoveryRevision && selected.length)
            throw new Error("The selected message changed during lookup.");
        }
        if (!unadmitted) selected = admitDiscovery(selected);
        if (!active()) return;
        const event = selected.find(
          (event) =>
            event.id === messageId &&
            isThreadContent(event) &&
            inChannel(event, channelId),
        );
        if (!event) {
          missing = true;
          throw new Error("The selected message is unavailable.");
        }
        if (discoveryRevision) discoveryResolved?.(messageId);
        discoveryRevision = 0;
        const reference = threadReference(event);
        rootId = reference?.rootId ?? event.id;
        // The selection lookup already read the root for this run.
        if (!exact && !reference) discoveredRoot = selected;
      }
      const threadRoot = rootId;
      const requireRoot = (events: readonly RelayEvent[]) => {
        if (
          !events.some(
            (event) =>
              event.id === threadRoot &&
              isThreadContent(event) &&
              inChannel(event, channelId) &&
              !threadReference(event),
          )
        ) {
          // Hide unavailable history without throwing away known tombstones.
          rootUnavailable = true;
          missing = true;
          cursor = undefined;
          pages = 0;
          publish({ canLoadMore: false });
          throw new Error("The original thread message is unavailable.");
        }
        if (proofEpoch === rootProofEpoch) verifiedRootId = threadRoot;
      };
      const windowRead = () => readWindow(threadRoot);
      // Window requests cannot batch an ID lookup with a window. Admit the
      // verified root first so channel-less root aux has visibility evidence:
      // the first window's rows are read only after it.
      // Revalidate once per run, not once per page of a retained-range repair.
      const confirmed = early?.root === threadRoot ? early : undefined;
      const rootRead =
        confirmed?.rootRead ?? discoveredRoot ?? readRoot(threadRoot, !!early);
      let firstWindow = confirmed?.window;
      // An admitting reader would drop root aux from a window answered
      // before the root; only an unadmitting one overlaps the window.
      if (unadmitted && !firstWindow) {
        firstWindow = readWindow(threadRoot, !!early);
        firstWindow.catch(() => undefined);
      }
      // Retain a discovered root synchronously so live overlays can find it.
      const rootResponse = discoveredRoot ?? (await rootRead);
      if (!active()) return;
      const root = admit(rootResponse);
      if (!active()) return;
      requireRoot(root);
      if (!retainDelta(related(root))) return;
      // The first lookup reached receive() before we knew the root ID.
      // Show the verified root even if the reply window stalls or fails.
      if (discoveredRoot) {
        publish();
        if (!active()) return;
      } else if (
        // An exact link can use proof for a root the reader already displays.
        snapshot.root?.id === threadRoot &&
        verifiedRootId === threadRoot &&
        !snapshot.rootVerified
      )
        publishStatus({ rootVerified: true });
      // A refresh re-reads from the newest end. Live replay covers minutes,
      // not a long disconnect, so keep paging until a reply kept across the
      // drop is reached.
      // The catch-up read below covers replies that arrived after the early
      // reads, so they need no paging toward.
      const kept = new Set(
        [...(replace ? (held ?? unverified()) : [])].filter(
          (id) => !confirmed || confirmed.before.has(id),
        ),
      );
      let reached = !kept.size;
      let more = false;
      // Where the loop passed the range the reader had, so a fill that never
      // reaches a pre-refresh reply can settle back on it.
      let range: { cursor: ThreadCursor | undefined } | undefined;
      let oldest = Infinity;
      for (
        let page = 0;
        page < targetPages ||
        (!reached && page < MAX_PAGES) ||
        (through !== undefined && oldest > through() && nextPages < MAX_PAGES);
        page++
      ) {
        const read = firstWindow ?? windowRead();
        firstWindow = undefined;
        const served = await read;
        if (!active()) return;
        const bound = served.find((event) => event.kind === 39007);
        if (!bound) throw unserved();
        // The reader already verified the signer and the full request binding.
        const next = threadBounds(bound);
        const events = admit([
          ...root,
          ...served.filter((event) => event.kind !== 39007),
        ]);
        if (!active()) return;
        requireRoot(events);
        // Count traversal rows before presentation filtering.
        const replies = events.filter(isReply);
        reached ||= replies.some((event) => kept.has(event.id));
        for (const event of replies)
          oldest = Math.min(oldest, event.created_at);
        nextCursor = next ?? undefined;
        // A last page that fits in one counts as one, or a refresh would read
        // on for it once a newer reply arrives.
        nextPages += !next && replies.length <= PAGE_SIZE ? 1 : span;
        fetched = union(fetched, related(events));
        if (!retainAll(fetched, false)) return;
        // Only the signed bounds prove exhaustion, never a short page.
        more = next !== null;
        if (nextPages === targetPages) range = { cursor: nextCursor };
        // Each older page commits as it lands, so a later failure retries
        // from the next page rather than the first.
        if (!replace) {
          if (!retainDelta(fetched)) return;
          cursor = nextCursor;
          pages = nextPages;
        }
        if (!more) break;
      }
      if (!active()) return;
      // A bounded response cannot retract observed evidence. Retain known edits,
      // tombstones and live rows even when a later finite read omits them. Replies
      // the re-read never reached sit past a gap it cannot show; those go. The
      // pages read past the reader's range stay as evidence, but the range
      // settles back on the reader's: as the retained range, every later
      // refresh would re-read them all.
      const unreached = !reached && more;
      if (unreached && range) {
        nextCursor = range.cursor;
        nextPages = targetPages;
      }
      if (
        !(unreached
          ? retainAll(
              union(
                [...remoteById.values()].filter((event) => !kept.has(event.id)),
                fetched,
              ),
            )
          : retainDelta(fetched))
      )
        return;
      rootUnavailable = false;
      missing = false;
      retryingRecovery = false;
      denied = false;
      cursor = nextCursor;
      pages = nextPages;
      if (replace) readAt = startedAt;
      // While the stream is down (a drop mid-refresh ran stale() first) the
      // held replies stand; a view holding none, or a fill that gave them up,
      // takes the replies now.
      if (replace && !dropped) held = undefined;
      else if (replace && (unreached || !held?.size)) held = unverified();
      if (replace) shown = undefined;
      if (branchSelection?.revision === selectionRevision) {
        const result =
          branchSelection.id === subthreadId
            ? "selected"
            : await readTarget(branchSelection.id, owned, threadRoot);
        if (!active()) return;
        if (branchSelection.revision === selectionRevision)
          targetStatus = result === "selected" ? "ready" : "unavailable";
      }
      publish({
        status: "ready",
        error: undefined,
        readKind: undefined,
        direction: "older",
        canLoadMore: more && pages < MAX_PAGES,
        limited: more && pages >= MAX_PAGES,
      });
      void lookUpOwn();
      if (confirmed)
        catchUp(
          threadRoot,
          [
            messageId,
            ...fetched.filter(isThreadContent).map((event) => event.id),
          ],
          Math.floor(startedAt / 1000) - CATCH_UP_MARGIN_S,
        );
    } catch (error) {
      if (active()) {
        retryingRecovery = false;
        // A relay's rejection is not one: the same read fails the same way.
        if (recover && canAccess() && isTransientThreadError(error)) {
          failed = replace ? "refresh" : "older";
          cancelledByDrop = dropped && readErrorKind(error) === "cancelled";
          if (error instanceof ReadError && error.retryAfterMs)
            retryAt = now() + error.retryAfterMs;
          // The page a person asked for is still wanted once this recovers,
          // to the frontier asked for last.
          if (!replace && !sought && typeof older !== "function")
            older = through ?? true;
          publishStatus({});
        } else if (sought && !rootUnavailable) {
          // Nobody asked for this read: its failure shows only as the parent
          // not being found. A root it found gone is the thread's failure.
          seek = null;
          publishStatus({});
        } else {
          denied = readErrorKind(error) === "denied" || isSignInRefusal(error);
          // A failed repair stays visible with Retry; the page queued behind
          // it would clear that error.
          older = false;
          if (targetStatus === "loading") targetStatus = "error";
          // A failed refresh shows what is read, as a fresh view would.
          if (replace && shown) {
            shown = undefined;
            publish();
          }
          publishStatus({
            status: "error",
            error: error instanceof Error ? error.message : String(error),
            // A background read published no kind when it began, and a
            // page asked for behind it published its own.
            readKind: replace ? "refresh" : "older",
          });
        }
      }
    } finally {
      // Stops a read started alongside another that the run ended without.
      owned.abort();
      if (controller === owned) {
        retryingRecovery = false;
        staged = [];
        controller = undefined;
        if (again && !disposed) {
          const established = again === "established";
          again = false;
          void run(true, established);
        } else advance();
        recover?.();
      }
    }
  }
  let revisionCount = 0;
  let revisionRemote = -1;
  let revisionStaged: readonly RelayEvent[] | undefined;
  let revisionSelectionStaged: readonly RelayEvent[] | undefined;
  let ownSeen: typeof own;
  let ownStagedSeen = ownStaged;
  return {
    channelId,
    // Staged verified IDs allow immediate live delete-of-overlay access checks,
    // without publishing the incomplete finite overlay into any shared view.
    event: (id: string) =>
      remoteById.get(id) ??
      staged.find((event) => event.id === id) ??
      selectionStaged.find((event) => event.id === id) ??
      ownEvents().find((event) => event.id === id) ??
      ownStaged.find((event) => event.id === id),
    events: () => [...remoteById.values(), ...staged, ...selectionStaged],
    /** Changes whenever `event` or `events` may answer differently. */
    revision() {
      if (
        revisionRemote !== remoteVersion ||
        revisionStaged !== staged ||
        revisionSelectionStaged !== selectionStaged ||
        ownSeen !== own ||
        ownStagedSeen !== ownStaged
      ) {
        revisionRemote = remoteVersion;
        revisionStaged = staged;
        revisionSelectionStaged = selectionStaged;
        ownSeen = own;
        ownStagedSeen = ownStaged;
        revisionCount++;
      }
      return revisionCount;
    },
    // An unknown target gives no authority to admit the deletion itself.
    get discoveryTarget() {
      return !rootId && !exact ? messageId : undefined;
    },
    invalidateDiscovery() {
      discoveryRevision++;
    },
    receive,
    purge,
    /** What a later view of this thread may show at once: a settled ordinary
     * view of a root. `keep` leaves an earlier resume in place: a read runs,
     * rows are still resumed, or a retarget selected a reply, which can sit
     * outside the root's window. A retarget only to the root keeps its rows. */
    resume(): ThreadResume | "keep" | undefined {
      if (controller || shown || selectedReply || failed || retryingRecovery)
        return "keep";
      const {
        status,
        root,
        replies,
        direction,
        canLoadMore,
        limited,
        earlierOwn,
      } = snapshot;
      if (
        disposed ||
        rootId !== messageId ||
        rootUnavailable ||
        status !== "ready" ||
        !root ||
        !direction
      )
        return undefined;
      return Object.freeze({
        root,
        // Pending local sends are the outbox's to show, not a resume's.
        replies: replies.filter((row) => !row.delivery),
        canLoadMore,
        limited,
        earlierOwn:
          earlierOwn === "none" ||
          (typeof earlierOwn === "object" && !earlierOwn.delivery)
            ? earlierOwn
            : undefined,
      });
    },
    /** The stream dropped: the replies held now are what its establishment
     * refresh must reach. */
    stale() {
      // Only the first drop: a later one keeps the views the first took.
      if (!dropped) {
        rootProofAtDrop = verifiedRootId;
        liveAtDrop =
          snapshot.status === "ready" &&
          !controller &&
          !again &&
          !failed &&
          now() - readAt <= RESUME_READ_AGE;
      }
      dropped = true;
      held ??= unverified();
      rootProofEpoch++;
      verifiedRootId = undefined;
      // A queued establishment was for the stream that just dropped.
      if (again === "established") again = "refresh";
      if (snapshot.rootVerified) publishStatus({ rootVerified: undefined });
    },
    /** The stream is back: refresh, reaching the replies held across the drop.
     * When the channel's replay was continuous (`resumed`) and the view was
     * live at the drop, the replay delivered every reply since: no read. */
    established(resumed = false) {
      const live =
        resumed &&
        liveAtDrop &&
        dropped &&
        !controller &&
        !failed &&
        snapshot.status === "ready";
      liveAtDrop = false;
      const retainedProof = rootProofAtDrop;
      rootProofAtDrop = undefined;
      if (!live) return run(true, true);
      dropped = false;
      held = undefined;
      verifiedRootId ??= retainedProof;
      if (snapshot.root && snapshot.root.id === verifiedRootId)
        publishStatus({ rootVerified: true });
      // No refresh follows to ask again for a lookup the drop cut short.
      void lookUpOwn();
      return Promise.resolve();
    },
    localChanged() {
      const next = localOperations();
      if (
        next.length !== localInputs.length ||
        next.some((item, index) => item !== localInputs[index])
      )
        publish();
    },
    /** For session recovery: a transient failure waits for `retry`. */
    recovery: (): RecoveryStatus =>
      failed ? "failed" : recover && controller ? "busy" : "settled",
    /** `timed` is recovery's own delay. Any other retry follows a reconnect,
     * which a view the stream dropped answers with its establishment refresh. */
    retry(timed?: boolean, liveConnected = true) {
      if (!failed || !canRefresh() || (dropped && !timed)) return;
      if (cancelledByDrop && !liveConnected) return;
      if (timed && retryAt > now()) return;
      if (failed === "refresh") return void run(true);
      retryingRecovery = true;
      failed = undefined;
      advance();
      // Nothing may be left to read: the wait is over either way.
      if (!controller) retryingRecovery = false;
      publishStatus({});
    },
    /** Credentials changed: refresh a view whose last read was refused for
     * missing auth, or queue a follow-up behind a read begun before sign-in. */
    reauthorize() {
      if (disposed || !recover || !canRefresh()) return;
      if (controller) {
        again ||= "refresh";
        return;
      }
      if (failed || denied) void run(true);
    },
    /** Profiles change the rows only through an owner the fold looked up. */
    ownersChanged() {
      if (projection.ownersChanged()) return publish({}, true);
      for (const [pubkey, owner] of resumedOwners)
        if (agentOwner?.(pubkey) !== owner) return publish();
    },
    view: {
      snapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      retarget,
      refresh(selection?: Parameters<ThreadView["refresh"]>[0]) {
        if (subthreadId && !branchOpening) {
          branchOpening = selection ?? { messageId };
          messageId = branchOpening.messageId;
        }
        return run(true);
      },
      loadMore: more,
      dispose() {
        listeners.clear();
        purge(true);
        disposed = true;
      },
    } satisfies ThreadView,
  };
}
