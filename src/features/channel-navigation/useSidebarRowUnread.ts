import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { UnreadCapability, UnreadSnapshot } from "../relay/unread";

export function useSidebarRowUnread(unread: UnreadCapability, ids: string) {
  const targets = useMemo(
    () =>
      (JSON.parse(ids) as string[]).map((channelId) => ({
        kind: "channel" as const,
        channelId,
      })),
    [ids],
  );
  // One store change can notify every target at once; each notice would make
  // React reread all of them. Notices within a task count as one.
  const subscribe = useCallback(
    (listener: () => void) => {
      let queued = false;
      let live = true;
      const notify = () => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          if (live) listener();
        });
      };
      const stops = targets.map((target) => unread.subscribe(target, notify));
      return () => {
        live = false;
        for (const stop of stops) stop();
      };
    },
    [unread, targets],
  );
  const snapshot = useMemo(() => {
    let previous = new Map<string, UnreadSnapshot>();
    return () => {
      const next = new Map(
        targets.map((target) => [target.channelId, unread.snapshot(target)]),
      );
      if (
        next.size !== previous.size ||
        [...next].some(([id, value]) => previous.get(id) !== value)
      )
        previous = next;
      return previous;
    };
  }, [unread, targets]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
