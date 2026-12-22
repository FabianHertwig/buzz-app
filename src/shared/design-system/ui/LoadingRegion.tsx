import {
  useEffect,
  useState,
  type ReactNode,
  type ComponentProps,
} from "react";
import { bool, node, oneOf, pluginProps, validator } from "../plugin-props";

/** Delay feedback, never content. The caller supplies the stable content geometry. */
export function LoadingRegion({
  pending,
  label,
  children,
  feedback,
  statusVisibility = "visible",
  delayMs = 1000,
}: {
  pending: boolean;
  /** Match the quiet period of an existing loading treatment. */
  delayMs?: number | undefined;
  /** The delayed status. Decorative motion inside it, such as `TypingDots`,
   * must be hidden from assistive technology so only the text is announced. */
  label: ReactNode;
  /** A render function can show inline placeholders on the same delay as status. */
  children: ReactNode | ((showPending: boolean) => ReactNode);
  /** Immediate scoped error/retry; replaces only the reserved feedback slot. */
  feedback?: ReactNode;
  /** Keep delayed announcements without reserving a visible status row. */
  statusVisibility?: "visible" | "screen-reader";
}) {
  const immediate = delayMs <= 0;
  const [announced, setAnnounced] = useState(false);
  useEffect(() => {
    setAnnounced(false);
    if (!pending || immediate) return;
    const timer = setTimeout(() => setAnnounced(true), delayMs);
    return () => clearTimeout(timer);
  }, [pending, delayMs, immediate]);
  const showPending = pending && (immediate || announced);
  const status = (
    <p
      className={
        statusVisibility === "screen-reader"
          ? "sr-only"
          : "buzz-loading-region-status"
      }
      role={showPending ? "status" : undefined}
    >
      {showPending ? label : ""}
    </p>
  );
  return (
    <div data-buzz-ui="" className="buzz-loading-region" aria-busy={pending}>
      {statusVisibility === "screen-reader" && feedback == null ? (
        status
      ) : (
        <div className="buzz-loading-region-feedback">{feedback ?? status}</div>
      )}
      {typeof children === "function" ? children(showPending) : children}
    </div>
  );
}

export const plugin = pluginProps<ComponentProps<typeof LoadingRegion>>()({
  pending: bool.or(false),
  label: node,
  feedback: node,
  statusVisibility: oneOf("visible", "screen-reader").or("visible"),
  // A render function gets only `showPending`.
  children: validator((children) =>
    typeof children === "function"
      ? (showPending: boolean) => children(showPending) as ReactNode
      : (children as ReactNode),
  ),
});
