import styles from "./OutsideMentions.module.css";

/**
 * Above a new chat's composer while no agent is chosen to answer: sending is still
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
          No agent will reply. Choose one, or type @ to add people.
        </span>
      </div>
    </div>
  );
}
