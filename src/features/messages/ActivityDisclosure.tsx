import {
  Children,
  createContext,
  type ReactNode,
  type RefObject,
  type Ref,
} from "react";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { CaretUpIcon } from "../../shared/design-system/icons";
import styles from "./Messages.module.css";

/** Inside an expanded activity group, whether a row shows its send time or
 * repeats the minute of the row above it. */
export const ExpandedActivityGroupContext = createContext<
  false | "time" | "repeat"
>(false);

/** The conversation's existing activity disclosure, shared by history and outcomes. */
export function ActivityDisclosure({
  expanded,
  onToggle,
  label,
  summary,
  icon,
  children,
  actions,
  trigger,
  container,
  interactive = true,
  expandedSummary,
  previewMessageId,
}: {
  expanded: boolean;
  onToggle: () => void;
  label: string;
  summary: ReactNode;
  icon?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  trigger?: RefObject<HTMLButtonElement | null> | undefined;
  container?: Ref<HTMLDivElement> | undefined;
  interactive?: boolean;
  expandedSummary?: ReactNode;
  /** The message the collapsed line stands in for, so a reader at the bottom
   * catches up through it; expanded, that message's own row does. */
  previewMessageId?: string | undefined;
}) {
  return (
    <div
      ref={container}
      className={styles.standaloneActivity}
      data-contained-history=""
    >
      <div
        className={styles.activityGroupHeader}
        data-expanded={expanded || undefined}
        data-preview-message-id={expanded ? undefined : previewMessageId}
      >
        <div
          className={styles.audienceRow}
          data-collapse={expanded || undefined}
        >
          <div className={styles.audienceEntry}>
            <button
              ref={trigger}
              type="button"
              data-buzz-ui=""
              data-activity-summary=""
              className={styles.audienceLine}
              data-collapse={expanded || undefined}
              aria-expanded={expanded}
              aria-label={label}
              tabIndex={interactive ? undefined : -1}
              onClick={(event) => {
                if (!interactive) return;
                event.currentTarget.focus({ preventScroll: true });
                onToggle();
              }}
            >
              {expanded ? (
                <span className={styles.audienceAvatar}>
                  <Avatar
                    alt=""
                    fallback="Collapse"
                    size="fill"
                    shape="squircle"
                    fallbackContent={
                      <CaretUpIcon
                        className={styles.activityDisclosureIcon}
                        aria-hidden="true"
                      />
                    }
                  />
                </span>
              ) : (
                icon
              )}
              <span className={styles.audiencePreviewText}>
                {expanded ? "Collapse" : summary}
              </span>
            </button>
          </div>
        </div>
        {actions && <div hidden={!expanded}>{actions}</div>}
      </div>
      {expanded && (
        <ExpandedActivityGroupContext.Provider value="time">
          <div
            className={styles.containedActivityHistory}
            data-activity-details=""
          >
            {Children.toArray(expandedSummary).length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {expandedSummary}
              </div>
            )}
            {children}
          </div>
        </ExpandedActivityGroupContext.Provider>
      )}
    </div>
  );
}
