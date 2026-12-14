import { AtIcon } from "../../shared/design-system/icons";
import styles from "./OutsideMentions.module.css";

/**
 * Above a new chat's composer while its draft tags nobody: sending is still
 * allowed, so this only says what will happen and how to change it. Nothing
 * to decide, so no control.
 */
export function NoRecipientNotice() {
  return (
    <div
      role="status"
      className={`${styles.strip} text-body-sm`}
      data-no-recipient-notice=""
    >
      <div className={styles.row}>
        <span className={styles.icon} aria-hidden="true">
          <AtIcon size={16} />
        </span>
        <span className={styles.text}>
          No one's tagged, so no one will reply. Type @ to include an agent or
          person.
        </span>
      </div>
    </div>
  );
}
