import { useLayoutEffect, useRef, type ReactNode } from "react";
import styles from "./FadingLabel.module.css";

let sharedLabelObserver: ResizeObserver | undefined;
let sharedLabelObserverCtor: typeof ResizeObserver | undefined;
const pendingLabels = new Set<HTMLSpanElement>();
const observedLabels = new Set<HTMLSpanElement>();
let labelFlushScheduled = false;

function flushLabels(targets: Iterable<HTMLSpanElement>) {
  // Phase 1: read all overflow states before mutating attributes.
  const updates: [HTMLSpanElement, boolean][] = [];
  for (const element of targets) {
    if (!element.isConnected) continue;
    updates.push([element, element.scrollWidth > element.clientWidth]);
  }
  // Phase 2: apply only changed attributes directly on the DOM node so
  // sidebar resizes never trigger React re-renders across every row.
  for (const [element, overflowing] of updates) {
    if (overflowing) {
      if (element.getAttribute("data-overflowing") !== "true") {
        element.setAttribute("data-overflowing", "true");
      }
    } else if (element.hasAttribute("data-overflowing")) {
      element.removeAttribute("data-overflowing");
    }
  }
}

function scheduleLabelFlush(element: HTMLSpanElement) {
  pendingLabels.add(element);
  if (labelFlushScheduled) return;
  labelFlushScheduled = true;
  queueMicrotask(() => {
    labelFlushScheduled = false;
    if (!pendingLabels.size) return;
    const batch = [...pendingLabels];
    pendingLabels.clear();
    flushLabels(batch);
  });
}

function getSharedLabelObserver() {
  if (
    !sharedLabelObserver ||
    sharedLabelObserverCtor !== globalThis.ResizeObserver
  ) {
    sharedLabelObserverCtor = globalThis.ResizeObserver;
    sharedLabelObserver = new ResizeObserver((entries) => {
      if (Array.isArray(entries) && entries.length) {
        const batch: HTMLSpanElement[] = [];
        for (const entry of entries) {
          if (entry.contentRect && entry.contentRect.width === 0) continue;
          batch.push(entry.target as HTMLSpanElement);
        }
        if (batch.length) flushLabels(batch);
      } else if (observedLabels.size) {
        flushLabels(observedLabels);
      }
    });
  }
  return sharedLabelObserver;
}

export function FadingLabel({
  children,
  className,
}: {
  children: ReactNode;
  className?: string | undefined;
}) {
  const label = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = label.current;
    if (!element) return;
    // Queue into the shared microtask batch so mounting 100+ sidebar rows
    // performs one read-then-write layout pass instead of N interleaved thrashes.
    scheduleLabelFlush(element);
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : getSharedLabelObserver();
    observedLabels.add(element);
    observer?.observe(element);
    return () => {
      pendingLabels.delete(element);
      observedLabels.delete(element);
      if (observer) {
        if (typeof observer.unobserve === "function")
          observer.unobserve(element);
        else if (!observedLabels.size) observer.disconnect();
      }
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when label content changes without a per-row MutationObserver.
  useLayoutEffect(() => {
    const element = label.current;
    if (element) scheduleLabelFlush(element);
  }, [children]);
  return (
    <span ref={label} className={`${styles.label} ${className ?? ""}`}>
      {children}
    </span>
  );
}
