import { useCallback, useEffect, useState } from "react";
import type { RelaySession } from "../../features/relay/session";
import { forgetWelcomedChat } from "./chat";
import { verifyOwnerSolo } from "./owner-solo";
import type { OwnerWelcome } from "./owner-welcome";
import { setSoloVerdict } from "./solo-verdict";

/** Checks the owner's remembered Solo against the provider's claim and the
 * relay's roster each time Bestie opens it and whenever Buzz regains focus. A
 * Solo that fails is forgotten, so Bestie goes back to the DM; one that cannot
 * be checked stays unverified, with `error` saying so. */
export function useOwnerSoloCheck({
  session,
  scope,
  community,
  agent,
  solo,
  welcome,
}: {
  session: RelaySession;
  scope: string | undefined;
  community: string | undefined;
  agent: string | undefined;
  solo: string | undefined;
  welcome: OwnerWelcome | undefined;
}) {
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string>();
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  useEffect(() => {
    const onFocus = () => setAttempt((value) => value + 1);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  useEffect(() => {
    if (scope && agent && solo) setSoloVerdict(scope, agent, solo, undefined);
  }, [scope, agent, solo]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new attempt is a new check.
  useEffect(() => {
    if (!scope || !agent || !solo) return;
    setError(undefined);
    if (!welcome || !community) {
      setSoloVerdict(scope, agent, solo, "rejected");
      return;
    }
    const controller = new AbortController();
    void verifyOwnerSolo({
      session,
      community,
      agent,
      solo,
      welcome,
      signal: controller.signal,
    }).then(
      (verified) => {
        if (controller.signal.aborted) return;
        setSoloVerdict(scope, agent, solo, verified ? "verified" : "rejected");
        if (!verified) forgetWelcomedChat(scope, agent);
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return;
        setError(
          reason instanceof Error
            ? reason.message
            : "Buzz couldn’t check this conversation.",
        );
      },
    );
    return () => controller.abort();
  }, [session, scope, community, agent, solo, welcome, attempt]);
  return { error, retry };
}
