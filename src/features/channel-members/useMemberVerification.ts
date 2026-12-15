import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { RelaySession } from "../relay/session";

/** Small rosters already subscribe to every member. Paged rosters need one
 * independent answer so opening a page or searching cannot change the count. */
export function useMemberVerification(
  session: RelaySession,
  memberKey: string,
  paged: boolean,
  generation: number,
) {
  const { profiles } = session;
  const authority = useSyncExternalStore(profiles.subscribe, () =>
    profiles.verifiedAuthority?.(),
  );
  const checked = useSyncExternalStore(profiles.subscribe, () =>
    paged ? undefined : profiles.verifiedEvidence?.()?.checked,
  );
  const snapshot = useSyncExternalStore(profiles.subscribe, () =>
    paged ? undefined : profiles.snapshot(),
  );
  const local = useMemo(() => {
    if (!authority || !memberKey || !snapshot || !checked) return;
    const verified = new Set<string>();
    for (const key of memberKey.split(":")) {
      if (!checked.has(key)) return;
      const head = snapshot.get(key)?.verified;
      if (head?.status === "cached") return;
      if (head) verified.add(key);
    }
    return verified;
  }, [authority, memberKey, checked, snapshot]);

  const request = useMemo(
    () =>
      paged &&
      authority?.verificationSummary &&
      memberKey &&
      session.profileVerification
        ? {
            read: session.profileVerification,
            memberKey,
            authority,
            generation,
          }
        : undefined,
    [paged, authority, memberKey, session, generation],
  );
  const [summary, setSummary] = useState<{
    request: typeof request;
    verified: ReadonlySet<string>;
  }>();
  useEffect(() => {
    setSummary(undefined);
    if (!request) return;
    const controller = new AbortController();
    void request.read(request.memberKey.split(":"), controller.signal).then(
      (verified) => {
        if (verified && !controller.signal.aborted)
          setSummary({ request, verified });
      },
      () => {
        // The roster remains usable without this optional filter.
      },
    );
    return () => controller.abort();
  }, [request]);
  if (!paged) return local;
  return summary?.request === request ? summary?.verified : undefined;
}
