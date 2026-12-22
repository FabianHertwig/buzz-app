import { useCallback, useState } from "react";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import styles from "./Messages.module.css";
import loading from "./MessageLoading.module.css";

const FAST_WINDOW_MS = 120;
const TIMELINE_QUIET_MS = 150;

/** Only a known fast relay earns a quiet period. Keep the earliest deadline
 * across the head and subsequent pages of the same opening. */
export function timelineLoadingAt(
  latencyMs: number | undefined,
  previous?: number,
) {
  const delay =
    latencyMs !== undefined && latencyMs < FAST_WINDOW_MS
      ? TIMELINE_QUIET_MS
      : 0;
  return Math.min(previous ?? Infinity, performance.now() + delay);
}

/** Read placeholders share message geometry; announcements retain the quiet
 * delay, for screen readers only. Threads usually open at once, so a thread
 * keeps the waiting area and its announcement but draws no placeholders:
 * a brief flash of them reads as jank. */
export function MessageLoading({
  label = "Loading messages…",
  placeholders = true,
  timelineAt,
  onShown,
}: {
  label?: string;
  placeholders?: boolean;
  /** The head read and the opening fill share one quiet period. */
  timelineAt?: number;
  /** Keep visible feedback through measurement without starting it there. */
  onShown?: (shown: true) => void;
}) {
  const inTimeline = timelineAt !== undefined;
  const [delayMs] = useState(() =>
    inTimeline ? timelineAt - performance.now() : undefined,
  );
  const mounted = useCallback(
    (node: HTMLDivElement | null) => {
      if (node) onShown?.(true);
    },
    [onShown],
  );
  return (
    <div
      className={inTimeline ? loading.timeline : styles.threadLoading}
      data-message-waiting=""
    >
      <LoadingRegion
        pending
        delayMs={delayMs}
        label={label}
        statusVisibility="screen-reader"
      >
        {(shown) =>
          placeholders &&
          (!inTimeline || shown) && (
            <div
              ref={mounted}
              className={loading.messages}
              aria-hidden="true"
              data-message-loading=""
            >
              {[0, 1, 2].map((row) => (
                <div key={row} className={loading.row}>
                  <span className={`${loading.box} ${loading.avatar}`} />
                  <div className={loading.body}>
                    <span className={`${loading.box} ${loading.name}`} />
                    <span className={`${loading.box} ${loading.text}`} />
                    <span className={`${loading.box} ${loading.tail}`} />
                  </div>
                </div>
              ))}
            </div>
          )
        }
      </LoadingRegion>
    </div>
  );
}
