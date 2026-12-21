import { useCallback, useRef, useSyncExternalStore } from "react";
import type {
  ConversationExtensions,
  MessageAction,
} from "../conversation/contracts";
import type { ChannelMessage } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { continuesMessageGroup } from "./message-grouping";

type Actions = ConversationExtensions["actions"] | undefined;

/** Keep broken optional actions out of both the byline and its grouping decision. */
export function actionMatches(
  action: MessageAction,
  row: ChannelMessage,
  session: RelaySession,
) {
  try {
    return action.matches(row, session);
  } catch {
    return false;
  }
}

/** Follow registry replacements and actions whose matches can change in place. */
export function useActionSubscription(
  registry: Actions,
  changes: { current: number },
  markersOnly = false,
) {
  return useCallback(
    (listener: () => void) => {
      if (!registry) return () => {};
      let stops: (() => void)[] = [];
      const stopActions = () => {
        for (const stop of stops) {
          try {
            stop();
          } catch {
            // Ignore teardown failures from optional actions.
          }
        }
        stops = [];
      };
      const changed = () => {
        changes.current++;
        listener();
      };
      const follow = () => {
        stopActions();
        for (const action of registry.snapshot()) {
          if (!action.subscribe || (markersOnly && !action.marker)) continue;
          try {
            const stop = action.subscribe(changed);
            if (typeof stop === "function") stops.push(stop);
          } catch {
            // A broken optional action leaves the row usable.
          }
        }
      };
      follow();
      const stopRegistry = registry.subscribe(() => {
        follow();
        changed();
      });
      return () => {
        stopRegistry();
        stopActions();
      };
    },
    [registry, changes, markersOnly],
  );
}

/** A shared byline can describe both rows only when the same marker actions match.
 * Compare action identity, not the number of markers. Never mount a plugin to probe it. */
export function useMessageGrouping(registry: Actions, session: RelaySession) {
  const changes = useRef(0);
  const subscribe = useActionSubscription(registry, changes, true);
  useSyncExternalStore(
    subscribe,
    () => changes.current,
    () => 0,
  );
  const markers = registry?.snapshot().filter((action) => action.marker) ?? [];
  if (!markers.length) return continuesMessageGroup;
  // Limit matching to visible, otherwise groupable rows. The comparisons on
  // either side of a row share the result for this render only.
  const cache = new Map<ChannelMessage, MessageAction[]>();
  function matched(row: ChannelMessage) {
    const saved = cache.get(row);
    if (saved) return saved;
    const result = markers.filter((action) =>
      actionMatches(action, row, session),
    );
    cache.set(row, result);
    return result;
  }
  return (previous: ChannelMessage | undefined, current: ChannelMessage) => {
    if (!previous || !continuesMessageGroup(previous, current)) return false;
    const before = matched(previous),
      after = matched(current);
    return (
      before.length === after.length &&
      before.every((action, i) => action === after[i])
    );
  };
}
