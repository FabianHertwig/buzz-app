import type { ReactNode, Ref } from "react";
import { rosterRecovering } from "../../features/relay/live-recovery";
import { useRecoveryOwns } from "../../features/relay/RecoveryNotice";
import type { RelaySession } from "../../features/relay/session";
import { LoadStatusIndicator } from "../../shared/LoadStatusIndicator";

type Source =
  | Readonly<{ error?: string | undefined; transient?: true | undefined }>
  | undefined;
/** The roster as an Activity source: its failure is transient while session
 * recovery retries it, as in the sidebar. */
export function useRosterSource(
  session: Pick<RelaySession, "recovery" | "live">,
  error: string | undefined,
): NonNullable<Source> {
  const recovers = useRecoveryOwns(session, (live) =>
    rosterRecovering(live.roster),
  );
  return { error, ...(recovers && { transient: true as const }) };
}
/** Activity's sources in display order: the first failure that needs the
 * person, and whether session recovery is retrying another one. */
export function activityFailure(sources: readonly Source[]) {
  return {
    failure: sources.find((source) => source?.error && !source.transient)
      ?.error,
    // A recovery-owned read in flight has no error yet but is still retrying.
    retrying: sources.some((source) => source?.transient),
  };
}

/** Activity's load state beside its controls, on the page and the preview
 * card: a failure with its reason and Retry, otherwise Reconnecting while
 * activity is stale, or Refresh while it is idle. Content stays in place. */
export function ActivityLoadStatus({
  failure,
  loading,
  loadingStatus,
  stale,
  idle,
  pending,
  buttonRef,
  className,
  onRetry,
  onRefresh,
}: {
  failure: string | undefined;
  loading: boolean;
  /** Shown while activity loads; a failure outranks it. */
  loadingStatus?: ReactNode;
  stale: boolean;
  idle: boolean;
  pending?: boolean | undefined;
  buttonRef?: Ref<HTMLButtonElement> | undefined;
  className?: string | undefined;
  onRetry: () => void;
  onRefresh: () => void;
}) {
  if (failure)
    return (
      <LoadStatusIndicator
        key="failure"
        className={className}
        state="error"
        label="Retry activity"
        reason={failure}
        pending={pending}
        buttonRef={buttonRef}
        onRetry={onRetry}
      />
    );
  if (loading) return loadingStatus ?? null;
  if (!stale && !idle) return null;
  return (
    <LoadStatusIndicator
      key="refresh"
      className={className}
      state={stale ? "reconnecting" : "idle"}
      label="Refresh"
      reason={
        stale
          ? "Reconnecting. Activity refreshes when the connection is back."
          : "Check recent activity"
      }
      pending={pending}
      buttonRef={buttonRef}
      onRetry={onRefresh}
    />
  );
}
