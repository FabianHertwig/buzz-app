/**
 * The one-time move from NIP-RS to the relay's read state, per
 * `docs/buzz-v1-activity.md` "Moving over from NIP-RS" in block/buzz: mutes
 * first (one `set_state` each), then one `carry_unread` for every channel and
 * listed thread NIP-RS shows as unread. Every other intent waits in the store
 * until both have a known outcome for every scope.
 */

import type {
  ActivityRow,
  ActivityTarget,
  IntentOutcome,
  ReadIntent,
} from "./activity-api";
import type { ActivityState, ActivityStore } from "./activity-store";
import {
  effectiveFrontier,
  overrideActive,
  ownValue,
  type ReadState,
} from "./read-state-model";
import type { ReadSyncSnapshot } from "./read-state";
import {
  rowUnread,
  type UnreadCapability,
  type UnreadSnapshot,
} from "./unread";

/** Each request is retried this many times before the move waits for the
 * next trigger (a `since` read) to try again. */
const ATTEMPTS = 3;

export type CarryoverSource = Readonly<{
  /** The NIP-RS capability itself, never the relay overlay. */
  base: UnreadCapability;
  /** NIP-RS read positions and channel unread overrides as loaded. */
  readState(): ReadState;
  /** Channels the viewer is a member of and the sidebar lists. */
  channels(): readonly Readonly<{ id: string; dm: boolean }>[];
  /** A complete roster read has committed, so `channels` is membership the
   * repair reads, not a saved copy it cannot. */
  confirmed(): boolean;
  /** Channels muted in synced sidebar preferences; undefined until known. */
  muted(): ReadonlySet<string> | undefined;
  /** The viewer's pubkey: their own newest message is read. */
  viewer: string;
}>;

/** NIP-RS has fetched and decrypted its state, or confirmed it has none: a
 * fetch has enumerated it (`completeness`). A failed or timed-out fetch is
 * not "none", and neither is `pending` from a local mark made before any
 * fetch landed: keep holding until a fetch succeeds. The status is not
 * asked: `error` is also a saved capacity or clear warning restored from the
 * journal, which says nothing about whether the state was read. */
export function nipRsSettled(sync: ReadSyncSnapshot) {
  return sync.capability === "unsupported" || sync.completeness !== "unknown";
}

/** The relay's row for this conversation, if it lists one. */
const conversationRow = (rows: ActivityState["rows"], id: string) =>
  ["channel", "dm", "solo"]
    .map((name) => rows.get(`${name}:${id}`))
    .find((row) => row !== undefined);

/** Whether NIP-RS stores any read position or unread override at all. With
 * none, nothing can be carried, whatever the evidence shows. */
const storesAny = (state: ReadState) =>
  Object.keys(state.frontiers).length > 0 ||
  Object.keys(state.overrides).length > 0;

type Listed = Readonly<{
  id: string;
  dm: boolean;
  row: ActivityRow;
  /** The threads the relay lists in this channel. */
  threads: readonly ActivityRow[];
  snapshot: UnreadSnapshot;
}>;

/** The channels the relay lists, each with its row, listed threads and
 * NIP-RS's evidence. */
function listedEvidence(source: CarryoverSource, store: ActivityStore) {
  const rows = store.snapshot().rows;
  const threads = new Map<string, ActivityRow[]>();
  for (const row of rows.values())
    if (row.kind === "thread")
      threads.set(row.channelId, [...(threads.get(row.channelId) ?? []), row]);
  return source.channels().flatMap(({ id, dm }): Listed[] => {
    const row = conversationRow(rows, id);
    if (!row) return [];
    const snapshot = source.base.snapshot({ kind: "channel", channelId: id });
    return [{ id, dm, row, threads: threads.get(id) ?? [], snapshot }];
  });
}

/** What the evidence shows for this channel is all there is to know: it is
 * not stale, a repair sampled it or sampled others and found nothing here,
 * and its last repair batch did not fill its limit past its read position
 * (`cutOff`). Past a full batch's cut, older unread rows may exist that
 * evidence lacks, and without them the channel looks read. */
const evidenceDecides = (
  source: CarryoverSource,
  { id, snapshot }: Listed,
  sampled: boolean,
) =>
  snapshot.freshness !== "stale" &&
  !source.base.cutOff?.(id) &&
  (snapshot.sampled || (sampled && snapshot.coverage === "unknown"));

/** The newest of the read positions that are known, if any. */
const newest = (...times: (number | undefined)[]) => {
  const known = times.filter((time) => time !== undefined);
  return known.length ? Math.max(...known) : undefined;
};

/** Whether a row's preview, its newest message, is unread under NIP-RS: it is
 * someone else's and newer than every read position `readThrough` finds for
 * it. Undefined for a row with no preview: the relay lists a conversation it
 * has not rebuilt with none (block/buzz `docs/buzz-v1-activity.md`
 * "preview"), so it says nothing of what the conversation holds. */
function previewUnread(
  source: CarryoverSource,
  { preview }: ActivityRow,
  readThrough: (messageId: string) => number | undefined,
) {
  if (!preview) return undefined;
  if (preview.pubkey === source.viewer) return false;
  const through = readThrough(preview.id);
  return through === undefined || preview.createdAt > through;
}

/** The relay row decides a channel the evidence cannot: its preview is the
 * conversation's newest timeline message (block/buzz `docs/buzz-v1-activity.md`
 * "preview"), so the timeline is unread exactly when that message is someone
 * else's and newer than NIP-RS's read position, its own mark included. Thread
 * replies never make a timeline unread, and a muted channel's timeline is
 * never unread, but a Mark as unread NIP-RS still holds counts even when
 * muted, as in `rowUnread`. Undefined when the row has no preview. */
function timelineUnread(
  source: CarryoverSource,
  state: ReadState,
  { id, row }: Listed,
  muted: ReadonlySet<string>,
) {
  const frontier = ownValue(state.frontiers, id);
  if (overrideActive(ownValue(state.overrides, id), frontier)) return true;
  if (muted.has(id)) return false;
  return previewUnread(source, row, (messageId) =>
    newest(
      effectiveFrontier(state, `msg:${messageId}`, id),
      ownValue(state.frontiers, `activity:${id}`),
    ),
  );
}

/** A listed thread's newest reply against NIP-RS, as `timelineUnread` does
 * for a timeline. */
const threadUnread = (
  source: CarryoverSource,
  state: ReadState,
  row: ActivityRow,
) =>
  previewUnread(source, row, (messageId) =>
    newest(
      effectiveFrontier(state, `msg:${messageId}`, row.channelId, row.id),
      ownValue(state.frontiers, `thread-activity:${row.id}`),
    ),
  );

/** The channel's timeline when evidence cannot decide it: what NIP-RS shows,
 * else what the relay's row shows. Undefined when neither decides. */
function timelineVerdict(
  source: CarryoverSource,
  state: ReadState,
  channel: Listed,
  muted: ReadonlySet<string>,
) {
  if (!channelStored(state, channel.id)) return false;
  const { id, dm, snapshot } = channel;
  return rowUnread(snapshot, dm, muted.has(id))
    ? true
    : timelineUnread(source, state, channel, muted);
}

/** The listed threads NIP-RS holds state for and shows no unread reply in,
 * when evidence cannot decide them: a full batch may have left out an unread
 * reply, so each is decided by its relay row, undefined when that shows
 * nothing to decide by. */
function threadVerdicts(
  source: CarryoverSource,
  state: ReadState,
  { id, threads }: Listed,
) {
  const unread = new Set(
    unreadThreads(source.base, id).map((item) => item.rootId),
  );
  return threads
    .filter((row) => !unread.has(row.id) && threadStored(state, id, row.id))
    .map((row) => ({ row, unread: threadUnread(source, state, row) }));
}

/** Every channel the relay lists can be decided: none is stale, and a
 * repair has sampled each since evidence was last emptied. A channel with no
 * evidence at all is decided once the repair has sampled others: it found
 * nothing there. A channel a full batch cut off is decided by its relay rows
 * (`timelineVerdict`, `threadVerdicts`), unless one shows nothing to decide by: an unrebuilt
 * conversation lists no preview, and a later read may list one. Missing
 * evidence reads as read, and a settled carryover is final, so until then
 * nothing is carried. */
export function evidenceReady(source: CarryoverSource, store: ActivityStore) {
  const state = source.readState();
  if (!storesAny(state)) return true;
  const channels = listedEvidence(source, store);
  if (channels.some(({ snapshot }) => snapshot.freshness === "stale"))
    return false;
  const sampled = channels.some(({ snapshot }) => snapshot.sampled);
  const muted = source.muted() ?? new Set<string>();
  return channels.every(
    (channel) =>
      evidenceDecides(source, channel, sampled) ||
      (!!source.base.cutOff?.(channel.id) &&
        timelineVerdict(source, state, channel, muted) !== undefined &&
        threadVerdicts(source, state, channel).every(
          ({ unread }) => unread !== undefined,
        )),
  );
}

/** Whether NIP-RS stores anything for this channel. A channel with no stored
 * state counts as unread under NIP-RS, which must never be carried. */
function channelStored(state: ReadState, channelId: string) {
  const frontier = ownValue(state.frontiers, channelId);
  return (
    frontier !== undefined ||
    overrideActive(ownValue(state.overrides, channelId), frontier)
  );
}

/** The `carry_unread` intents for what NIP-RS shows as unread now: listed
 * channels, and listed threads, that have stored state. A channel the
 * evidence cannot decide (cut off, or still unsampled or stale when the wait
 * ran out) is carried scope by scope when its relay rows show a newer message
 * than NIP-RS read (`timelineVerdict`, `threadVerdicts`), since reading it as
 * read would be final. A scope whose row still shows no preview when the
 * wait runs out is carried too: NIP-RS stores a position for it, nothing
 * shows it read, and a carry that turns out stale costs one Mark as read,
 * where leaving it out loses the unread for good. */
export function carryIntents(
  source: CarryoverSource,
  store: ActivityStore,
): ReadIntent[] {
  const state = source.readState();
  const muted = source.muted() ?? new Set<string>();
  const channels = listedEvidence(source, store);
  const sampled = channels.some(({ snapshot }) => snapshot.sampled);
  return channels.flatMap((channel) => {
    const { id: channelId } = channel;
    const decided = evidenceDecides(source, channel, sampled);
    const timeline = decided
      ? channelStored(state, channelId) &&
        rowUnread(channel.snapshot, channel.dm, muted.has(channelId))
      : timelineVerdict(source, state, channel, muted) !== false;
    const rowThreads = decided
      ? []
      : threadVerdicts(source, state, channel)
          .filter(({ unread }) => unread !== false)
          .map(({ row }) => row.id);
    return [
      ...(timeline ? [carryUnread({ channelId })] : []),
      ...[
        ...unreadThreads(source.base, channelId)
          .map(({ rootId }) => rootId)
          .filter((rootId) => threadStored(state, channelId, rootId)),
        ...rowThreads,
      ].map((rootId) => carryUnread({ channelId, rootId })),
    ];
  });
}

const carryUnread = (target: ActivityTarget): ReadIntent => ({
  type: "carry_unread",
  target,
});

/** A channel's listed threads with unread replies. The relay may have no row
 * for one yet (a followed thread never posted in): the carry gives it one. */
const unreadThreads = (base: UnreadCapability, channelId: string) =>
  (base.activity(channelId).items ?? []).filter((item) => item.unreadCount > 0);

const threadStored = (state: ReadState, channelId: string, rootId: string) =>
  effectiveFrontier(state, `thread:${rootId}`, channelId) !== undefined;

/** `set_state` muted for each conversation the relay lists, other than a
 * thread, that sidebar preferences mute and its row does not. Never default:
 * a mute the relay holds that preferences lack was set elsewhere (the phone
 * writes it only to the relay), and the move must not undo it. */
export function muteIntents(
  muted: ReadonlySet<string>,
  store: ActivityStore,
): SetState[] {
  return [...store.snapshot().rows.values()]
    .filter((row) => row.kind !== "thread" && muted.has(row.channelId))
    .filter((row) => !row.muted)
    .map((row) => ({
      type: "set_state",
      target: { channelId: row.channelId },
      state: "muted",
    }));
}

/** Sends `intents`, re-sending only those whose outcome is unknown, until
 * every outcome is known or the attempts run out. True when all are known. */
async function settle(store: ActivityStore, intents: readonly ReadIntent[]) {
  let left = intents;
  for (let attempt = 0; attempt < ATTEMPTS && left.length; attempt++) {
    const outcomes: readonly IntentOutcome[] = await store.carry(left);
    left = left.filter((_, index) => outcomes[index] === "unknown");
  }
  return !left.length;
}

/** The sidebar mutes, once the move can run: a read of the relay list has
 * succeeded this session (the saved list shows, but is not what the relay
 * lists now), NIP-RS has settled and the mutes are known. Undefined until
 * then. */
function readyMutes(source: CarryoverSource, store: ActivityStore) {
  const { status, refreshed } = store.snapshot();
  if (status !== "ready" || !refreshed) return;
  if (!nipRsSettled(source.base.sync())) return;
  return source.muted();
}

/** The first wait after a move whose outcomes stayed unknown, doubling up
 * to `CARRY_BACKOFF_MAX_MS`, so a relay that keeps failing writes is not
 * asked again on every read. */
const CARRY_BACKOFF_MS = 2000;
const CARRY_BACKOFF_MAX_MS = 5 * 60_000;
/** How many attempts in a row the move waits for evidence before carrying
 * what it shows. They back off on their own count, apart from failed
 * writes, so the wait is about 7 to 13 minutes with jitter; counted as
 * attempts, a sleep or an offline stretch counts once. Until it settles
 * every mark is held, so evidence that cannot recover (a repair past its
 * capacity stays stale until a manual refresh) must not hold them for
 * good. */
const CARRY_EVIDENCE_ATTEMPTS = 10;

/** True when every mute and carry outcome is known and both are settled,
 * or when the move waits for a trigger (the roster, NIP-RS or the mutes).
 * False backs off: an outcome stayed unknown. "evidence" backs off too: the
 * repair has not sampled what the carryover needs. Once `proceed` says
 * evidence has been unready for `CARRY_EVIDENCE_ATTEMPTS` in a row, it
 * carries what evidence shows. */
async function move(
  source: CarryoverSource,
  store: ActivityStore,
  proceed: (ready: boolean) => boolean,
) {
  await source.base.ensure().catch(() => {});
  const muted = readyMutes(source, store);
  if (!muted) return true;
  if (!store.snapshot().mutesMoved) {
    if (!(await settle(store, muteIntents(muted, store)))) return false;
    store.settleMutes();
  }
  if (!source.confirmed()) return true;
  if (!proceed(evidenceReady(source, store))) return "evidence";
  if (!(await settle(store, carryIntents(source, store)))) return false;
  store.settleCarryover();
  return true;
}

/** The wait before retry `failures` (from 0): doubling from 2 s up to
 * 5 minutes, with jitter so many clients don't retry together. */
function carryBackoff(failures: number, random: () => number) {
  return (
    Math.min(CARRY_BACKOFF_MAX_MS, CARRY_BACKOFF_MS * 2 ** failures) *
    (0.5 + random() / 2)
  );
}

/** The move has not happened yet, and can run now. */
const due = (source: CarryoverSource, store: ActivityStore) =>
  !store.snapshot().carried && !!readyMutes(source, store);

/** Whether the move may go on: true when evidence is ready, or has stayed
 * unready for `CARRY_EVIDENCE_ATTEMPTS` attempts in a row. */
function evidenceWait() {
  let unready = 0;
  return {
    proceed(ready: boolean) {
      unready = ready ? 0 : unready + 1;
      return ready || unready >= CARRY_EVIDENCE_ATTEMPTS;
    },
    /** Unready attempts in a row so far. */
    unready: () => unready,
  };
}

/** Runs the move once it can: the relay list has loaded, NIP-RS has
 * settled, sidebar mutes are known, a complete roster read has confirmed
 * membership, and the NIP-RS repair has sampled what it shows (or has
 * stayed unready for `CARRY_EVIDENCE_ATTEMPTS` attempts in a row). Safe to
 * call again on every trigger; it does nothing once done, one run at a
 * time, and waits out a backoff after a run that failed. */
export function createCarryover(
  source: CarryoverSource,
  store: ActivityStore,
  random: () => number = Math.random,
) {
  let running: Promise<void> | undefined;
  let failures = 0;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const evidence = evidenceWait();
  const backoff = (moved: false | "evidence") =>
    moved === "evidence"
      ? carryBackoff(evidence.unready() - 1, random)
      : carryBackoff(failures++, random);
  async function attempt() {
    if (!due(source, store)) return;
    const moved = await move(source, store, evidence.proceed);
    if (moved === true || closed) return;
    // `waiting` stays set until the refresh lands: a run the read's own
    // emit starts would judge the old list and spend an attempt on it.
    waiting = setTimeout(() => {
      const retry = () => {
        waiting = undefined;
        void carryover.run();
      };
      void refreshFor(moved, store).then(retry, retry);
    }, backoff(moved));
  }
  const carryover = {
    run() {
      if (closed || waiting) return Promise.resolve();
      running ??= attempt().finally(() => (running = undefined));
      return running;
    },
    dispose() {
      closed = true;
      clearTimeout(waiting);
    },
  };
  return carryover;
}

/** What a retry reads first. Evidence the wait is for may be a relay row with
 * no preview yet: only a read of the relay list can bring one, and nothing
 * else asks for it. A failed move needs nothing new before trying again. */
function refreshFor(moved: false | "evidence", store: ActivityStore) {
  return moved === "evidence" ? store.sync() : Promise.resolve();
}

/** After mutes have moved, the relay's mute is the one that stays: a row the
 * relay lists as muted is never set back to default because sidebar
 * preferences differ (they may simply never have heard of a mute set
 * elsewhere). Only a change made to preferences here, after this follower
 * first saw them, is sent with `set_state`, and only for a conversation whose
 * row is not already as the change wants it. What the preferences held when
 * first seen is the baseline each change is measured from; it moves forward
 * per channel once the relay has answered. A change whose outcome is unknown
 * is sent again after a backoff. The preference is still written, so the
 * NIP-RS path keeps working; the relay never writes back to it here. */
export function followMutes(
  store: ActivityStore,
  muted: () => ReadonlySet<string> | undefined,
  random: () => number = Math.random,
) {
  const follower = new MuteFollower(store, muted, random);
  return Object.assign(follower.follow, {
    dispose: () => follower.dispose(),
  });
}

type SetState = Extract<ReadIntent, { type: "set_state" }>;

/** Mutes have moved and a read of the relay list has succeeded this session
 * (the saved list is not what the relay lists now). */
const relayListsMoved = ({ status, refreshed, mutesMoved }: ActivityState) =>
  mutesMoved && refreshed && status === "ready";

class MuteFollower {
  private running = false;
  private again = false;
  private failures = 0;
  /** The preference mutes as last seen settled: first seen, then moved
   * forward channel by channel as changes are sent or found already so. */
  private baseline: Set<string> | undefined;
  /** Channels whose last write's outcome is unknown: the relay may hold
   * either state, so each is checked against its row until one is known,
   * even when preferences have gone back to the baseline. */
  private readonly unsettled = new Set<string>();
  private waiting: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    private readonly store: ActivityStore,
    private readonly muted: () => ReadonlySet<string> | undefined,
    private readonly random: () => number,
  ) {}

  follow = () => {
    if (this.closed || this.waiting) return;
    if (this.running) {
      this.again = true;
      return;
    }
    const changes = this.changes();
    if (changes.length) this.start(changes);
    else this.failures = 0;
  };

  dispose() {
    this.closed = true;
    clearTimeout(this.waiting);
  }

  private settle(channelId: string, state: SetState["state"]) {
    this.unsettled.delete(channelId);
    if (state === "muted") this.baseline?.add(channelId);
    else this.baseline?.delete(channelId);
  }

  /** The writes for preference changes since the baseline, once the relay's
   * rows are known and mutes have moved. */
  private changes() {
    const muted = this.muted();
    if (!muted) return [];
    this.baseline ??= new Set(muted);
    const snapshot = this.store.snapshot();
    if (!relayListsMoved(snapshot)) return [];
    const rows = [...snapshot.rows.values()];
    this.dropUnlisted(muted, rows);
    return rows.flatMap((row) => this.change(row, muted));
  }

  /** An unmute made here for a conversation the relay lists no row for needs
   * no write: it has no mute to undo, and a row that comes later may carry one
   * set elsewhere, which this change must not undo. A mute stays owed. */
  private dropUnlisted(
    muted: ReadonlySet<string>,
    rows: readonly ActivityRow[],
  ) {
    const listed = new Set(
      rows.filter((row) => row.kind !== "thread").map((row) => row.channelId),
    );
    for (const channelId of this.baseline ?? [])
      if (!muted.has(channelId) && !listed.has(channelId))
        this.baseline?.delete(channelId);
  }

  /** The write for one row's preference change, if it has one. A change the
   * row already shows needs no write and settles at once. */
  private change(row: ActivityRow, muted: ReadonlySet<string>): SetState[] {
    const { channelId } = row;
    const wanted = muted.has(channelId);
    const changed =
      wanted !== this.baseline?.has(channelId) || this.unsettled.has(channelId);
    if (row.kind === "thread" || !changed) return [];
    const state = wanted ? "muted" : "default";
    if (wanted !== row.muted)
      return [{ type: "set_state", target: { channelId }, state }];
    this.settle(channelId, state);
    return [];
  }

  private start(changes: readonly SetState[]) {
    this.running = true;
    void this.send(changes).finally(() => {
      this.running = false;
      if (!this.again) return;
      this.again = false;
      this.follow();
    });
  }

  private async send(changes: readonly SetState[]) {
    const outcomes = await this.store.carry(changes).catch(() => []);
    if (this.closed) return;
    let lost = false;
    changes.forEach(({ target, state }, index) => {
      const outcome = outcomes[index];
      if (outcome && outcome !== "unknown")
        this.settle(target.channelId, state);
      else {
        lost = true;
        this.unsettled.add(target.channelId);
      }
    });
    if (!lost) {
      this.failures = 0;
      return;
    }
    this.waiting = setTimeout(
      () => {
        this.waiting = undefined;
        this.follow();
      },
      carryBackoff(this.failures++, this.random),
    );
  }
}
