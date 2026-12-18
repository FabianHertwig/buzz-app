import { useSyncExternalStore } from "react";

/** The thread the channel page shows beside its feed, so the nav keeps that
 * thread listed and marks it selected. */
let open: Readonly<{ channelId: string; rootId: string }> | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const read = () => open;

export function showNavThread(
  channelId: string | undefined,
  rootId: string | undefined,
) {
  const next = channelId && rootId ? { channelId, rootId } : undefined;
  if (next?.channelId === open?.channelId && next?.rootId === open?.rootId)
    return;
  open = next;
  for (const listener of listeners) listener();
}

/** The root of the thread shown beside this channel's feed, if any. */
export function useShownThread(channelId: string) {
  const shown = useSyncExternalStore(subscribe, read, read);
  return shown?.channelId === channelId ? shown.rootId : undefined;
}
