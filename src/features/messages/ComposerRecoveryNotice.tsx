import { useSyncExternalStore } from "react";
import { WarningCircleIcon } from "../../shared/design-system/icons";
import { Button } from "../../shared/design-system/ui/Button";
import {
  visibilityNeedsRetry,
  type ChannelLifecycleCapability,
} from "../relay/channel-lifecycle";
import type { RelayRecovery } from "../relay/recovery";
import { RECOVERY_NOTICE, useRecovery } from "../relay/RecoveryNotice";
import styles from "./Messages.module.css";

/** The one relay recovery notice: a small line above the composer, where the
 * eyes are while writing, once this community has had trouble connecting for
 * longer than recovery stays quiet. Recovery retries on its own, so it offers
 * no control. A surface with no composer that hides its own failure while
 * recovery retries shows the same line in that place. It is not a live
 * region: `RecoveryAnnouncement` says it once for the community. */
export function ComposerRecoveryNotice({
  recovery,
  floating,
}: {
  recovery: RelayRecovery | undefined;
  /** Over scrolling history, so it needs a surface of its own. */
  floating?: boolean;
}) {
  if (!useRecovery(recovery).shown) return null;
  return (
    <p
      data-recovery-notice=""
      data-floating={floating ? "" : undefined}
      className={`${styles.composerRecovery} text-caption`}
    >
      <WarningCircleIcon
        size={12}
        className="text-warning"
        aria-hidden="true"
      />
      <span className={styles.composerRecoveryText}>{RECOVERY_NOTICE}</span>
    </p>
  );
}

/** The same line for a hidden-conversations failure that recovery does not
 * retry, such as a denial, so it offers Retry. Not a live region either: the
 * sidebar announces it once, however many composers show it. */
export function HiddenConversationsNotice({
  lifecycle,
  focusComposer,
}: {
  lifecycle: ChannelLifecycleCapability;
  focusComposer(): void;
}) {
  const failed = () => visibilityNeedsRetry(lifecycle.snapshot());
  if (!useSyncExternalStore(lifecycle.subscribe, failed, failed)) return null;
  return (
    <div className={`${styles.composerRecovery} text-caption`}>
      <WarningCircleIcon
        size={12}
        className="text-warning"
        aria-hidden="true"
      />
      <span className={styles.composerRecoveryText}>
        Hidden conversations could not be refreshed.
      </span>
      <Button
        variant="link"
        size="inline"
        aria-label="Retry hidden conversations"
        onClick={(event) => {
          // The line leaves while it retries; keep keyboard focus nearby.
          if (event.detail === 0) focusComposer();
          void lifecycle.refreshVisibility();
        }}
      >
        Retry
      </Button>
    </div>
  );
}
