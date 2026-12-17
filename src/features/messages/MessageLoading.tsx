import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import styles from "./Messages.module.css";
import loading from "./MessageLoading.module.css";

const avatar = <span className={`${loading.box} ${loading.avatar}`} />;
const body = (
  <div className={loading.body}>
    <span className={`${loading.box} ${loading.name}`} />
    <span className={`${loading.box} ${loading.text}`} />
    <span className={`${loading.box} ${loading.tail}`} />
  </div>
);

/** Read placeholders share message geometry; announcements retain the quiet
 * delay, for screen readers only. Threads usually open at once, so a thread
 * keeps the waiting area and its announcement but draws no placeholders:
 * a brief flash of them reads as jank. */
export function MessageLoading({
  label = "Loading messages…",
  placeholders = true,
  timeline = false,
}: {
  label?: string;
  placeholders?: boolean;
  /** Stands in for a channel timeline: the waiting area takes the timeline's
   * horizontal frame and the placeholders are timeline rows, so they sit
   * where its messages will. Elsewhere the surrounding reader sets the
   * placeholders' width and they keep their own simple rows. */
  timeline?: boolean;
}) {
  return (
    <div
      className={
        timeline
          ? `${styles.threadLoading} ${styles.timelineWaiting}`
          : styles.threadLoading
      }
      data-message-waiting=""
    >
      <LoadingRegion pending label={label} statusVisibility="screen-reader">
        {placeholders && (
          <div
            className={
              timeline
                ? `${loading.messages} ${loading.timeline}`
                : loading.messages
            }
            aria-hidden="true"
            data-message-loading=""
          >
            {[0, 1, 2].map((row) =>
              timeline ? (
                // A timeline row by class and layout, so every rule that
                // places the loaded rows places these too. They carry no
                // message id, which is what marks a row as a message.
                <div
                  key={row}
                  className={styles.message}
                  data-layout="timeline"
                >
                  <span className={styles.messageGutter}>{avatar}</span>
                  {body}
                </div>
              ) : (
                <div key={row} className={loading.row}>
                  {avatar}
                  {body}
                </div>
              ),
            )}
          </div>
        )}
      </LoadingRegion>
    </div>
  );
}
