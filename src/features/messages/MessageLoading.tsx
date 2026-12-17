import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import styles from "./Messages.module.css";
import loading from "./MessageLoading.module.css";

/** Read placeholders are built from the message row's own rules, so they
 * share its geometry; announcements retain the quiet delay, for screen
 * readers only. Threads usually open at once, so a thread keeps the waiting
 * area and its announcement but draws no placeholders: a brief flash of them
 * reads as jank. */
export function MessageLoading({
  label = "Loading messages…",
  placeholders = true,
  timeline = false,
}: {
  label?: string;
  placeholders?: boolean;
  /** Stands in for a channel timeline, so it takes the timeline's horizontal
   * frame. Elsewhere the surrounding reader sets the placeholders' width. */
  timeline?: boolean;
}) {
  return (
    <div
      className={
        timeline
          ? `${styles.threadLoading} ${styles.timelineLoading}`
          : styles.threadLoading
      }
      data-message-waiting=""
    >
      <LoadingRegion pending label={label} statusVisibility="screen-reader">
        {placeholders && (
          <div
            className={loading.messages}
            aria-hidden="true"
            data-message-loading=""
          >
            {[0, 1, 2].map((row) => (
              <div key={row} className={styles.message}>
                <span className={styles.messageGutter}>
                  <span className={`${loading.box} ${loading.avatar}`} />
                </span>
                <div className={loading.body}>
                  <span className={`${loading.box} ${loading.name}`} />
                  <span className={`${loading.box} ${loading.text}`} />
                  <span className={`${loading.box} ${loading.tail}`} />
                </div>
              </div>
            ))}
          </div>
        )}
      </LoadingRegion>
    </div>
  );
}
