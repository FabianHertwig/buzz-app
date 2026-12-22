import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { writeClipboardText } from "../../shared/clipboard";
import { useClockFormat } from "../../shared/clock-preference";
import { CopyLabel, useCopyFeedback } from "../../shared/CopyFeedback";
import { formatFullTimestamp, formatTime } from "../../shared/datetime";
import {
  CaretRightIcon,
  CopyIcon,
} from "../../shared/design-system/icons/index";
import { Button } from "../../shared/design-system/ui/Button";
import styles from "./ActivityTranscript.module.css";

/** Zero, non-finite and out-of-range times are unknown: show nothing rather
 * than 1970 or a formatter throw. */
export const known = (at: number) =>
  !!at && !Number.isNaN(new Date(at).getTime());
export const time = (at: number) => formatTime(at / 1000);

export function duration(ms: number) {
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return secs ? `${mins}m ${secs}s` : `${mins}m`;
}

export function Caret() {
  return (
    <CaretRightIcon size={14} className={styles.caret} aria-hidden="true" />
  );
}

export function Stamp({
  at,
  className,
}: {
  at: number;
  className?: string | undefined;
}) {
  useClockFormat();
  if (!known(at)) return null;
  return (
    <time
      className={className}
      dateTime={new Date(at).toISOString()}
      title={formatFullTimestamp(at / 1000)}
    >
      {time(at)}
    </time>
  );
}

export function DiffCounts({
  added,
  removed,
}: {
  added: number;
  removed: number;
}) {
  if (added <= 0 && removed <= 0) return null;
  return (
    <span className={`text-caption ${styles.diffCounts}`}>
      {added > 0 && <span className={styles.diffAdded}>+{added}</span>}
      {removed > 0 && <span className={styles.diffRemoved}>-{removed}</span>}
    </span>
  );
}

export function CopyTextButton({
  text,
  label = "Copy",
}: {
  text: string;
  label?: string;
}) {
  const feedback = useCopyFeedback({ reportsRefusal: true });
  return (
    <>
      <Button
        size="xs"
        variant="outline-subtle"
        aria-label={label}
        focusableWhenDisabled
        disabled={feedback.pending}
        onClick={(event) => {
          event.stopPropagation();
          void feedback.copy(() => writeClipboardText(text));
        }}
      >
        <CopyLabel
          label={label}
          icon={<CopyIcon size={12} aria-hidden="true" />}
          copied={feedback.copied}
          failed={feedback.failed}
        />
      </Button>
      {feedback.status}
    </>
  );
}

export function CodePanel({
  title,
  copyText,
  copyLabel,
  children,
}: {
  title: ReactNode;
  copyText?: string | undefined;
  copyLabel?: string | undefined;
  children: ReactNode;
}) {
  return (
    <section className={styles.codePanel}>
      <div className={`text-caption ${styles.codePanelHead}`}>
        <span>{title}</span>
        {copyText !== undefined && (
          <CopyTextButton text={copyText} label={copyLabel ?? "Copy"} />
        )}
      </div>
      {children}
    </section>
  );
}

/** What a tool left without a result shows once its turn is over; undefined
 * while it may still be running. */
export const NoResultLabel = createContext<string | undefined>(undefined);

/** The reader's last choice to show or fold every reply and person's prompt;
 * each choice is a new object. */
export const RepliesShown = createContext<{ open: boolean } | undefined>(
  undefined,
);

/** Single native disclosure primitive shared by clusters, thoughts, tools,
 * plans, prompts, answers, quiet turns, and raw JSON. Owns its DOM open state
 * once mounted, mounts children lazily on first open, and unmounts them when
 * closed only when `unmountOnClose` is set (used by work clusters and quiet
 * turns so collapsed groups pay zero render cost on live updates). */
export function Disclosure({
  entryId,
  dataType,
  dataStatus,
  className,
  summaryClassName,
  bodyClassName,
  summary,
  collapsible = true,
  keepOpenOnCollapse = false,
  initialOpen = false,
  forceOpen = false,
  unmountOnClose = false,
  isReply = false,
  onOpenChange,
  children,
}: {
  entryId?: string | undefined;
  dataType?: string | undefined;
  dataStatus?: string | undefined;
  className?: string | undefined;
  summaryClassName?: string | undefined;
  bodyClassName?: string | undefined;
  summary: ReactNode | ((open: boolean) => ReactNode);
  /** When false, stays open with a hidden summary so child DOM nodes keep identity across live folding. */
  collapsible?: boolean;
  /** Evaluated when transitioning from flat (`collapsible: false`) to collapsible (`collapsible: true`). */
  keepOpenOnCollapse?: boolean;
  initialOpen?: boolean;
  /** Rising edge only: opens the disclosure without closing it when cleared. */
  forceOpen?: boolean;
  /** Unmount children whenever closed (used by work clusters and quiet turns). */
  unmountOnClose?: boolean;
  /** Opens and folds with `RepliesShown`. */
  isReply?: boolean;
  onOpenChange?: ((open: boolean) => void) | undefined;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const replies = useContext(RepliesShown);
  const [startOpen] = useState(
    !collapsible || initialOpen || (isReply && replies?.open === true),
  );
  const [isOpen, setIsOpen] = useState(startOpen || forceOpen);
  const [visited, setVisited] = useState(startOpen || forceOpen);
  const [wasForced, setWasForced] = useState(forceOpen);
  const [lastReplies, setLastReplies] = useState(replies);
  const appliedReplies = useRef(replies);
  const prevCollapsible = useRef(collapsible);
  const keepOpenRef = useRef(keepOpenOnCollapse);
  keepOpenRef.current = keepOpenOnCollapse;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  if (replies !== lastReplies) {
    setLastReplies(replies);
    if (isReply && replies) {
      setIsOpen(replies.open);
      if (replies.open) setVisited(true);
    }
  }
  if (forceOpen !== wasForced) setWasForced(forceOpen);
  const opens = (forceOpen && !wasForced) || !collapsible;
  if (opens && !isOpen) setIsOpen(true);
  if (opens && !visited) setVisited(true);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) {
      prevCollapsible.current = collapsible;
      return;
    }
    if (!prevCollapsible.current && collapsible) {
      const hasFocus =
        document.activeElement instanceof Node &&
        el.contains(document.activeElement);
      const sel = window.getSelection();
      const hasSelection =
        Boolean(sel && !sel.isCollapsed) &&
        Boolean(
          (sel?.anchorNode && el.contains(sel.anchorNode)) ||
            (sel?.focusNode && el.contains(sel.focusNode)),
        );
      const keepOpen = hasFocus || hasSelection || keepOpenRef.current;
      el.open = keepOpen;
      setIsOpen(keepOpen);
      if (keepOpen) setVisited(true);
      onOpenChangeRef.current?.(keepOpen);
    } else if (prevCollapsible.current && !collapsible) {
      el.open = true;
      setIsOpen(true);
      setVisited(true);
    }
    prevCollapsible.current = collapsible;
  }, [collapsible]);

  useLayoutEffect(() => {
    if (appliedReplies.current === replies) return;
    appliedReplies.current = replies;
    if (isReply && replies && ref.current) ref.current.open = replies.open;
  }, [isReply, replies]);

  useLayoutEffect(() => {
    if (forceOpen && ref.current && !ref.current.open) {
      ref.current.open = true;
      setIsOpen(true);
      setVisited(true);
    }
  }, [forceOpen]);

  const showChildren = unmountOnClose ? isOpen : visited;

  return (
    <details
      ref={ref}
      className={
        className ? `${styles.disclosure} ${className}` : styles.disclosure
      }
      data-type={dataType}
      data-entry={entryId}
      data-status={dataStatus}
      data-reply={isReply || undefined}
      open={startOpen || undefined}
      onToggle={(event) => {
        if (!collapsible) return;
        const nextOpen = event.currentTarget.open;
        setIsOpen(nextOpen);
        if (nextOpen) setVisited(true);
        onOpenChange?.(nextOpen);
      }}
    >
      <summary
        className={summaryClassName}
        aria-hidden={collapsible ? undefined : true}
        tabIndex={collapsible ? undefined : -1}
      >
        {typeof summary === "function" ? summary(isOpen) : summary}
      </summary>
      {showChildren &&
        children &&
        (bodyClassName ? (
          <div className={bodyClassName}>{children}</div>
        ) : (
          children
        ))}
    </details>
  );
}
