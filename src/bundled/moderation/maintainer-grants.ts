// Whether a community's relay accepts maintainer grants, from its public
// NIP-11 document. Shapes the UI only: the relay decides every grant change.
import { useEffect, useSyncExternalStore } from "react";
import { readPublicRelayInfo } from "../../features/communities/community-icon";

const TTL = 5 * 60_000;
type Snapshot = Readonly<{ supported: boolean; nextReadAt: number }>;
const entries = new Map<
  string,
  { snapshot?: Snapshot; read?: Promise<void> }
>();
const listeners = new Set<() => void>();

function load(community: string) {
  const entry = entries.get(community) ?? {};
  entries.set(community, entry);
  if (
    entry.read ||
    (entry.snapshot && performance.now() < entry.snapshot.nextReadAt)
  )
    return;
  entry.read = readPublicRelayInfo(community, AbortSignal.timeout(12_000))
    .then(
      (info) =>
        Array.isArray(info.supported_extensions) &&
        info.supported_extensions.includes("buzz-community-maintainers"),
      () => false,
    )
    .then((supported) => {
      entry.snapshot = { supported, nextReadAt: performance.now() + TTL };
    })
    .finally(() => {
      delete entry.read;
      for (const listener of listeners) listener();
    });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** True only once the relay has said it supports `buzz-community-maintainers`. */
export function useMaintainerGrants(community: string | undefined) {
  const snapshot = useSyncExternalStore(subscribe, () =>
    community ? entries.get(community)?.snapshot : undefined,
  );
  useEffect(() => {
    if (community) load(community);
  }, [community]);
  useEffect(() => {
    if (!community || !snapshot) return;
    const timer = setTimeout(
      () => load(community),
      Math.max(0, Math.ceil(snapshot.nextReadAt - performance.now())),
    );
    return () => clearTimeout(timer);
  }, [community, snapshot]);
  return snapshot?.supported === true;
}
