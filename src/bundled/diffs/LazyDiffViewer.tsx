import { type ComponentProps, lazy, Suspense } from "react";
import type { DiffViewer as DiffViewerComponent } from "./DiffViewer";
import styles from "./Diffs.module.css";

const DiffViewerAsync = lazy(() =>
  import("./DiffViewer").then((module) => ({ default: module.DiffViewer })),
);

/** Readable fallback rendered immediately while the highlighted diff viewer loads or cannot parse. */
export function RawDiff({ content }: { content: string }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: Preserve keyboard-scrollable literal diff fallback.
    <pre
      className={styles.raw}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: The raw scrollport needs keyboard panning.
      tabIndex={0}
      role="region"
      aria-label="Raw diff"
    >
      {content}
    </pre>
  );
}

/** The element whose scrolling brings `element` into view; null for the
 * page itself. A panel may allow scrolling yet grow with its content and
 * leave the scrolling to its container, so only one that overflows counts. */
export function scrollParent(element: HTMLElement) {
  for (let at = element.parentElement; at; at = at.parentElement)
    if (
      at.scrollHeight > at.clientHeight &&
      /auto|scroll|overlay/.test(getComputedStyle(at).overflowY)
    )
      return at;
  return null;
}

export function LazyDiffViewer(
  props: ComponentProps<typeof DiffViewerComponent>,
) {
  return (
    <Suspense fallback={<RawDiff content={props.content} />}>
      <DiffViewerAsync {...props} />
    </Suspense>
  );
}
