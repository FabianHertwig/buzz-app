import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

const emptyClaimedIds: ReadonlySet<string> = new Set();

type ClaimState = Readonly<{
  scope: string;
  claimedIds: ReadonlySet<string>;
  unclaimedId: string | undefined;
}>;

function emptyState(scope: string): ClaimState {
  return {
    scope,
    claimedIds: emptyClaimedIds,
    unclaimedId: undefined,
  };
}

function sameKeys(
  claimed: ReadonlySet<string>,
  counts: ReadonlyMap<string, number>,
) {
  if (claimed.size !== counts.size) return false;
  for (const id of claimed) if (!counts.has(id)) return false;
  return true;
}

export type ClaimConversation = (
  channelId: string,
) => (options?: { holdEligible?: boolean }) => void;

/**
 * Reference-counted conversation claims derived from mounted sidebar card rows.
 *
 * Multiple claiming rows (across one or more open cards) share union semantics:
 * a channel stays claimed while at least one row holds a claim token. Claims
 * are reconciled once per commit against the last committed set so remounting
 * wrappers or sibling key changes keep the prior state object and active hold
 * untouched. When a single channel becomes net-unclaimed in a commit outside
 * collapse, card failure or plugin removal, it is reported as `unclaimedId` so
 * the sidebar can hold it visible in its built-in card until focus or
 * navigation moves elsewhere.
 */
export function useSidebarCardClaims(scope: string) {
  const [state, setState] = useState<ClaimState>(() => emptyState(scope));
  const tracker = useRef({
    scope,
    counts: new Map<string, number>(),
    tokens: new Map<symbol, string>(),
    pendingHoldEligible: new Set<string>(),
    dirty: false,
    microtaskScheduled: false,
    mounted: true,
    committed: emptyState(scope),
  });

  if (tracker.current.scope !== scope) {
    const reset = emptyState(scope);
    tracker.current.scope = scope;
    tracker.current.counts = new Map();
    tracker.current.tokens = new Map();
    tracker.current.pendingHoldEligible = new Set();
    tracker.current.dirty = false;
    tracker.current.microtaskScheduled = false;
    tracker.current.committed = reset;
  }

  useEffect(() => {
    tracker.current.mounted = true;
    return () => {
      tracker.current.mounted = false;
    };
  }, []);

  const flushClaims = useCallback(() => {
    const current = tracker.current;
    if (!current.mounted || !current.dirty) return;
    current.dirty = false;
    const base =
      current.committed.scope === current.scope
        ? current.committed
        : emptyState(current.scope);
    const holdEligible = current.pendingHoldEligible;
    current.pendingHoldEligible = new Set();

    // Keep the prior state object and any active hold when the final claim set
    // is unchanged across the commit (e.g. wrapper remounts or key changes).
    if (sameKeys(base.claimedIds, current.counts)) return;

    const netRemoved: string[] = [];
    for (const id of base.claimedIds)
      if (!current.counts.has(id)) netRemoved.push(id);

    const holdEligibleRemoved = netRemoved.filter((id) => holdEligible.has(id));
    const claimedIds: ReadonlySet<string> =
      current.counts.size === 0
        ? emptyClaimedIds
        : new Set(current.counts.keys());

    let unclaimedId: string | undefined;
    if (holdEligibleRemoved.length > 0) {
      unclaimedId =
        netRemoved.length === 1 && holdEligibleRemoved.length === 1
          ? holdEligibleRemoved[0]
          : undefined;
    } else if (
      base.unclaimedId !== undefined &&
      !current.counts.has(base.unclaimedId)
    ) {
      unclaimedId = base.unclaimedId;
    } else {
      unclaimedId = undefined;
    }

    const next: ClaimState = {
      scope: current.scope,
      claimedIds,
      unclaimedId,
    };
    current.committed = next;
    setState(next);
  }, []);

  const scheduleFlush = useCallback(() => {
    const current = tracker.current;
    current.dirty = true;
    if (current.microtaskScheduled) return;
    current.microtaskScheduled = true;
    queueMicrotask(() => {
      current.microtaskScheduled = false;
      flushClaims();
    });
  }, [flushClaims]);

  // Reset rendered state when switching community/viewer partition if the new
  // partition has no immediate claims registered in this commit.
  useLayoutEffect(() => {
    if (tracker.current.counts.size > 0) return;
    const reset = emptyState(scope);
    tracker.current.committed = reset;
    setState((prev) =>
      prev.scope === scope &&
      prev.claimedIds.size === 0 &&
      prev.unclaimedId === undefined
        ? prev
        : reset,
    );
  }, [scope]);

  const claimConversation = useCallback<ClaimConversation>(
    (channelId) => {
      const current = tracker.current;
      const claimScope = current.scope;
      const token = Symbol(channelId);
      current.tokens.set(token, channelId);
      const nextCount = (current.counts.get(channelId) ?? 0) + 1;
      current.counts.set(channelId, nextCount);
      if (nextCount === 1) scheduleFlush();

      let released = false;
      return (options) => {
        if (released) return;
        released = true;
        const activeTracker = tracker.current;
        if (!activeTracker.mounted || activeTracker.scope !== claimScope)
          return;
        const owned = activeTracker.tokens.get(token);
        if (!owned) return;
        activeTracker.tokens.delete(token);
        const remaining = (activeTracker.counts.get(owned) ?? 1) - 1;
        if (remaining > 0) {
          activeTracker.counts.set(owned, remaining);
          return;
        }
        activeTracker.counts.delete(owned);
        if (options?.holdEligible === true)
          activeTracker.pendingHoldEligible.add(owned);
        scheduleFlush();
      };
    },
    [scheduleFlush],
  );

  const clearUnclaimed = useCallback(() => {
    const current = tracker.current;
    if (current.committed.unclaimedId !== undefined)
      current.committed = { ...current.committed, unclaimedId: undefined };
    setState((prev) =>
      prev.unclaimedId === undefined
        ? prev
        : { ...prev, unclaimedId: undefined },
    );
  }, []);

  const current = state.scope === scope ? state : emptyState(scope);
  return {
    claimedChannelIds: current.claimedIds,
    unclaimedId: current.unclaimedId,
    claimConversation,
    flushClaims,
    clearUnclaimed,
  };
}
