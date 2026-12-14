import { useCallback, useSyncExternalStore } from "react";
import type { Presence, PresenceStatus } from "./presence";

export function usePresenceStatus(
  presence: Presence | undefined,
  pubkey: string | undefined,
  profile = false,
): PresenceStatus {
  const subscribe = useCallback(
    (listener: () => void) =>
      presence && pubkey
        ? presence.subscribe(pubkey, listener, profile)
        : () => {},
    [presence, pubkey, profile],
  );
  const snapshot = useCallback(
    (): PresenceStatus =>
      presence && pubkey ? presence.status(pubkey) : "unknown",
    [presence, pubkey],
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
