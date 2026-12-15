import {
  type CSSProperties,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";
import type { LinkPreviewContent } from "../conversation/contracts";
import { noteClick, resizeByClick, useResized } from "./card-expansion";
import type { RailItem } from "./PreviewRail";
import styles from "./LinkPreviews.module.css";

type Before = Readonly<{ width: string; height: string; focused: boolean }>;

const sizeOf = (slot: RailItem["slot"]) =>
  slot === undefined ? undefined : slot === "small" ? "small" : "large";

const milliseconds = (time: string) =>
  time.endsWith("ms")
    ? Number.parseFloat(time)
    : Number.parseFloat(time) * 1000;

/** Grows or shrinks the card from the size it had to the one its new slot
 * gives it, at the pace the rail publishes for plugins to match. Under reduced
 * motion that pace is zero, so the card just switches. */
function animateResize(box: HTMLElement, from: Before) {
  const style = getComputedStyle(box);
  const duration = milliseconds(
    style.getPropertyValue("--rail-resize-duration").trim(),
  );
  if (!(duration > 0) || typeof box.animate !== "function") return;
  box.animate(
    [
      { width: from.width, height: from.height },
      { width: style.width, height: style.height },
    ],
    {
      duration,
      easing: style.getPropertyValue("--rail-resize-easing").trim() || "ease",
    },
  );
}

/** Keeps focus in a card whose focused control went away as it changed size. */
function keepFocus(box: HTMLElement) {
  const document = box.ownerDocument;
  if (document.activeElement && document.activeElement !== document.body)
    return;
  const control = box.querySelector<HTMLElement>(
    "a[href], button:not([disabled]), iframe, [tabindex]:not([tabindex='-1'])",
  );
  control?.focus({ preventScroll: true });
  if (control && document.activeElement === control) return;
  box.tabIndex = -1;
  box.focus({ preventScroll: true });
}

/** One card's place in a rail. A card that declared two sizes can be switched
 * between them by the viewer where it sits, so it stays mounted and the
 * plugin can carry its content across. */
export function RailCardFrame({
  item,
  scope,
  hidden,
  guard,
  report,
  onResized,
}: {
  item: RailItem;
  /** Where the viewer's switch is remembered; absent where cards keep their
   * starting size. */
  scope: string | undefined;
  hidden: boolean;
  guard(node: HTMLElement | null): () => void;
  report(content: LinkPreviewContent): void;
  onResized(expanded: boolean): void;
}) {
  const { key, kind, slot, alternate } = item;
  const card = scope && alternate ? `${scope}\n${key}` : undefined;
  const switched = useResized(card);
  const shown = switched ? alternate : slot;
  const size = sizeOf(shown);
  const box = useRef<HTMLDivElement | null>(null);
  const before = useRef<Before | undefined>(undefined);
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      box.current = node;
      const release = guard(node);
      return () => {
        box.current = null;
        release();
      };
    },
    [guard],
  );
  const measure = () => {
    const node = box.current;
    if (!node) return;
    const { width, height } = getComputedStyle(node);
    const focused = node.contains(node.ownerDocument.activeElement);
    before.current = { width, height, focused };
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the slot switches; `before` says whether the viewer switched it.
  useLayoutEffect(() => {
    const node = box.current;
    const from = before.current;
    before.current = undefined;
    if (!node || !from) return;
    animateResize(node, from);
    if (from.focused) keepFocus(node);
    onResized(size === "large");
  }, [shown]);
  const resize = card
    ? () => {
        measure();
        if (resizeByClick(card)) return true;
        before.current = undefined;
        return false;
      }
    : undefined;
  const ratio = typeof shown === "object" ? shown.large : undefined;
  return (
    <div
      ref={ref}
      className={shown ? `${styles.card} ${styles.slot}` : styles.card}
      hidden={hidden}
      data-rail-item={key}
      data-link-preview-card={kind === "link" ? key : undefined}
      data-rail-slot={shown && (ratio === undefined ? "small" : "large")}
      style={
        ratio === undefined
          ? undefined
          : ({ "--rail-ratio": ratio } as CSSProperties)
      }
      onClickCapture={
        card ? (event) => noteClick(card, event.nativeEvent) : undefined
      }
    >
      {item.render({
        report,
        size,
        expand: size === "small" ? resize : undefined,
        collapse: size === "large" ? resize : undefined,
      })}
    </div>
  );
}
