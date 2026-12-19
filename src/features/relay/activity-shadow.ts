/**
 * Shadow comparison between NIP-RS local unread state and the relay's
 * `/buzz/v1` activity rows. Outputs counts only (no conversation or message
 * identifiers) to the plugin-facing report, debounced with a 2 s max wait on
 * store/base changes, counting a mismatch only after it persists for 30 s and
 * survives a `since` read.
 */

import { freezeArray } from "../../shared/freeze-array";
import type { ActivityRow } from "./activity-api";
import type { ActivityV1Mode } from "./activity-flag";
import type {
  ActivityHealthSnapshot,
  ActivityState,
  ActivityStatus,
  ActivityStore,
} from "./activity-store";
import {
  rowUnread,
  type ShadowChannelState,
  type ShadowRead,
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

export const SHADOW_MISMATCH_KINDS = [
  "device-mark",
  "muted",
  "quiet-agents",
  "agents-only",
  "opened",
  "channel-read",
  "other-device-read",
  "thread-reply",
  "never-read",
  "pending-write",
  "unexplained",
] as const;

export type ShadowMismatchKind = (typeof SHADOW_MISMATCH_KINDS)[number];

/** Every kind but `unexplained`, in priority order. The last six are how the
 * two sources differ by design:
 * - `agents-only`: a reply for agents lights its thread on the relay, never
 *   in NIP-RS.
 * - `opened`: opening a channel, or reading one message alone, clears its
 *   NIP-RS row; the relay's stays unread until a read through its newest
 *   message.
 * - `channel-read`: reading a channel to its end also reads its threads in
 *   NIP-RS; the relay keeps each thread's own position.
 * - `other-device-read`: read on a device that only writes NIP-RS.
 * - `thread-reply`: NIP-RS also lights the channel row for a thread's reply;
 *   the relay lights only the thread's.
 * - `never-read`: NIP-RS counts a scope with no saved read state as unread,
 *   and the carryover leaves those read on the relay. */
const EXPLANATIONS = [
  "device-mark",
  "pending-write",
  "muted",
  "quiet-agents",
  "agents-only",
  "opened",
  "channel-read",
  "other-device-read",
  "thread-reply",
  "never-read",
] as const satisfies readonly ShadowMismatchKind[];

export type ShadowMismatchCounts = Readonly<Record<ShadowDirection, number>>;
export type ShadowKindCounts = Readonly<Record<ShadowMismatchKind, number>>;

/** Rows left out because NIP-RS on this device cannot decide them. */
export type ShadowSkippedCounts = Readonly<{
  /** Member channels, DMs and solo chats. */
  noEvidence: number;
  /** Threads the relay lists. */
  threads: number;
  /** How many of both the relay has unread: showing the relay's state would
   * light them, though this device shows nothing. */
  unread: number;
}>;

export type ShadowSummary = Readonly<{
  compared: Readonly<Record<ShadowScope, number>>;
  mismatch: Readonly<Record<ShadowScope, ShadowMismatchCounts>>;
  /** The part of `mismatch` whose kind is `unexplained`. */
  unexplained: Readonly<Record<ShadowScope, ShadowMismatchCounts>>;
  skipped: ShadowSkippedCounts;
  kinds: ShadowKindCounts;
}>;

export type ShadowMember = Readonly<{
  id: string;
  kind: "channel" | "dm" | "solo";
  muted: boolean;
  /** Local display name, kept host-side only for developer diagnostics. */
  name?: string;
}>;

export type ShadowCompareContext = Readonly<{
  quietAgents?: (channelId: string, rootId?: string) => boolean;
  otherDeviceRead?: (channelId: string, rootId?: string) => boolean;
  pendingWrite?: (channelId: string, rootId?: string) => boolean;
  hasAnyPendingWrite?: () => boolean;
}>;

/** One mismatch between the two sources. `name` is a local display name, so
 * it stays host-side and never reaches `ShadowReport`. */
export type ShadowMismatch = Readonly<{
  scope: ShadowScope;
  direction: ShadowDirection;
  kind: ShadowMismatchKind;
  channelId?: string;
  rootId?: string;
  name?: string;
}>;

/** Host-only record for the Developer settings panel. */
export type ShadowDiagnosticMismatch = ShadowMismatch &
  Readonly<{ at: number }>;

/** Formats the report and recent mismatches as JSON for pasting into a bug
 * report. Conversation and message identifiers and local names are left out. */
export function formatShadowReportForCopy(
  report: ShadowReport | undefined,
  recent: readonly ShadowDiagnosticMismatch[],
): string {
  return JSON.stringify(
    {
      report: report ?? null,
      recentMismatches: recent.map(({ at, scope, direction, kind }) => ({
        at,
        scope,
        direction,
        kind,
      })),
    },
    null,
    2,
  );
}

export type ShadowBase = Pick<UnreadCapability, "snapshot" | "activity"> &
  Readonly<{
    /** Passive no-fetch, no-refold read returning `undefined` when a channel
     * has no local evidence yet. Preferred over `snapshot`/`activity`. */
    shadowState?: (channelId: string) => ShadowChannelState | undefined;
    /** How NIP-RS came to show a relay row's newest message as read. */
    shadowRead?: (
      channelId: string,
      preview: Readonly<{ id: string; createdAt: number }>,
      rootId?: string,
    ) => ShadowRead;
  }>;
export type ShadowRelayState = Pick<ActivityState, "rows" | "totals">;

export const SHADOW_DEBOUNCE_MS = 2_000;
export const SHADOW_PERSISTENCE_MS = 30_000;
export const SHADOW_RECENT_MAX = 50;

type DiffEntry = ShadowMismatch & Readonly<{ key: string }>;

type Draft<T> = { -readonly [K in keyof T]: Draft<T[K]> };

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

function createListeners() {
  const listeners = new Set<() => void>();
  return {
    add(listener: () => void) {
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
    emit() {
      for (const call of [...listeners]) call();
    },
    clear: () => listeners.clear(),
  };
}

function blankSummary(): Draft<ShadowSummary> {
  const scoped = <T>(make: () => T) =>
    Object.fromEntries(SHADOW_SCOPES.map((scope) => [scope, make()])) as Record<
      ShadowScope,
      T
    >;
  return {
    compared: scoped(() => 0),
    mismatch: scoped(() => ({ relayOnly: 0, nipRsOnly: 0 })),
    unexplained: scoped(() => ({ relayOnly: 0, nipRsOnly: 0 })),
    skipped: { noEvidence: 0, threads: 0, unread: 0 },
    kinds: Object.fromEntries(
      SHADOW_MISMATCH_KINDS.map((kind) => [kind, 0]),
    ) as Record<ShadowMismatchKind, number>,
  };
}

function freezeSummary(summary: Draft<ShadowSummary>): ShadowSummary {
  for (const scope of SHADOW_SCOPES) {
    Object.freeze(summary.mismatch[scope]);
    Object.freeze(summary.unexplained[scope]);
  }
  Object.freeze(summary.compared);
  Object.freeze(summary.mismatch);
  Object.freeze(summary.unexplained);
  Object.freeze(summary.skipped);
  Object.freeze(summary.kinds);
  return Object.freeze(summary);
}

function summarize(
  compared: Readonly<Record<ShadowScope, number>>,
  skipped: ShadowSkippedCounts,
  mismatches: Iterable<ShadowMismatch>,
): ShadowSummary {
  const summary = blankSummary();
  Object.assign(summary.compared, compared);
  Object.assign(summary.skipped, skipped);
  for (const { scope, direction, kind } of mismatches) {
    summary.mismatch[scope][direction]++;
    if (kind === "unexplained") summary.unexplained[scope][direction]++;
    summary.kinds[kind]++;
  }
  return freezeSummary(summary);
}

const EMPTY_SUMMARY = freezeSummary(blankSummary());

export const emptyShadowSummary = (): ShadowSummary => EMPTY_SUMMARY;

export function sumShadowSummaries(
  summaries: Iterable<ShadowSummary>,
): ShadowSummary {
  const total = blankSummary();
  for (const summary of summaries) {
    total.skipped.noEvidence += summary.skipped.noEvidence;
    total.skipped.threads += summary.skipped.threads;
    total.skipped.unread += summary.skipped.unread;
    for (const scope of SHADOW_SCOPES) {
      total.compared[scope] += summary.compared[scope];
      total.mismatch[scope].relayOnly += summary.mismatch[scope].relayOnly;
      total.mismatch[scope].nipRsOnly += summary.mismatch[scope].nipRsOnly;
      total.unexplained[scope].relayOnly +=
        summary.unexplained[scope].relayOnly;
      total.unexplained[scope].nipRsOnly +=
        summary.unexplained[scope].nipRsOnly;
    }
    for (const kind of SHADOW_MISMATCH_KINDS) {
      total.kinds[kind] += summary.kinds[kind];
    }
  }
  return freezeSummary(total);
}

export type ShadowRelayStatus = "unsupported" | ActivityStatus;
export type ShadowCarryoverStatus = "held" | "done";
export type ShadowLatencyStats = Readonly<{
  count: number;
  p50: number;
  p95: number;
}>;

export type ShadowTiming = Readonly<{
  relayReadyMs?: number;
  relayStart?: "fill" | "since";
  nipRsReadyMs?: number;
  relayReadMs: ShadowLatencyStats;
  nipRsCalcMs: ShadowLatencyStats;
  nipRsPublishMs: ShadowLatencyStats;
}>;

/** Readiness: ms from session start until that source has synced and the
 * member list and preferences are loaded. Badges may still wait on carryover. */
export type ShadowTimingSamples = Readonly<{
  relayReadyMs?: number;
  nipRsReadyMs?: number;
  nipRsCalcSamples?: readonly number[];
  nipRsPublishSamples?: readonly number[];
}>;

export type ShadowHealth = Readonly<{
  writes: ActivityHealthSnapshot["writes"];
  reads: ActivityHealthSnapshot["reads"];
  settleMs: ShadowLatencyStats;
  timing: ShadowTiming;
}>;

const ZERO_WRITES: ActivityHealthSnapshot["writes"] = {
  applied: 0,
  blocked: 0,
  invalid: 0,
  unknown: 0,
  held: 0,
  dropped: 0,
};
const ZERO_READS: ActivityHealthSnapshot["reads"] = {
  since: 0,
  fill: 0,
  reset: 0,
  failures: 0,
  retryAfter: 0,
};

function sumCounts<T extends Record<string, number>>(
  zero: T,
  items: readonly T[],
): T {
  const total: Record<string, number> = { ...zero };
  for (const item of items) {
    for (const [key, value] of Object.entries(item)) {
      total[key] = (total[key] ?? 0) + value;
    }
  }
  return total as T;
}

function summarizeLatency(raw: readonly number[]): ShadowLatencyStats {
  const samples = [...raw].sort((a, b) => a - b);
  const percentile = (p: number) =>
    samples[Math.max(0, Math.ceil((p / 100) * samples.length) - 1)] ?? 0;
  return Object.freeze({
    count: samples.length,
    p50: percentile(50),
    p95: percentile(95),
  });
}

export function aggregateShadowHealth(
  snapshots: readonly ActivityHealthSnapshot[],
  timingSamples: readonly ShadowTimingSamples[] = [],
): ShadowHealth {
  const max = (values: (number | undefined)[]) => {
    const known = values.filter((value) => value !== undefined);
    return known.length ? Math.max(...known) : undefined;
  };
  const relayReadyMs = max(timingSamples.map((s) => s.relayReadyMs));
  const nipRsReadyMs = max(timingSamples.map((s) => s.nipRsReadyMs));
  const kinds = snapshots.map((snap) => snap.firstReadyKind);
  const relayStart = kinds.includes("fill")
    ? "fill"
    : kinds.includes("since")
      ? "since"
      : undefined;
  const timing: ShadowTiming = Object.freeze({
    ...(relayReadyMs !== undefined ? { relayReadyMs } : {}),
    ...(relayStart ? { relayStart } : {}),
    ...(nipRsReadyMs !== undefined ? { nipRsReadyMs } : {}),
    relayReadMs: summarizeLatency(
      snapshots.flatMap((snap) => snap.readSamples ?? []),
    ),
    nipRsCalcMs: summarizeLatency(
      timingSamples.flatMap((sample) => sample.nipRsCalcSamples ?? []),
    ),
    nipRsPublishMs: summarizeLatency(
      timingSamples.flatMap((sample) => sample.nipRsPublishSamples ?? []),
    ),
  });
  return Object.freeze({
    writes: Object.freeze(
      sumCounts(
        ZERO_WRITES,
        snapshots.map((snap) => snap.writes),
      ),
    ),
    reads: Object.freeze(
      sumCounts(
        ZERO_READS,
        snapshots.map((snap) => snap.reads),
      ),
    ),
    settleMs: summarizeLatency(
      snapshots.flatMap((snap) => [...snap.settleSamples]),
    ),
    timing,
  });
}

export type ShadowReport = ShadowSummary &
  Readonly<{
    mode: Exclude<ActivityV1Mode, "off">;
    relay: ShadowRelayStatus;
    carryover: ShadowCarryoverStatus;
    health: ShadowHealth;
  }>;

export type ShadowCommunityReport = ShadowReport &
  Readonly<{
    communityOrigin?: string;
  }>;

export type ShadowSessionReport = Readonly<{
  communityOrigin?: string;
  mode: Exclude<ActivityV1Mode, "off">;
  relay: ShadowRelayStatus;
  carryover: ShadowCarryoverStatus;
  summary: ShadowSummary;
  health?: ActivityHealthSnapshot;
  timing?: ShadowTimingSamples;
  recentMismatches?: readonly ShadowDiagnosticMismatch[];
}>;

export type ShadowSessionSource = Readonly<{
  snapshot: () => ShadowSessionReport;
  subscribe: (listener: () => void) => () => void;
}>;

export type ShadowReportRegistry = Readonly<{
  register(source: ShadowSessionSource): () => void;
  snapshot(): ShadowReport | undefined;
  /** Per-community shadow reports grouped by `communityOrigin` (sorted). */
  communities(): readonly ShadowCommunityReport[];
  /** Host-only last 50 confirmed mismatches across sessions with local names. */
  recentMismatches(): readonly ShadowDiagnosticMismatch[];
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

function buildReport(
  entries: readonly ShadowSessionReport[],
  retired: readonly ActivityHealthSnapshot[],
): ShadowReport {
  const supported = entries.filter((entry) => entry.relay !== "unsupported");
  return Object.freeze({
    mode: entries.some((entry) => entry.mode === "on") ? "on" : "shadow",
    relay: RELAY_PRIORITY[
      Math.max(...entries.map((entry) => RELAY_PRIORITY.indexOf(entry.relay)))
    ] as ShadowRelayStatus,
    carryover:
      supported.length > 0 &&
      supported.every((entry) => entry.carryover === "done")
        ? "done"
        : "held",
    ...sumShadowSummaries(entries.map((entry) => entry.summary)),
    health: aggregateShadowHealth(
      [
        ...retired,
        ...entries.flatMap((entry) => (entry.health ? [entry.health] : [])),
      ],
      entries.flatMap((entry) => (entry.timing ? [entry.timing] : [])),
    ),
  });
}

/** Host-side registry aggregating shadow reports across active sessions. */
export function createShadowReportRegistry(): ShadowReportRegistry {
  let closed = false;
  const sources = new Map<ShadowSessionSource, () => void>();
  const listeners = createListeners();
  /** Counters of closed sessions by origin, so totals never go backwards. */
  const retired = new Map<string, ActivityHealthSnapshot>();
  const snapshots = new Map<ShadowSessionSource, ShadowSessionReport>();
  const reports = new Map<string, ShadowCommunityReport>();
  let current: ShadowReport | undefined;
  let currentCommunities: readonly ShadowCommunityReport[] | undefined;
  let recent: readonly ShadowDiagnosticMismatch[] = freezeArray([]);
  let aggregateDirty = false;
  let recentDirty = false;
  let emit: ReturnType<typeof setTimeout> | undefined;

  // Readers build reports, only for changed communities, and hear of changes
  // in a later task, so no write waits on a rebuild.
  const invalidate = (source: ShadowSessionSource) => {
    if (closed) return;
    const previous = snapshots.get(source);
    if (previous) reports.delete(previous.communityOrigin ?? "");
    snapshots.delete(source);
    currentCommunities = undefined;
    aggregateDirty = true;
    recentDirty = true;
    emit ??= setTimeout(() => {
      emit = undefined;
      listeners.emit();
    });
  };

  const entries = () =>
    Array.from(sources.keys(), (source) => {
      let entry = snapshots.get(source);
      if (!entry) {
        entry = source.snapshot();
        snapshots.set(source, entry);
        // A newly registered session may share an existing origin.
        reports.delete(entry.communityOrigin ?? "");
      }
      return entry;
    });

  return {
    register(source) {
      if (closed) return () => {};
      sources.get(source)?.();
      const stop = source.subscribe(() => invalidate(source));
      sources.set(source, stop);
      invalidate(source);
      return () => {
        if (sources.get(source) !== stop) return;
        sources.delete(source);
        stop();
        const { communityOrigin: origin = "", health } = source.snapshot();
        if (!closed && health) {
          // The source may have joined and left between two reads.
          reports.delete(origin);
          const prev = retired.get(origin);
          retired.set(origin, {
            // `writes.held` is a live queue-depth gauge, not a counter.
            writes: sumCounts(ZERO_WRITES, [
              ...(prev ? [prev.writes] : []),
              { ...health.writes, held: 0 },
            ]),
            reads: sumCounts(ZERO_READS, [
              ...(prev ? [prev.reads] : []),
              health.reads,
            ]),
            settleSamples: [],
          });
        }
        invalidate(source);
      };
    },
    snapshot() {
      if (aggregateDirty) {
        const next = sources.size
          ? buildReport(entries(), [...retired.values()])
          : undefined;
        if (!same(current, next)) current = next;
        aggregateDirty = false;
      }
      return current;
    },
    communities() {
      if (currentCommunities) return currentCommunities;
      const grouped = new Map<string, ShadowSessionReport[]>();
      for (const entry of entries()) {
        const origin = entry.communityOrigin ?? "";
        const list = grouped.get(origin);
        if (list) list.push(entry);
        else grouped.set(origin, [entry]);
      }
      const rows = [...grouped]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([origin, group]) => {
          const cached = reports.get(origin);
          if (cached) return cached;
          const prev = retired.get(origin);
          const base = buildReport(group, prev ? [prev] : []);
          const report = origin
            ? Object.freeze({ ...base, communityOrigin: origin })
            : base;
          reports.set(origin, report);
          return report;
        });
      // Shared with bundled plugins: frozen in every build, not freezeArray.
      currentCommunities = Object.freeze(rows);
      return currentCommunities;
    },
    recentMismatches() {
      if (recentDirty) {
        const next = entries()
          .flatMap((entry) => entry.recentMismatches ?? [])
          .sort((a, b) => b.at - a.at)
          .slice(0, SHADOW_RECENT_MAX);
        if (!same(recent, next)) recent = freezeArray(next);
        recentDirty = false;
      }
      return recent;
    },
    subscribe: (listener) => (closed ? () => {} : listeners.add(listener)),
    dispose() {
      if (closed) return;
      closed = true;
      for (const stop of sources.values()) stop();
      sources.clear();
      retired.clear();
      listeners.clear();
      clearTimeout(emit);
      current = undefined;
      snapshots.clear();
      reports.clear();
      currentCommunities = undefined;
      recent = freezeArray([]);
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

type DiffOptions = Readonly<{
  context?: ShadowCompareContext | undefined;
  badgeAllows?: ((channelId: string) => boolean) | undefined;
  cachedLocal?: ReadonlyMap<string, ShadowChannelState | undefined> | undefined;
  badgeReady?: boolean;
}>;

function diffUnread(
  base: ShadowBase,
  relayRows: ShadowRelayState,
  members: readonly ShadowMember[],
  { context, badgeAllows, cachedLocal, badgeReady = true }: DiffOptions = {},
): {
  compared: Record<ShadowScope, number>;
  entries: DiffEntry[];
  skipped: ShadowSkippedCounts;
} {
  const { compared, skipped } = blankSummary();
  const entries: DiffEntry[] = [];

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
  const badgeKinds: Record<ShadowDirection, Set<ShadowMismatchKind>> = {
    relayOnly: new Set(),
    nipRsOnly: new Set(),
  };
  /** A skipped row is unread on the relay, so it may be all the badge shows. */
  let skippedUnread = false;
  const localStates = new Map<string, ShadowChannelState>();
  const inBadge = (channelId: string) => !badgeAllows || badgeAllows(channelId);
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

  /** Records a mismatch as the first of `EXPLANATIONS` that applies, else
   * `unexplained`. `causes` holds what the caller already knows. */
  const flag = (
    member: ShadowMember,
    scope: ShadowScope,
    direction: ShadowDirection,
    causes: Readonly<Partial<Record<ShadowMismatchKind, boolean>>>,
    read: ShadowRead | undefined,
    rootId?: string,
  ) => {
    const id = member.id;
    const applies: Partial<Record<ShadowMismatchKind, boolean | undefined>> = {
      ...causes,
      "pending-write": context?.pendingWrite?.(id, rootId),
      "quiet-agents": context?.quietAgents?.(id, rootId),
      "agents-only": direction === "relayOnly" && read === "agents-only",
      opened: direction === "relayOnly" && read === "seen",
      "channel-read": direction === "relayOnly" && read === "channel-read",
      "other-device-read":
        direction === "relayOnly" &&
        (read === undefined || read === "read") &&
        context?.otherDeviceRead?.(id, rootId),
    };
    const kind =
      EXPLANATIONS.find((explanation) => applies[explanation]) ?? "unexplained";
    if (inBadge(id)) badgeKinds[direction].add(kind);
    entries.push({
      key: rootId ? `${scope}:${id}:${rootId}` : `${scope}:${id}`,
      scope,
      direction,
      kind,
      channelId: id,
      ...(rootId ? { rootId } : {}),
      ...(member.name ? { name: member.name } : {}),
    });
  };

  const skipConversation = (channelId: string) => {
    skipped.noEvidence++;
    const row = conversations.get(channelId);
    if (row?.unread && !row.muted) skipped.unread++;
    if (inBadge(channelId) && relayHasUnreadFor(channelId))
      skippedUnread = true;
  };

  for (const member of members) {
    let snap: ReturnType<ShadowBase["snapshot"]>;
    if (cachedLocal || base.shadowState) {
      const local = cachedLocal
        ? cachedLocal.get(member.id)
        : base.shadowState?.(member.id);
      if (!local) {
        skipConversation(member.id);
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
      skipConversation(member.id);
      continue;
    }
    const localUnread = rowUnread(snap, member.kind === "dm", member.muted);
    const read =
      !localUnread && row?.preview && !row.muted
        ? base.shadowRead?.(member.id, row.preview)
        : undefined;
    if (read === "unknown") {
      skipConversation(member.id);
      continue;
    }
    const rowOrBase = snap.row ?? snap;
    const localAttentionCount = rowOrBase.attentionCount ?? 0;
    const localAttention = localAttentionCount > 0;

    // Compute local state with device-only message marks removed so
    // `device-mark` is attributed only when removing marks resolves the diff.
    const local = localStates.get(member.id);
    const sharedRow = local?.sharedRow;
    const markedCount = Math.max(
      snap.marked?.count ?? 0,
      snap.row?.markedCount ?? 0,
    );
    const markedAttention = snap.marked?.attention ?? 0;
    const observedWithoutMarks = sharedRow
      ? sharedRow.observedCount
      : Math.max(0, (rowOrBase.observedCount ?? 0) - markedCount);
    const attentionWithoutMarks = sharedRow
      ? sharedRow.attentionCount
      : Math.max(0, localAttentionCount - markedAttention);
    const localUnreadWithoutMarks =
      snap.manual !== "none" ||
      (observedWithoutMarks > 0 &&
        (member.kind === "dm" || !member.muted || attentionWithoutMarks > 0));
    const localAttentionWithoutMarks = attentionWithoutMarks > 0;

    if (localUnread && inBadge(member.id)) baseBadgeUnread = true;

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

    const unreadMismatch = relayUnread !== localUnread;
    const attentionMismatch = relayAttention !== localAttention;

    compared[member.kind]++;
    const compareAttention = snap.coverage === "observed";
    if (compareAttention) compared.attention++;

    const muted = member.muted !== !!row?.muted;
    const timeline = snap.manual === "none" ? local?.timelineRow : undefined;
    if (unreadMismatch) {
      flag(
        member,
        member.kind,
        relayUnread ? "relayOnly" : "nipRsOnly",
        {
          "device-mark":
            markedCount > 0 && localUnreadWithoutMarks === relayUnread,
          muted,
          "thread-reply": localUnread && timeline?.observedCount === 0,
          "never-read": localUnread && !!local?.neverRead,
        },
        read,
      );
    }
    if (compareAttention && attentionMismatch) {
      flag(
        member,
        "attention",
        relayAttention ? "relayOnly" : "nipRsOnly",
        {
          "device-mark":
            markedAttention > 0 &&
            localAttentionWithoutMarks === relayAttention,
          muted,
          "thread-reply": localAttention && timeline?.attentionCount === 0,
          "never-read": localAttention && !!local?.neverRead,
        },
        read,
      );
    }
  }

  const skipThread = (row: ActivityRow) => {
    skipped.threads++;
    if (row.unread && !row.muted) skipped.unread++;
  };

  for (const member of members) {
    const relayThreads = relayThreadsByChannel.get(member.id);
    if ((cachedLocal || base.shadowState) && !localStates.has(member.id)) {
      relayThreads?.forEach(skipThread);
      continue;
    }
    const localState = localStates.get(member.id);
    const unknownChannel = localState?.snapshot.coverage === "unknown";
    const localInfo: ShadowChannelState["threads"] = localState
      ? localState.threads
      : new Map(
          (base.activity(member.id).items ?? []).map((item) => [
            item.rootId,
            {
              unread: item.unreadCount > 0 || !!item.marked,
              marked: !!item.marked,
              unmarkedUnread: item.unreadCount > (item.marked ?? 0),
            },
          ]),
        );
    const roots = new Set<string>();
    for (const [rootId, info] of localInfo) {
      if (info.unread) roots.add(rootId);
    }
    for (const [rootId, row] of relayThreads ?? []) {
      if (!unknownChannel) roots.add(rootId);
      else if (!roots.has(rootId)) skipThread(row);
    }
    const parentRow = conversations.get(member.id);
    for (const rootId of roots) {
      const row = relayThreads?.get(rootId);
      const info = localInfo.get(rootId);
      const localThreadUnread = info?.unread ?? false;
      const relayThreadUnread = row ? !row.muted && row.unread : false;
      const read =
        !localThreadUnread && row && base.shadowRead
          ? row.preview
            ? base.shadowRead(member.id, row.preview, rootId)
            : "unknown"
          : undefined;
      if (row && read === "unknown") {
        skipThread(row);
        if (relayThreadUnread && inBadge(member.id)) skippedUnread = true;
        continue;
      }
      compared.thread++;
      if (relayThreadUnread !== localThreadUnread) {
        flag(
          member,
          "thread",
          relayThreadUnread ? "relayOnly" : "nipRsOnly",
          {
            "device-mark":
              Boolean(info?.marked) &&
              !info?.unmarkedUnread &&
              !relayThreadUnread,
            muted: Boolean(row?.muted) || member.muted !== !!parentRow?.muted,
            "never-read": !!info?.neverRead,
          },
          read,
          rootId,
        );
      }
    }
  }

  // Only whether the badge shows is compared: NIP-RS counts unread messages
  // and the relay unread rows, so equal state can give different numbers.
  if (relayRows.totals !== null && badgeReady) {
    const { totals } = relayRows;
    const relayBadgeUnread =
      totals.channel +
        totals.dm +
        totals.solo +
        totals.thread +
        totals.mention >
      0;
    if (baseBadgeUnread || !relayBadgeUnread || !skippedUnread) {
      compared.badge = 1;
      if (relayBadgeUnread !== baseBadgeUnread) {
        const direction = relayBadgeUnread ? "relayOnly" : "nipRsOnly";
        // One source shows nothing unread, so the badge differs for as long
        // as any row does: it is explained only when all of them are.
        const kinds = badgeKinds[direction];
        const kind: ShadowMismatchKind = kinds.has("unexplained")
          ? "unexplained"
          : (EXPLANATIONS.find((explanation) => kinds.has(explanation)) ??
            (context?.hasAnyPendingWrite?.()
              ? "pending-write"
              : "unexplained"));
        entries.push({ key: "badge", scope: "badge", direction, kind });
      }
    }
  }

  return { compared, entries, skipped };
}

/** Pure point-in-time comparison between NIP-RS base unread state and relay
 * `/buzz/v1` activity rows for `members`. Returns counts only, with no IDs. */
export function compareUnread(
  base: ShadowBase,
  relayRows: ShadowRelayState,
  members: readonly ShadowMember[],
  badgeAllows?: (channelId: string) => boolean,
  context?: ShadowCompareContext,
): ShadowSummary {
  const { compared, entries, skipped } = diffUnread(base, relayRows, members, {
    context,
    badgeAllows,
  });
  return summarize(compared, skipped, entries);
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
    | "snapshot"
    | "subscribe"
    | "sinceReadStarted"
    | "sinceReadCompleted"
    | "pendingWriteKeys"
  >;
  members: () => readonly ShadowMember[];
  subscribeMembers: (listener: () => void) => () => void;
  subscribePreferences?: (listener: () => void) => () => void;
  badgeAllows?: (channelId: string) => boolean;
  subscribeBadgeGates?: (listener: () => void) => () => void;
  /** Whether roster, member metadata, and mute preferences are ready to
   * compare the community badge against relay totals. */
  badgeReady?: () => boolean;
  quietAgents?: (channelId: string, rootId?: string) => boolean;
  otherDeviceRead?: (channelId: string, rootId?: string) => boolean;
  now?: () => number;
}>;

export type ShadowComparer = Readonly<{
  snapshot: () => ShadowSummary;
  recentMismatches: () => readonly ShadowDiagnosticMismatch[];
  subscribe: (listener: () => void) => () => void;
  dispose: () => void;
}>;

type TrackedMismatch = {
  mismatch: ShadowMismatch;
  firstSeenAt: number;
  seenAtRead: number;
  confirmed: boolean;
};

/** Debounced (2 s max wait) shadow comparer that counts a mismatch only once
 * it lasts 30 s and survives a `since` read started after it was first seen. */
export function createShadowComparer({
  base,
  store,
  members,
  subscribeMembers,
  subscribePreferences,
  badgeAllows,
  subscribeBadgeGates,
  badgeReady,
  quietAgents,
  otherDeviceRead,
  now = Date.now,
}: ShadowComparerOptions): ShadowComparer {
  let closed = false;
  let summary: ShadowSummary = emptyShadowSummary();
  const pending = new Map<string, TrackedMismatch>();
  let recent: ShadowDiagnosticMismatch[] = [];
  const listeners = createListeners();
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

  const publish = (next: ShadowSummary, recentAdded: boolean) => {
    if (same(summary, next) && !recentAdded) return;
    summary = next;
    listeners.emit();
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
      publish(emptyShadowSummary(), false);
      return;
    }

    const currentMembers = members();
    const pendingKeys = store.pendingWriteKeys();
    const { compared, entries, skipped } = diffUnread(
      base,
      state,
      currentMembers,
      {
        context: {
          pendingWrite: (channelId, rootId) =>
            pendingKeys.has(channelId) ||
            (rootId !== undefined && pendingKeys.has(`${channelId}/${rootId}`)),
          hasAnyPendingWrite: () => pendingKeys.size > 0,
          ...(quietAgents ? { quietAgents } : {}),
          ...(otherDeviceRead ? { otherDeviceRead } : {}),
        },
        badgeAllows,
        cachedLocal: refreshLocalCache(currentMembers),
        badgeReady: badgeReady ? badgeReady() : true,
      },
    );
    const t = now();
    const started = store.sinceReadStarted;
    const completed = store.sinceReadCompleted;

    let recentAdded = false;
    const active = new Set<string>();
    for (const { key, ...mismatch } of entries) {
      active.add(key);
      const existing = pending.get(key);
      if (!existing || existing.mismatch.direction !== mismatch.direction) {
        pending.set(key, {
          mismatch,
          firstSeenAt: t,
          seenAtRead: started,
          confirmed: false,
        });
      } else {
        existing.mismatch = mismatch;
        if (
          !existing.confirmed &&
          t - existing.firstSeenAt >= SHADOW_PERSISTENCE_MS &&
          completed > existing.seenAtRead
        ) {
          existing.confirmed = true;
          recent = [{ at: t, ...mismatch }, ...recent].slice(
            0,
            SHADOW_RECENT_MAX,
          );
          recentAdded = true;
        }
      }
    }
    for (const key of pending.keys()) {
      if (!active.has(key)) pending.delete(key);
    }

    const confirmed: ShadowMismatch[] = [];
    let nextWait: number | undefined;
    for (const tracked of pending.values()) {
      if (tracked.confirmed) {
        confirmed.push(tracked.mismatch);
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

    publish(summarize(compared, skipped, confirmed), recentAdded);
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
    recentMismatches: () => recent,
    subscribe: (listener) => (closed ? () => {} : listeners.add(listener)),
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
      recent = [];
      listeners.clear();
    },
  };
}
