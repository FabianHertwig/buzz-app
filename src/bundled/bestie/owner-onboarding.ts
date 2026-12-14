import { useCallback, useEffect, useRef, useState } from "react";
import type { OwnerOnboarding } from "../../features/agents/service";
import { wssOrigin } from "../../features/communities/destination";
import type { OwnerWelcome } from "./owner-welcome";

/** The provider's onboarding progress for the owner's Solo claim, read again
 * when the conversation opens, whenever Buzz regains focus, and on request.
 * A claim for another agent or Solo shows none: the provider is the only
 * source, so a second device and a restart agree. */
export function useOwnerOnboarding({
  welcome,
  community,
  agent,
  solo,
}: {
  welcome: OwnerWelcome | undefined;
  community: string | undefined;
  agent: string;
  solo: string | undefined;
}) {
  const [progress, setProgress] = useState<OwnerOnboarding>();
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    if (!welcome || !community || !solo) return undefined;
    const request = ++latest.current;
    const claim = await welcome
      .claim({
        community: wssOrigin(community),
        signal: AbortSignal.timeout(10_000),
      })
      .catch(() => undefined);
    const read =
      claim?.agent === agent && claim.solo === solo
        ? claim.onboarding
        : undefined;
    if (request === latest.current) setProgress(read);
    return read;
  }, [welcome, community, agent, solo]);
  useEffect(() => {
    void refresh();
    const again = () => void refresh();
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    return () => {
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
    };
  }, [refresh]);
  return { progress, refresh };
}
