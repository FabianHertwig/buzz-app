import { useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { isSignInRefusal, type RelayRecovery } from "./recovery";
import type { RelaySession } from "./session";
import { headReadPending } from "./live-recovery";

const NONE = Object.freeze({
  recovering: false,
  attempt: 0,
  shown: false,
  reauthorized: 0,
});
const subscribeNone = () => () => {};
const snapshotNone = () => NONE;

/** Recovery state for one surface. `shown` is true while the notice is
 * visible; `recovering` is true from the first failure, including the
 * quiet RECOVERY_NOTICE_DELAY_MS before the notice appears. */
export function useRecovery(recovery: RelayRecovery | undefined) {
  const state = useSyncExternalStore(
    recovery?.subscribe ?? subscribeNone,
    recovery?.snapshot ?? snapshotNone,
    recovery?.snapshot ?? snapshotNone,
  );
  return {
    recovering: !!recovery && state.recovering,
    // Stay hidden for a failure that recovery fixes before the notice delay.
    shown: !!recovery && state.shown,
  };
}

/** Retries a finite read that recovery does not own once credentials change
 * (federated sign-in). Call `begin()` as each read starts and pass its failure
 * to the function it returns. Only a missing-sign-in refusal of a read sent
 * before the change retries, once; any other failure, or a read begun after
 * the change, stays put. Reads only: never a mutation or a user's action. */
export function useReauthorizedRetry(
  recovery: RelayRecovery | undefined,
  retry: () => void,
) {
  const latest = useRef({ recovery, retry });
  latest.current = { recovery, retry };
  /** The credential generation of the read now refused for missing sign-in. */
  const refused = useRef<number>(undefined);
  const generation = () =>
    latest.current.recovery?.snapshot().reauthorized ?? 0;
  const settle = useRef(() => {});
  settle.current = () => {
    if (refused.current === undefined || refused.current >= generation())
      return;
    refused.current = undefined;
    latest.current.retry();
  };
  useEffect(() => {
    if (!recovery) return;
    let live = true;
    const stop = recovery.subscribe(() => {
      if (live) settle.current();
    });
    return () => {
      live = false;
      refused.current = undefined;
      stop();
    };
  }, [recovery]);
  return useRef({
    begin() {
      refused.current = undefined;
      const sent = generation();
      return (error: unknown) => {
        if (!isSignInRefusal(error)) return;
        refused.current = sent;
        settle.current();
      };
    },
  }).current;
}

/** True while recovery retries this surface's own read, from its first
 * failure and through the quiet delay before the notice. The surface then
 * hides its own copy of the failure; the notice is the one report. `owns`
 * picks the read from the live view (rosterRecovering, headRecovering). A
 * failure recovery does not retry, such as a denial, stays visible even while
 * another source recovers. */
export function useRecoveryOwns(
  session: Pick<RelaySession, "recovery" | "live">,
  owns: (live: ReturnType<RelaySession["live"]["snapshot"]>) => boolean,
) {
  const { recovering } = useRecovery(session.recovery);
  const read = () => owns(session.live.snapshot());
  const owned = useSyncExternalStore(session.live.subscribe, read, read);
  return recovering && owned;
}

/** headReadPending for one channel, as live state. */
export function useHeadReadPending(
  live: RelaySession["live"] | undefined,
  channelId: string,
) {
  const read = () => headReadPending(live, channelId);
  return useSyncExternalStore(live?.subscribe ?? subscribeNone, read, read);
}

export const RECOVERY_NOTICE =
  "Buzz is having trouble connecting. Retrying automatically.";

/** Says the recovery notice once to assistive technology, however many
 * places show its line. Mounted before the trouble so that it is announced,
 * and in the body, so a closed sidebar that hides its owner does not hide it.
 * `detail` says first what on this device may need attention meanwhile. */
export function RecoveryAnnouncement({
  recovery,
  detail,
}: {
  recovery: RelayRecovery | undefined;
  detail?: string | undefined;
}) {
  const { shown } = useRecovery(recovery);
  return createPortal(
    <span role="status" className="sr-only">
      {shown && (detail ? `${detail} ${RECOVERY_NOTICE}` : RECOVERY_NOTICE)}
    </span>,
    document.body,
  );
}
