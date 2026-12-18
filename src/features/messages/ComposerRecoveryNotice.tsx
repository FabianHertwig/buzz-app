import { WarningCircleIcon } from "../../shared/design-system/icons";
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
