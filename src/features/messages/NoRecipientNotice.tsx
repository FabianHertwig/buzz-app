import styles from "./OutsideMentions.module.css";

/**
 * Above a chat's composer while a message would reach no one: sending is still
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
        <span className={styles.text}>
          No one's tagged, so no one will reply. Type @ to tag an agent or
          person.
        </span>
      </div>
    </div>
  );
}
