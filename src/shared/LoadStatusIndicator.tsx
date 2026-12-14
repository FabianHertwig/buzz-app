import type { Ref } from "react";
import {
  ArrowClockwiseIcon,
  CircleNotchIcon,
  WarningCircleIcon,
} from "./design-system/icons";
import { IconButton } from "./design-system/ui/IconButton";
import styles from "./LoadStatusIndicator.module.css";

export type LoadStatusIndicatorProps = {
  state: "error" | "reconnecting" | "idle";
  /** Accessible button label, such as "Retry thread" or "Refresh". */
  label: string;
  /** Tooltip on hover devices, announced to screen readers, and shown as text
   * on no-hover devices or when `onRetry` is omitted. */
  reason: string;
  pending?: boolean | undefined;
  /** Omit when retrying cannot fix the failure (for example, a deleted target). */
  onRetry?: (() => void) | undefined;
  buttonRef?: Ref<HTMLButtonElement> | undefined;
  className?: string | undefined;
};

/** Compact inline indicator for reconnecting, idle refresh, and terminal load
 * failures. Mirrors Activity's toolbar icon pattern across hover and touch
 * devices without replacing the surrounding content. */
export function LoadStatusIndicator({
  state,
  label,
  reason,
  pending = false,
  onRetry,
  buttonRef,
  className,
}: LoadStatusIndicatorProps) {
  const role =
    state === "error"
      ? "alert"
      : state === "reconnecting"
        ? "status"
        : undefined;
  const icon =
    state === "error" ? (
      <WarningCircleIcon aria-hidden="true" />
    ) : state === "reconnecting" ? (
      <CircleNotchIcon
        aria-hidden="true"
        className="motion-safe:animate-spin"
      />
    ) : (
      <ArrowClockwiseIcon aria-hidden="true" />
    );
  const rootClass = className
    ? `${styles.indicator} ${className}`
    : styles.indicator;
  return (
    <span className={rootClass} {...(role ? { role } : {})}>
      {onRetry ? (
        <>
          {state === "error" ? (
            <span className={`sr-only ${styles.text} text-caption text-subtle`}>
              {reason}
            </span>
          ) : state === "reconnecting" ? (
            <span className="sr-only">{reason}</span>
          ) : null}
          <IconButton
            ref={buttonRef}
            size="xs"
            variant={state === "error" ? "destructive" : "ghost"}
            aria-label={label}
            title={reason}
            loading={pending}
            icon={icon}
            onClick={onRetry}
          />
        </>
      ) : (
        <>
          <span className={styles.icon} aria-hidden="true">
            {state === "error" ? (
              <WarningCircleIcon size={16} aria-hidden="true" />
            ) : (
              icon
            )}
          </span>
          <span className="text-caption text-subtle">{reason}</span>
        </>
      )}
    </span>
  );
}
