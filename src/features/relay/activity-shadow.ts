/**
 * Shadow comparison between NIP-RS local unread state and the relay's
 * `/buzz/v1` activity rows. Outputs counts only (no conversation or message
 * identifiers), debounced on store/base changes, counting a mismatch only
 * after it persists for 30 s and survives a `since` read.
 */

import type { ActivityRow } from "./activity-api";
import type { ActivityV1Mode } from "./activity-flag";
import type {
  ActivityState,
  ActivityStatus,
  ActivityStore,
} from "./activity-store";
import {
  rowUnread,
  type ShadowChannelState,
  type UnreadCapability,
} from "./unread";

export const SHADOW_SCOPES = [
  "channel",
  "dm",
  "solo",
  "attention",
  "thread",
  "badge",
] as const;

export type ShadowScope = (typeof SHADOW_SCOPES)[number];
export type ShadowDirection = "relayOnly" | "nipRsOnly";

export type ShadowMismatchCounts = Readonly<Record<ShadowDirection, number>>;

export type ShadowSkippedCounts = Readonly<{
  noEvidence: number;
}>;

export type ShadowSummary = Readonly<{
  compared: Readonly<Record<ShadowScope, number>>;
  mismatch: Readonly<Record<ShadowScope, ShadowMismatchCounts>>;
  skipped: ShadowSkippedCounts;
}>;

export type ShadowMember = Readonly<{
  id: string;
  kind: "channel" | "dm" | "solo";
  muted: boolean;
}>;

export type ShadowBase = Pick<UnreadCapability, "snapshot" | "activity"> &
  Readonly<{
    /** Passive no-fetch, no-refold read returning `undefined` when a channel
     * has no local evidence yet. Preferred over `snapshot`/`activity`. */
    shadowState?: (channelId: string) => ShadowChannelState | undefined;
  }>;
export type ShadowRelayState = Pick<ActivityState, "rows" | "totals">;

export const SHADOW_DEBOUNCE_MS = 2_000;
export const SHADOW_PERSISTENCE_MS = 30_000;

type DiffEntry = Readonly<{
  key: string;
  scope: ShadowScope;
  direction: ShadowDirection;
}>;

type MutableCounts = Record<ShadowScope, number>;
type MutableMismatch = Record<ShadowScope, Record<ShadowDirection, number>>;

function zeroCompared(): MutableCounts {
  return { channel: 0, dm: 0, solo: 0, attention: 0, thread: 0, badge: 0 };
}

function zeroMismatch(): MutableMismatch {
  return {
    channel: { relayOnly: 0, nipRsOnly: 0 },
    dm: { relayOnly: 0, nipRsOnly: 0 },
    solo: { relayOnly: 0, nipRsOnly: 0 },
    attention: { relayOnly: 0, nipRsOnly: 0 },
    thread: { relayOnly: 0, nipRsOnly: 0 },
    badge: { relayOnly: 0, nipRsOnly: 0 },
  };
}

export function freezeShadowSummary(
  compared: Record<ShadowScope, number>,
  mismatch: Record<ShadowScope, Record<ShadowDirection, number>>,
  skipped: ShadowSkippedCounts = { noEvidence: 0 },
): ShadowSummary {
  return Object.freeze({
    compared: Object.freeze({ ...compared }),
    mismatch: Object.freeze({
      channel: Object.freeze({ ...mismatch.channel }),
      dm: Object.freeze({ ...mismatch.dm }),
      solo: Object.freeze({ ...mismatch.solo }),
      attention: Object.freeze({ ...mismatch.attention }),
      thread: Object.freeze({ ...mismatch.thread }),
      badge: Object.freeze({ ...mismatch.badge }),
    }),
    skipped: Object.freeze({ noEvidence: skipped.noEvidence }),
  });
}

const EMPTY_SUMMARY = freezeShadowSummary(zeroCompared(), zeroMismatch(), {
  noEvidence: 0,
});

export const emptyShadowSummary = (): ShadowSummary => EMPTY_SUMMARY;

export function equalShadowSummary(
  a: ShadowSummary,
  b: ShadowSummary,
): boolean {
  if (a.skipped.noEvidence !== b.skipped.noEvidence) return false;
  for (const scope of SHADOW_SCOPES) {
    if (
      a.compared[scope] !== b.compared[scope] ||
      a.mismatch[scope].relayOnly !== b.mismatch[scope].relayOnly ||
      a.mismatch[scope].nipRsOnly !== b.mismatch[scope].nipRsOnly
    )
      return false;
  }
  return true;
}

export function sumShadowSummaries(
  summaries: Iterable<ShadowSummary>,
): ShadowSummary {
  const compared = zeroCompared();
  const mismatch = zeroMismatch();
  let noEvidence = 0;
  for (const summary of summaries) {
    noEvidence += summary.skipped.noEvidence;
    for (const scope of SHADOW_SCOPES) {
      compared[scope] += summary.compared[scope];
      mismatch[scope].relayOnly += summary.mismatch[scope].relayOnly;
      mismatch[scope].nipRsOnly += summary.mismatch[scope].nipRsOnly;
    }
  }
  return freezeShadowSummary(compared, mismatch, { noEvidence });
}

export type ShadowRelayStatus = "unsupported" | ActivityStatus;
export type ShadowCarryoverStatus = "held" | "done";

export type ShadowReport = Readonly<{
  mode: Exclude<ActivityV1Mode, "off">;
  relay: ShadowRelayStatus;
  carryover: ShadowCarryoverStatus;
  compared: ShadowSummary["compared"];
  mismatch: ShadowSummary["mismatch"];
  skipped: ShadowSkippedCounts;
}>;

export type ShadowSessionReport = Readonly<{
  mode: Exclude<ActivityV1Mode, "off">;
  relay: ShadowRelayStatus;
  carryover: ShadowCarryoverStatus;
  summary: ShadowSummary;
}>;

export type ShadowSessionSource = Readonly<{
  snapshot: () => ShadowSessionReport;
  subscribe: (listener: () => void) => () => void;
}>;

export type ShadowReportRegistry = Readonly<{
  register(source: ShadowSessionSource): () => void;
  snapshot(): ShadowReport | undefined;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}>;

const RELAY_PRIORITY: readonly ShadowRelayStatus[] = [
  "unsupported",
  "empty",
  "loading",
  "stale",
  "ready",
];

function equalShadowReport(
  a: ShadowReport | undefined,
  b: ShadowReport | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.mode === b.mode &&
    a.relay === b.relay &&
    a.carryover === b.carryover &&
    equalShadowSummary(a, b)
  );
}

/** Host-side registry aggregating shadow reports across active sessions. */
export function createShadowReportRegistry(): ShadowReportRegistry {
  let closed = false;
  const sources = new Map<ShadowSessionSource, () => void>();
  const listeners = new Set<() => void>();
  let current: ShadowReport | undefined;

  const recompute = () => {
    if (closed) return;
    let next: ShadowReport | undefined;
    if (sources.size > 0) {
      let mode: Exclude<ActivityV1Mode, "off"> = "shadow";
      let relayRank = 0;
      let supportedCount = 0;
      let doneCount = 0;
      const summaries: ShadowSummary[] = [];
      for (const source of sources.keys()) {
        const entry = source.snapshot();
        if (entry.mode === "on") mode = "on";
        const rank = RELAY_PRIORITY.indexOf(entry.relay);
        if (rank > relayRank) relayRank = rank;
        if (entry.relay !== "unsupported") {
          supportedCount++;
          if (entry.carryover === "done") doneCount++;
        }
        summaries.push(entry.summary);
      }
      const summary = sumShadowSummaries(summaries);
      next = Object.freeze({
        mode,
        relay: RELAY_PRIORITY[relayRank] as ShadowRelayStatus,
        carryover:
          supportedCount > 0 && doneCount === supportedCount ? "done" : "held",
        compared: summary.compared,
        mismatch: summary.mismatch,
        skipped: summary.skipped,
      });
    }
    if (equalShadowReport(current, next)) return;
    current = next;
    for (const listener of [...listeners]) listener();
  };

  return {
    register(source) {
      if (closed) return () => {};
      const stop = source.subscribe(recompute);
      sources.set(source, stop);
      recompute();
      return () => {
        const unsubscribe = sources.get(source);
        if (!unsubscribe) return;
        sources.delete(source);
        unsubscribe();
        recompute();
      };
    },
    snapshot: () => current,
    subscribe(listener) {
      if (closed) return () => {};
      const call = () => {
        try {
          listener();
        } catch (error) {
          (globalThis.reportError ?? console.error)(error);
        }
      };
      listeners.add(call);
      return () => void listeners.delete(call);
    },
    dispose() {
      if (closed) return;
      closed = true;
      for (const stop of sources.values()) stop();
      sources.clear();
      listeners.clear();
      current = undefined;
    },
  };
}

export type ShadowBadgeGates = Readonly<{
  allows: (target: {
    version: 1;
    kind: "conversation";
    scope: { viewer: string; communityOrigin: string };
    channelId: string;
  }) => boolean;
  subscribe: (listener: () => void) => () => void;
}>;

function diffUnread(
  base: ShadowBase,
  relayRows: ShadowRelayState,
  members: readonly ShadowMember[],
  badgeAllows?: (channelId: string) => boolean,
  cachedLocal?: ReadonlyMap<string, ShadowChannelState | undefined>,
  badgeReady = true,
): {
  compared: MutableCounts;
  entries: DiffEntry[];
  skipped: ShadowSkippedCounts;
} {
  const compared = zeroCompared();
  const entries: DiffEntry[] = [];
  let noEvidence = 0;

  const conversations = new Map<string, ActivityRow>();
  const relayThreadsByChannel = new Map<string, Map<string, ActivityRow>>();
  for (const row of relayRows.rows.values()) {
    if (row.kind === "thread") {
      let byRoot = relayThreadsByChannel.get(row.channelId);
      if (!byRoot) {
        byRoot = new Map();
        relayThreadsByChannel.set(row.channelId, byRoot);
      }
      byRoot.set(row.id, row);
    } else {
      conversations.set(row.channelId, row);
    }
  }

  let baseBadgeUnread = false;
  let baseBadgeAttention = 0;
  let deferBadge = !badgeReady;
  const localStates = new Map<string, ShadowChannelState>();
  const relayHasUnreadFor = (channelId: string) => {
    const conversation = conversations.get(channelId);
    if (conversation?.unread) return true;
    const hasMentionTotal =
      relayRows.totals !== null && relayRows.totals.mention > 0;
    if (conversation?.muted && hasMentionTotal) return true;
    const threads = relayThreadsByChannel.get(channelId);
    if (!threads) return false;
    for (const row of threads.values()) {
      if (!row.muted && row.unread) return true;
      if (row.muted && hasMentionTotal) return true;
    }
    return false;
  };

  for (const member of members) {
    let snap: ReturnType<ShadowBase["snapshot"]>;
    const includedInBadge = !badgeAllows || badgeAllows(member.id);
    if (cachedLocal || base.shadowState) {
      const local = cachedLocal
        ? cachedLocal.get(member.id)
        : base.shadowState?.(member.id);
      if (!local) {
        noEvidence++;
        if (includedInBadge && relayHasUnreadFor(member.id)) deferBadge = true;
        continue;
      }
      localStates.set(member.id, local);
      snap = local.snapshot;
    } else {
      snap = base.snapshot({ kind: "channel", channelId: member.id });
    }
    const row = conversations.get(member.id);
    // An unknown-coverage channel with only a saved `thread:` mark (manual === "none")
    // has no channel-level evidence yet: skip row/attention comparison, count it
    // under `skipped.noEvidence`, and defer badge comparison when it could affect the badge.
    if (snap.coverage === "unknown" && snap.manual === "none") {
      noEvidence++;
      if (includedInBadge && relayHasUnreadFor(member.id)) deferBadge = true;
      continue;
    }
    const localUnread = rowUnread(snap, member.kind === "dm", member.muted);
    const localAttentionCount = (snap.row ?? snap).attentionCount ?? 0;
    const localAttention = localAttentionCount > 0;

    if (includedInBadge) {
      if (localUnread) baseBadgeUnread = true;
      baseBadgeAttention += localAttentionCount;
    }

    const relayUnread = row ? (row.muted ? localAttention : row.unread) : false;
    const relayAttention =
      member.kind === "dm" || member.kind === "solo"
        ? row
          ? row.muted
            ? localAttention
            : row.unread
          : false
        : row
          ? (row.unread || row.muted) && localAttention
          : false;

    compared[member.kind]++;
    if (relayUnread !== localUnread) {
      entries.push({
        key: `${member.kind}:${member.id}`,
        scope: member.kind,
        direction: relayUnread ? "relayOnly" : "nipRsOnly",
      });
    }

    if (snap.coverage === "observed") {
      compared.attention++;
      if (relayAttention !== localAttention) {
        entries.push({
          key: `attention:${member.id}`,
          scope: "attention",
          direction: relayAttention ? "relayOnly" : "nipRsOnly",
        });
      }
    } else if (includedInBadge && relayHasUnreadFor(member.id)) {
      deferBadge = true;
    }
  }

  for (const member of members) {
    if ((cachedLocal || base.shadowState) && !localStates.has(member.id))
      continue;
    const relayThreads = relayThreadsByChannel.get(member.id);
    const localState = localStates.get(member.id);
    const unknownChannel = localState?.snapshot.coverage === "unknown";
    const localUnreadThreads = localState
      ? new Set(
          [...localState.threads.entries()]
            .filter(([, info]) => info.unread)
            .map(([rootId]) => rootId),
        )
      : new Set(
          (base.activity(member.id).items ?? [])
            .filter((item) => item.unreadCount > 0 || !!item.marked)
            .map((item) => item.rootId),
        );
    const roots = new Set<string>(localUnreadThreads);
    if (relayThreads && !unknownChannel) {
      for (const rootId of relayThreads.keys()) roots.add(rootId);
    }
    for (const rootId of roots) {
      compared.thread++;
      const row = relayThreads?.get(rootId);
      const localThreadUnread = localUnreadThreads.has(rootId);
      const relayThreadUnread = row ? !row.muted && row.unread : false;
      if (relayThreadUnread !== localThreadUnread) {
        entries.push({
          key: `thread:${member.id}:${rootId}`,
          scope: "thread",
          direction: relayThreadUnread ? "relayOnly" : "nipRsOnly",
        });
      }
    }
  }

  if (relayRows.totals !== null && !deferBadge) {
    compared.badge = 1;
    const { totals } = relayRows;
    const relayBadgeAttention =
      totals.dm + totals.solo + totals.thread + totals.mention;
    const relayBadgeUnread = relayBadgeAttention + totals.channel > 0;
    if (
      relayBadgeUnread !== baseBadgeUnread ||
      relayBadgeAttention !== baseBadgeAttention
    ) {
      const direction: ShadowDirection =
        relayBadgeUnread && !baseBadgeUnread
          ? "relayOnly"
          : baseBadgeUnread && !relayBadgeUnread
            ? "nipRsOnly"
            : relayBadgeAttention > baseBadgeAttention
              ? "relayOnly"
              : "nipRsOnly";
      entries.push({ key: "badge", scope: "badge", direction });
    }
  }

  return { compared, entries, skipped: { noEvidence } };
}

/** Pure point-in-time comparison between NIP-RS base unread state and relay
 * `/buzz/v1` activity rows for `members`. Returns counts only, with no IDs. */
export function compareUnread(
  base: ShadowBase,
  relayRows: ShadowRelayState,
  members: readonly ShadowMember[],
  badgeAllows?: (channelId: string) => boolean,
): ShadowSummary {
  const { compared, entries, skipped } = diffUnread(
    base,
    relayRows,
    members,
    badgeAllows,
  );
  const mismatch = zeroMismatch();
  for (const entry of entries) mismatch[entry.scope][entry.direction]++;
  return freezeShadowSummary(compared, mismatch, skipped);
}

export type ShadowComparerOptions = Readonly<{
  base: ShadowBase &
    Partial<Pick<UnreadCapability, "subscribe" | "subscribeActivity">> &
    Readonly<{
      /** Passive O(1) dirty signal; passes affected channel IDs when known so
       * unchanged members are cached instead of re-derived every 2 s. */
      subscribeShadowDirty?: (
        listener: (channelIds?: ReadonlySet<string>) => void,
      ) => () => void;
    }>;
  store: Pick<
    ActivityStore,
    "snapshot" | "subscribe" | "sinceReadStarted" | "sinceReadCompleted"
  >;
  members: () => readonly ShadowMember[];
  subscribeMembers: (listener: () => void) => () => void;
  subscribePreferences?: (listener: () => void) => () => void;
  badgeAllows?: (channelId: string) => boolean;
  subscribeBadgeGates?: (listener: () => void) => () => void;
  /** Whether roster, member metadata, and mute preferences are ready to
   * compare the community badge against relay totals. */
  badgeReady?: () => boolean;
  now?: () => number;
}>;

export type ShadowComparer = Readonly<{
  snapshot: () => ShadowSummary;
  subscribe: (listener: () => void) => () => void;
  dispose: () => void;
}>;

type TrackedMismatch = {
  scope: ShadowScope;
  direction: ShadowDirection;
  firstSeenAt: number;
  seenAtRead: number;
  confirmed: boolean;
};

/** Debounced (2 s) shadow comparer that counts a mismatch only once it lasts
 * 30 s and survives a `since` read started after it was first observed. */
export function createShadowComparer({
  base,
  store,
  members,
  subscribeMembers,
  subscribePreferences,
  badgeAllows,
  subscribeBadgeGates,
  badgeReady,
  now = Date.now,
}: ShadowComparerOptions): ShadowComparer {
  let closed = false;
  let summary: ShadowSummary = emptyShadowSummary();
  const pending = new Map<string, TrackedMismatch>();
  const listeners = new Set<() => void>();
  const channelStops = new Map<string, () => void>();
  const activityStops = new Map<string, () => void>();
  const cachedLocal = new Map<string, ShadowChannelState | undefined>();
  let memberIds = new Set<string>();
  let dirtyChannels: Set<string> | true = true;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;

  const refreshLocalCache = (currentMembers: readonly ShadowMember[]) => {
    if (!base.shadowState) return undefined;
    const activeIds = new Set<string>();
    for (const member of currentMembers) {
      activeIds.add(member.id);
      if (
        dirtyChannels === true ||
        dirtyChannels.has(member.id) ||
        !cachedLocal.has(member.id)
      ) {
        cachedLocal.set(member.id, base.shadowState(member.id));
      }
    }
    for (const id of cachedLocal.keys()) {
      if (!activeIds.has(id)) cachedLocal.delete(id);
    }
    memberIds = activeIds;
    dirtyChannels = new Set();
    return cachedLocal;
  };

  const publish = (next: ShadowSummary) => {
    if (equalShadowSummary(summary, next)) return;
    summary = next;
    for (const listener of [...listeners]) listener();
  };

  const evaluate = () => {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
    if (closed) return;
    const state = store.snapshot();
    if (state.status !== "ready" && state.status !== "stale") {
      pending.clear();
      clearTimeout(persistTimer);
      persistTimer = undefined;
      publish(emptyShadowSummary());
      return;
    }

    const currentMembers = members();
    const localCache = refreshLocalCache(currentMembers);
    const { compared, entries, skipped } = diffUnread(
      base,
      state,
      currentMembers,
      badgeAllows,
      localCache,
      badgeReady ? badgeReady() : true,
    );
    const t = now();
    const started = store.sinceReadStarted;
    const completed = store.sinceReadCompleted;

    const active = new Set<string>();
    for (const entry of entries) {
      active.add(entry.key);
      const existing = pending.get(entry.key);
      if (!existing || existing.direction !== entry.direction) {
        pending.set(entry.key, {
          scope: entry.scope,
          direction: entry.direction,
          firstSeenAt: t,
          seenAtRead: started,
          confirmed: false,
        });
      } else if (
        !existing.confirmed &&
        t - existing.firstSeenAt >= SHADOW_PERSISTENCE_MS &&
        completed > existing.seenAtRead
      ) {
        existing.confirmed = true;
      }
    }
    for (const key of pending.keys()) {
      if (!active.has(key)) pending.delete(key);
    }

    const mismatch = zeroMismatch();
    let nextWait: number | undefined;
    for (const tracked of pending.values()) {
      if (tracked.confirmed) {
        mismatch[tracked.scope][tracked.direction]++;
      } else if (completed > tracked.seenAtRead) {
        const remaining = Math.max(
          1,
          tracked.firstSeenAt + SHADOW_PERSISTENCE_MS - t,
        );
        nextWait =
          nextWait === undefined ? remaining : Math.min(nextWait, remaining);
      }
    }

    clearTimeout(persistTimer);
    persistTimer =
      nextWait !== undefined
        ? setTimeout(() => {
            persistTimer = undefined;
            evaluate();
          }, nextWait)
        : undefined;

    publish(freezeShadowSummary(compared, mismatch, skipped));
  };

  const schedule = () => {
    if (closed || debounceTimer !== undefined) return;
    debounceTimer = setTimeout(evaluate, SHADOW_DEBOUNCE_MS);
  };

  const syncChannels = () => {
    if (closed) return;
    const current = new Set(members().map((member) => member.id));
    for (const id of cachedLocal.keys()) {
      if (!current.has(id)) cachedLocal.delete(id);
    }
    memberIds = current;
    if (base.subscribeShadowDirty) {
      schedule();
      return;
    }
    for (const [id, stop] of channelStops) {
      if (current.has(id)) continue;
      stop();
      channelStops.delete(id);
    }
    for (const [id, stop] of activityStops) {
      if (current.has(id)) continue;
      stop();
      activityStops.delete(id);
    }
    for (const channelId of current) {
      if (!channelStops.has(channelId) && base.subscribe) {
        channelStops.set(
          channelId,
          base.subscribe({ kind: "channel", channelId }, schedule),
        );
      }
      if (!activityStops.has(channelId) && base.subscribeActivity) {
        activityStops.set(
          channelId,
          base.subscribeActivity(channelId, schedule),
        );
      }
    }
    schedule();
  };

  const onDirty = (channelIds?: ReadonlySet<string>) => {
    if (closed) return;
    if (!channelIds) {
      dirtyChannels = true;
      schedule();
      return;
    }
    let relevant = false;
    for (const id of channelIds) {
      if (!memberIds.has(id)) continue;
      relevant = true;
      if (dirtyChannels !== true) dirtyChannels.add(id);
    }
    if (relevant) schedule();
  };

  const stopDirty = base.subscribeShadowDirty?.(onDirty) ?? (() => {});
  const stopStore = store.subscribe(schedule);
  const stopPreferences = subscribePreferences?.(schedule) ?? (() => {});
  const stopBadgeGates = subscribeBadgeGates?.(schedule) ?? (() => {});
  const stopMembers = subscribeMembers(syncChannels);
  syncChannels();

  return {
    snapshot: () => summary,
    subscribe(listener) {
      if (closed) return () => {};
      const call = () => {
        try {
          listener();
        } catch (error) {
          (globalThis.reportError ?? console.error)(error);
        }
      };
      listeners.add(call);
      return () => void listeners.delete(call);
    },
    dispose() {
      if (closed) return;
      closed = true;
      clearTimeout(debounceTimer);
      clearTimeout(persistTimer);
      stopDirty();
      stopStore();
      stopPreferences();
      stopBadgeGates();
      stopMembers();
      for (const stop of channelStops.values()) stop();
      channelStops.clear();
      for (const stop of activityStops.values()) stop();
      activityStops.clear();
      cachedLocal.clear();
      pending.clear();
      listeners.clear();
    },
  };
}
