import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { UnreadCapability, UnreadSnapshot } from "../relay/unread";

/** Subscribes one `listener` to many targets. One store change can notify
 * every target at once; each notice would make React reread all of them.
 * Notices within a task count as one. */
export function subscribeTogether(
  listener: () => void,
  start: (notify: () => void) => readonly (() => void)[],
) {
  let queued = false;
  let live = true;
  const stops = start(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (live) listener();
    });
  });
  return () => {
    live = false;
    for (const stop of stops) stop();
  };
}

export function useSidebarRowUnread(unread: UnreadCapability, ids: string) {
  const targets = useMemo(
    () =>
      (JSON.parse(ids) as string[]).map((channelId) => ({
        kind: "channel" as const,
        channelId,
      })),
    [ids],
  );
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeTogether(listener, (notify) =>
        targets.map((target) => unread.subscribe(target, notify)),
      ),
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
