import { useCallback, useSyncExternalStore } from "react";
import { readView, subscribeView, writeView } from "../../shared/view-state";

export type ThreadTitlePresentation = "rows" | "gutter";
const defaultPresentation = "gutter" as const;
const key = (channelId: string) => `thread-titles:${channelId}`;

/** A viewer's device-local channel presentation, using the same identity and
 * community partition as their other view preferences. Older clients ignore it. */
export function useThreadTitlePresentation(scope: string, channelId: string) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeView(scope, listener, key(channelId)),
    [scope, channelId],
  );
  const read = useCallback((): ThreadTitlePresentation => {
    const value = readView<unknown>(scope, key(channelId), defaultPresentation);
    return value === "rows" || value === "gutter" ? value : defaultPresentation;
  }, [scope, channelId]);
  return useSyncExternalStore(subscribe, read, () => defaultPresentation);
}

export function setThreadTitlePresentation(
  scope: string,
  channelId: string,
  value: ThreadTitlePresentation,
) {
  return writeView(scope, key(channelId), value);
}
