import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { RelaySession } from "../../features/relay/session";
import { useRelayMutes } from "../../features/relay/useNeedsYou";

export { activityConversation } from "../../features/relay/inbox";

/** Apply confirmed mutes to Activity without changing shared unread evidence. */
export function useActivityMutes(session: RelaySession) {
  const { sidebarPreferences } = session;
  const relay = useRelayMutes(session);
  const readMutes = useCallback(() => {
    const snapshot = sidebarPreferences.snapshot();
    return snapshot.cached ? undefined : snapshot.data?.muted;
  }, [sidebarPreferences]);
  const muted = useSyncExternalStore(
    sidebarPreferences.subscribe,
    readMutes,
    readMutes,
  );
  const confirmed = relay ?? muted;
  return useMemo(() => new Set(confirmed), [confirmed]);
}
