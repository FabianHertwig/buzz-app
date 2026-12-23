/**
 * The one-time move from NIP-RS to the relay's read state, per
 * `docs/buzz-v1-activity.md` "Moving over from NIP-RS" in block/buzz: mutes
 * first (one `carry_state` each when the relay advertises
 * `buzz-v1-carry-state`, or `set_state` on older relays), then one
 * `carry_unread` for every channel and listed thread `unread.planCarryover()`
 * decides is unread, then one `mark_unread` for each whole-thread manual mark
 * once every carry settles. Every other intent waits in the store until all
 * have a known outcome.
 *
 * All NIP-RS unread rules live in `unread.ts` (`planCarryover`); this module
 * owns only the `/buzz/v1` transition protocol and the mute sync.
 */

import {
  isActivityChannelUuid,
  isValidActivityChannelId,
  type ActivityTarget,
  type IntentOutcome,
  type ReadIntent,
} from "./activity-api";
import type {
  ActivityState,
  ActivityStore,
  PendingMute,
} from "./activity-store";
import type { ReadSyncSnapshot } from "./read-state";
import type {
  CarryoverChannel,
  CarryoverPlanResult,
  UnreadCapability,
} from "./unread";

/** Each request is retried this many times before the move waits for the
 * next trigger to try again. */
const ATTEMPTS = 3;

export type CarryoverSource = Readonly<{
  /** The NIP-RS capability itself, never the relay overlay. */
  base: Pick<UnreadCapability, "sync" | "subscribeSync" | "ensure">;
  /** Channels the viewer is a member of and the sidebar lists. */
  channels(): readonly CarryoverChannel[];
  /** A complete roster read and all channel metadata have committed. */
  confirmed(): boolean;
  /** Channels muted in synced sidebar preferences; undefined until known. */
  muted(): ReadonlySet<string> | undefined;
  /** The viewer's pubkey (used by `activity-binding.ts` live observer). */
  viewer: string;
  /** Single engine-owned carryover planner in `unread.ts`. */
  planCarryover(
    input: Readonly<{
      channels: readonly CarryoverChannel[];
      rows: ActivityState["rows"];
      muted: ReadonlySet<string>;
      onPass?: () => void;
    }>,
  ): Promise<CarryoverPlanResult>;
  /** Signal fired when repair or a thread lookup batch finishes or fails, so
   * carryover waits passively on the engine instead of a polling timer. */
  subscribeEvidence(listener: () => void): () => void;
}>;

/** NIP-RS has fetched and decrypted its state, or confirmed it has none: a
 * fetch has enumerated it (`completeness`). A failed or timed-out fetch is
 * not "none", and neither is `pending` from a local mark made before any
 * fetch landed: keep holding until a fetch succeeds. */
export function nipRsSettled(sync: ReadSyncSnapshot) {
  return sync.capability === "unsupported" || sync.completeness !== "unknown";
}

/** The relay's row for this conversation, if it lists one. */
const conversationRow = (rows: ActivityState["rows"], id: string) =>
  ["channel", "dm", "solo"]
    .map((name) => rows.get(`${name}:${id}`))
    .find((row) => row !== undefined);

const carryUnread = (target: ActivityTarget): ReadIntent => ({
  type: "carry_unread",
  target,
});

const markUnread = (target: ActivityTarget): ReadIntent => ({
  type: "mark_unread",
  target,
});

type MuteIntent = Extract<ReadIntent, { type: "carry_state" | "set_state" }>;
type DueMute = Readonly<{
  intent: MuteIntent;
  entry: PendingMute;
}>;
/** A `MuteSync.request()` answer: the relay's first answer, or
 * `"superseded"` when a later request for the conversation replaced it. */
export type MuteOutcome = IntentOutcome | "superseded";

/** The longest a click waits for the relay before it answers `"unknown"`:
 * saved here, with retries left to `follow()`. */
export const MUTE_CLICK_WAIT_MS = 10_000;
const CARRY_BACKOFF_MS = 2_000;
const CARRY_BACKOFF_MAX_MS = 5 * 60_000;

export function carryBackoff(failures: number, random: () => number) {
  return (
    Math.min(CARRY_BACKOFF_MAX_MS, CARRY_BACKOFF_MS * 2 ** failures) *
    (0.5 + random() / 2)
  );
}

/** Sends carryover intents, re-sending only those whose outcome is unknown on
 * a 200 response, and stopping immediately on any failed HTTP request or
 * `Retry-After` wait so the caller honours backoff and rate limits without
 * replaying already-applied batches. */
async function settle(
  store: ActivityStore,
  intents: readonly ReadIntent[],
  deferred?: { refresh?: () => void },
) {
  let left = intents;
  for (let attempt = 0; attempt < ATTEMPTS && left.length; attempt++) {
    const { outcomes, retryAfterMs, failed } = await store.carry(
      left,
      deferred,
    );
    left = left.filter((_, index) => {
      const outcome = outcomes[index];
      return !outcome || outcome === "unknown";
    });
    if (failed || retryAfterMs > 0)
      return { done: false, remaining: left, retryAfterMs };
  }
  return { done: !left.length, remaining: left, retryAfterMs: 0 };
}

type Flush = "settled" | "unready" | { retryAfterMs: number };

/**
 * Sends sidebar mute changes: `carry_state` for protected one-time imports on
 * relays advertising `buzz-v1-carry-state`, and `set_state` for legacy imports
 * on older relays and all live changes after the baseline. Only changes after
 * the baseline are sent as live writes, so preferences that did not change
 * never undo a mute set on another device. The baseline is the preferences first
 * seen, or once the mutes have moved, the ones saved by the last session, so a
 * change made while the app was closed is sent too. The move adds a
 * pending mute for every sidebar-muted channel the relay does not already show
 * muted.
 *
 * Every unconfirmed change is a `store.pendingMutes` entry, so it survives a
 * restart and is resent. A restored or seeded entry settles against a relay
 * row. An `"unknown"` outcome stays pending until a resend gets a known one or
 * a `since` read that started after the write shows the row at the wanted state.
 */
export class MuteSync {
  private baseline: Set<string> | undefined;
  /** Pending channels that may settle against a relay row, mapped to the
   * `sinceReadStarted` count the row must postdate: -1 for entries restored
   * from storage or seeded by the move, the count at an unknown outcome
   * otherwise (so a stale or overlapping read never confirms it). */
  private readonly check = new Map<string, number>();
  /** Channels in the request being awaited. */
  private readonly inflight = new Set<string>();
  /** Intents reused per channel until settled or reversed, so `"unknown"`
   * retries count once in write health. */
  private readonly intents = new Map<string, MuteIntent>();
  /** Protected imports an advertising relay answered `invalid` (an older
   * replica mid-rollout): left pending for the next session, so they never
   * hold the move, read marks or the live mute retry timer. */
  private readonly deferred = new Set<string>();
  /** The latest `request()` per channel, answered by its first relay answer
   * or, after `MUTE_CLICK_WAIT_MS`, `"unknown"`. */
  private readonly callers = new Map<
    string,
    { state: PendingMute["state"]; answer: (outcome: MuteOutcome) => void }
  >();
  private seeded = false;
  private running = false;
  private failures = 0;
  private waiting: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    private readonly store: ActivityStore,
    readonly muted: () => ReadonlySet<string> | undefined,
    private readonly random: () => number = Math.random,
  ) {
    for (const id of store.pendingMutes.keys()) this.check.set(id, -1);
    this.track();
  }

  hasUnsettled() {
    return this.check.size > 0;
  }

  /** Records each preference change after the baseline as a pending mute, and
   * drops one that reverted before anything was sent. */
  track() {
    const muted = this.muted();
    if (this.closed || !muted) return;
    const { store } = this;
    const hadBaseline = this.baseline !== undefined;
    this.baseline ??= new Set(
      (store.isMutesMoved && store.preferredMutes) || muted,
    );
    const { baseline } = this;
    for (const id of new Set([
      ...muted,
      ...baseline,
      ...store.pendingMutes.keys(),
    ])) {
      if (!isActivityChannelUuid(id)) continue;
      const wanted = muted.has(id) ? "muted" : "default";
      const localChange = muted.has(id) !== baseline.has(id);
      const pending = store.pendingMutes.get(id);
      // Only a local change replaces an import; one unmuted elsewhere drops.
      if (!localChange && pending?.origin === "carry") {
        if (!muted.has(id)) this.settle(id, pending);
        continue;
      }
      const changed =
        localChange ||
        (pending !== undefined &&
          (!store.isMutesMoved || this.check.has(id) || this.inflight.has(id)));
      if (!changed) {
        this.intents.delete(id);
        store.clearPendingMute(id);
        continue;
      }
      if (pending?.state === wanted && pending.origin === "live") continue;
      store.setPendingMute(id, wanted);
      this.intents.delete(id);
      // Changed while the app was closed: whoever changed it may have told the
      // relay too, so its row can settle it.
      if (!hadBaseline) this.check.set(id, this.check.get(id) ?? -1);
      else if (this.inflight.has(id) || this.check.has(id))
        this.check.set(id, Number.POSITIVE_INFINITY);
    }
    store.savePreferredMutes(baseline);
    // A change made elsewhere replaced the state a click is waiting for.
    for (const [id, caller] of this.callers)
      if (store.pendingMutes.get(id)?.state !== caller.state) {
        this.callers.delete(id);
        caller.answer("superseded");
      }
  }

  /** The move: a pending mute for every sidebar-muted channel, settled
   * without a write when the relay row already shows it muted. */
  seed() {
    const muted = this.muted();
    if (this.seeded || !muted) return;
    this.seeded = true;
    this.track();
    const { store } = this;
    if (store.resumeCarryImport()) {
      for (const id of this.check.keys())
        if (!store.pendingMutes.has(id)) this.check.delete(id);
      for (const [id, entry] of store.pendingMutes)
        if (entry.origin === "carry" && !this.check.has(id))
          this.check.set(id, -1);
      return;
    }
    const origin = store.supportsCarryState ? "carry" : "live";
    for (const id of muted) {
      if (!isActivityChannelUuid(id) || store.pendingMutes.has(id)) continue;
      store.setPendingMute(id, "muted", origin);
      this.check.set(id, -1);
    }
    if (origin === "carry") store.saveCarryImport();
  }

  /** Sends `state` for `id` even when the preferences already show it, as
   * they must by now, and answers the relay's first answer, or `"unknown"`
   * (saved here, with retries left to `follow()`) after
   * `MUTE_CLICK_WAIT_MS`. */
  request(id: string, state: PendingMute["state"]) {
    if (this.closed) return Promise.resolve<MuteOutcome>("superseded");
    if (!isActivityChannelUuid(id))
      return Promise.resolve<MuteOutcome>("invalid");
    this.callers.get(id)?.answer("superseded");
    const outcome = new Promise<MuteOutcome>((resolve) => {
      const caller = {
        state,
        answer(outcome: MuteOutcome) {
          clearTimeout(timer);
          resolve(outcome);
        },
      };
      const timer = setTimeout(() => {
        if (this.callers.get(id) !== caller) return;
        this.callers.delete(id);
        resolve("unknown");
      }, MUTE_CLICK_WAIT_MS);
      this.callers.set(id, caller);
    });
    this.store.setPendingMute(id, state);
    // Never settled from a row (an import can show the same state): only a
    // `set_state` answer records the click.
    this.check.set(id, Number.POSITIVE_INFINITY);
    this.follow();
    return outcome;
  }

  private answer(
    id: string,
    state: PendingMute["state"],
    outcome: MuteOutcome,
  ) {
    const caller = this.callers.get(id);
    if (caller?.state !== state) return;
    this.callers.delete(id);
    caller.answer(outcome);
  }

  /** Sends pending mutes until none is left to send or one has no known
   * outcome yet. */
  async flush(): Promise<Flush> {
    const { store } = this;
    for (;;) {
      this.track();
      if (
        this.closed ||
        !this.muted() ||
        !store.isRefreshed ||
        store.relayStatus !== "ready"
      )
        return "unready";
      const batch = this.due();
      if (!batch.length) return "settled";
      for (const { intent } of batch)
        this.inflight.add(intent.target.channelId);
      const result = await store
        .carry(batch.map(({ intent }) => intent))
        .catch(() => ({
          outcomes: [] as readonly IntentOutcome[],
          retryAfterMs: 0,
          sinceReadStarted: store.sinceReadStarted,
        }));
      if (this.closed) {
        this.inflight.clear();
        return "unready";
      }
      this.inflight.clear();
      let lost = false;
      batch.forEach(({ intent, entry }, index) => {
        const id = intent.target.channelId;
        const outcome = result.outcomes[index];
        // Only live writes answer a click; an import never does.
        if (intent.type === "set_state")
          this.answer(id, intent.state, outcome ?? "unknown");
        if (store.pendingMutes.get(id) !== entry) {
          if (!outcome || outcome === "unknown") lost = true;
          return;
        }
        const carryInvalid =
          intent.type === "carry_state" && outcome === "invalid";
        if (outcome && outcome !== "unknown" && !carryInvalid) {
          this.settle(id, entry);
          return;
        }
        this.check.set(id, result.sinceReadStarted);
        if (carryInvalid) this.deferred.add(id);
        else lost = true;
      });
      if (lost) return { retryAfterMs: result.retryAfterMs };
    }
  }

  /** The pending mutes still to send, after settling those a relay row
   * already confirms. */
  private due() {
    const { store } = this;
    const { rows } = store.snapshot();
    const batch: DueMute[] = [];
    for (const [id, entry] of [...store.pendingMutes]) {
      const after = this.check.get(id);
      const row = conversationRow(rows, id);
      if (
        after !== undefined &&
        row &&
        store.sinceReadCompleted > after &&
        row.muted === (entry.state === "muted")
      ) {
        if (entry.origin === "live") this.answer(id, entry.state, "applied");
        this.settle(id, entry);
        continue;
      }
      // Protected imports never downgrade to `set_state`: if this connection
      // does not advertise `buzz-v1-carry-state`, or answered `invalid`, defer
      // only this entry to a later session so other writes and marks proceed.
      if (
        entry.origin === "carry" &&
        (!store.supportsCarryState || this.deferred.has(id))
      )
        continue;
      const type: MuteIntent["type"] =
        entry.origin === "carry" ? "carry_state" : "set_state";
      const previous = this.intents.get(id);
      const intent: MuteIntent =
        previous?.type === type && previous.state === entry.state
          ? previous
          : { type, target: { channelId: id }, state: entry.state };
      this.intents.set(id, intent);
      batch.push({ intent, entry });
    }
    return batch;
  }

  private settle(id: string, entry: PendingMute) {
    this.check.delete(id);
    this.intents.delete(id);
    this.store.clearPendingMute(id, entry);
    // An import is not a sidebar change, so it never moves the baseline.
    if (entry.origin === "carry") return;
    if (!this.baseline) return;
    if (entry.state === "muted") this.baseline.add(id);
    else this.baseline.delete(id);
    this.store.savePreferredMutes(this.baseline);
  }

  /** After the move: records preference changes and sends them. */
  follow = () => {
    this.track();
    if (this.closed || !this.store.isMutesMoved || this.running || this.waiting)
      return;
    this.running = true;
    void this.flush()
      .finally(() => {
        this.running = false;
      })
      .then((result) => {
        if (result === "settled") this.failures = 0;
        else if (typeof result === "object" && !this.closed)
          this.waiting = setTimeout(
            () => {
              this.waiting = undefined;
              this.follow();
            },
            Math.max(
              result.retryAfterMs,
              carryBackoff(this.failures++, this.random),
            ),
          );
      });
  };

  dispose() {
    this.closed = true;
    clearTimeout(this.waiting);
    for (const caller of this.callers.values()) caller.answer("superseded");
    this.callers.clear();
  }
}

/** The sidebar mutes, once the move can run: a read of the relay list has
 * succeeded this session, NIP-RS has settled and the mutes are known. */
function readyMutes(
  source: CarryoverSource,
  store: ActivityStore,
  mutes: MuteSync,
) {
  if (store.relayStatus !== "ready" || !store.isRefreshed) return;
  if (!nipRsSettled(source.base.sync())) return;
  store.setNipRsSettled(true);
  return mutes.muted();
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string> | undefined) =>
  !!b && a.size === b.size && [...a].every((id) => b.has(id));

type MoveOutcome = { kind: "done" } | { kind: "retry"; retryAfterMs: number };

type PendingMove = {
  /** Successful writes share one refresh across a relay Retry-After pause. */
  refresh?: () => void;
  carries: readonly ReadIntent[] | undefined;
  /** Whole-thread `mark_unread` intents sent after every `carry_unread`
   * settles so hand-marked threads do not expire after 30 days. */
  manualMarks: readonly ReadIntent[] | undefined;
  /** Set once every `carry_unread` settles and only `manualMarks` remain.
   * `mark_unread` closes carryover on the relay, so a later mute change must
   * not rewind to re-planning `carry_unread`. */
  carriesSettled: boolean;
  /** The muted set the pending `carries` were planned with. */
  plannedMuted: ReadonlySet<string>;
  /** Scopes (`channelId/rootId`) carried as unread by this move, passed to
   * `store.settleCarryover()` so held `mark_through` intents queued before the
   * carry was computed never undo a carried unread. */
  carriedScopes: Set<string>;
  /** `store.heldCursor` when the final plan pass pinned its read state, so
   * `settleCarryover` drops the `mark_through`s that plan already reflects on
   * carried scopes while keeping reads made afterwards. */
  heldCursor: number;
};

function flushRefresh(pending: PendingMove) {
  const refresh = pending.refresh;
  delete pending.refresh;
  refresh?.();
}

async function finishCarryover(
  store: ActivityStore,
  pending: PendingMove,
  isClosed: () => boolean,
): Promise<MoveOutcome> {
  if (pending.manualMarks?.length) {
    const res = await settle(store, pending.manualMarks, pending);
    if (isClosed()) return { kind: "done" };
    if (!res.done) {
      pending.manualMarks = res.remaining;
      return { kind: "retry", retryAfterMs: res.retryAfterMs };
    }
    pending.manualMarks = undefined;
  }
  pending.carriesSettled = false;
  // Start the read before held writes capture the store's read sequence.
  // Otherwise its stale snapshot can suppress their acknowledgements.
  flushRefresh(pending);
  store.settleCarryover(pending.carriedScopes, pending.heldCursor);
  return { kind: "done" };
}

async function move(
  source: CarryoverSource,
  store: ActivityStore,
  mutes: MuteSync,
  pending: PendingMove,
  isClosed: () => boolean,
): Promise<MoveOutcome> {
  await source.base.ensure().catch(() => {});
  if (isClosed() || !readyMutes(source, store, mutes)) return { kind: "done" };
  if (!store.isMutesMoved) {
    mutes.seed();
    const flushed = await mutes.flush();
    if (flushed === "unready") return { kind: "done" };
    if (flushed !== "settled") return { kind: "retry", ...flushed };
    store.settleMutes();
  }
  if (isClosed() || !source.confirmed()) return { kind: "done" };
  if (pending.carriesSettled) return finishCarryover(store, pending, isClosed);
  // The plan read mutes as they were when it started: a mute change since
  // re-runs it (the change itself triggers the next attempt). Carries already
  // applied stay applied; the new plan sends its own.
  const mutesChanged = () => !sameSet(pending.plannedMuted, mutes.muted());
  if (pending.carries && mutesChanged()) {
    pending.carries = undefined;
    pending.manualMarks = undefined;
  }
  let carryBatch = pending.carries;
  if (!carryBatch) {
    const muted = mutes.muted();
    if (!muted) return { kind: "done" };
    let heldCursor = store.heldCursor;
    const plan = await source
      .planCarryover({
        channels: source.channels(),
        rows: store.snapshot().rows,
        muted,
        onPass: () => {
          heldCursor = store.heldCursor;
        },
      })
      .catch(() => ({ kind: "retry" as const }));
    if (isClosed() || plan.kind === "wait") return { kind: "done" };
    if (plan.kind === "retry") return { kind: "retry", retryAfterMs: 0 };
    pending.plannedMuted = muted;
    if (mutesChanged()) return { kind: "done" };
    pending.heldCursor = heldCursor;
    const targets = plan.targets.filter((target) =>
      isValidActivityChannelId(target.channelId),
    );
    const manualThreads = (plan.manualThreads ?? []).filter(
      (target) =>
        isValidActivityChannelId(target.channelId) && Boolean(target.rootId),
    );
    carryBatch = targets.map(carryUnread);
    pending.manualMarks = manualThreads.length
      ? manualThreads.map(markUnread)
      : undefined;
    pending.carriedScopes.clear();
    for (const target of targets)
      pending.carriedScopes.add(`${target.channelId}/${target.rootId ?? ""}`);
    for (const target of manualThreads)
      pending.carriedScopes.add(`${target.channelId}/${target.rootId}`);
  }
  const res = await settle(
    store,
    carryBatch,
    pending.manualMarks || pending.refresh ? pending : undefined,
  );
  if (isClosed()) return { kind: "done" };
  if (mutesChanged()) {
    pending.carries = undefined;
    pending.manualMarks = undefined;
    // Keep a failed POST's backoff; the next attempt plans again.
    return res.done
      ? { kind: "done" }
      : { kind: "retry", retryAfterMs: res.retryAfterMs };
  }
  if (!res.done) {
    pending.carries = res.remaining;
    return { kind: "retry", retryAfterMs: res.retryAfterMs };
  }
  pending.carries = undefined;
  pending.carriesSettled = true;
  return finishCarryover(store, pending, isClosed);
}

/** Runs the one-time NIP-RS carryover once ready: mutes first (`carry_state`
 * when `buzz-v1-carry-state` is advertised, or `set_state` on older relays),
 * then `carry_unread` for every NIP-RS-unread channel and listed thread, then
 * `mark_unread` for manual whole-thread marks once every carry settles,
 * retrying unknowns (honouring `Retry-After`) until every outcome is known,
 * then opening the write hold via `store.settleCarryover()`. */
export function createCarryover(
  source: CarryoverSource,
  store: ActivityStore,
  mutes: MuteSync,
  random: () => number = Math.random,
) {
  let running: Promise<void> | undefined;
  let again = false;
  let failures = 0;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const pending: PendingMove = {
    carries: undefined,
    manualMarks: undefined,
    carriesSettled: false,
    plannedMuted: new Set(),
    carriedScopes: new Set(),
    heldCursor: 0,
  };
  async function attempt() {
    let moved: MoveOutcome;
    let refreshDelay = 0;
    try {
      if (store.isCarried || !readyMutes(source, store, mutes)) return;
      moved = await move(source, store, mutes, pending, () => closed);
      // Keep the refresh for the next attempt. Shared API admission adds
      // one second to Retry-After (activity-api.ts, rateLimitPauseMs).
      if (pending.refresh && moved.kind === "retry" && moved.retryAfterMs > 0)
        refreshDelay = moved.retryAfterMs + 1_000;
    } finally {
      if (!closed && !refreshDelay) flushRefresh(pending);
    }
    if (moved.kind === "done" || closed) {
      failures = 0;
      return;
    }
    waiting = setTimeout(
      () => {
        waiting = undefined;
        void carryover.run();
      },
      Math.max(
        refreshDelay,
        moved.retryAfterMs,
        carryBackoff(failures++, random),
      ),
    );
  }
  const carryover = {
    run() {
      if (closed || waiting) return Promise.resolve();
      if (running) {
        again = true;
        return running;
      }
      running = attempt().finally(() => {
        running = undefined;
        if (!closed && again && !waiting && !store.isCarried) {
          again = false;
          void carryover.run();
        }
      });
      return running;
    },
    dispose() {
      closed = true;
      clearTimeout(waiting);
    },
  };
  return carryover;
}
