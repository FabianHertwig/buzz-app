import styles from "./OutsideMentions.module.css";

/**
 * Above a chat's composer while no agent is tagged to answer: sending is still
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
          No agent will reply. Type @ to tag one.
        </span>
      </div>
    </div>
  );
}
