import { useLayoutEffect, useState } from "react";

/**
 * Marks a scroller's edges that have content past them, with
 * `data-overflow-start` and `data-overflow-end`, for its edge fade. `inline`
 * follows horizontal scrolling, `block` vertical. Returns the scroller's ref.
 */
export function useScrollEdges(axis: "inline" | "block") {
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!scroller) return;
    let frame = 0;
    const update = () => {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
      // Right-to-left scroll offsets are negative.
      const scrolled = Math.abs(
        axis === "inline" ? scroller.scrollLeft : scroller.scrollTop,
      );
      const hidden =
        axis === "inline"
          ? scroller.scrollWidth - scroller.clientWidth
          : scroller.scrollHeight - scroller.clientHeight;
      const start = scrolled > 1;
      const end = hidden - scrolled > 1;
      if (scroller.hasAttribute("data-overflow-start") !== start) {
        scroller.toggleAttribute("data-overflow-start", start);
      }
      if (scroller.hasAttribute("data-overflow-end") !== end) {
        scroller.toggleAttribute("data-overflow-end", end);
      }
    };
    const run = () => {
      frame = 0;
      update();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(run);
    };
    // A new scroller arrives in a commit's layout effects, before the page's
    // layout: measure in the next frame, which still runs before that commit
    // paints, rather than force a layout now.
    schedule();
    scroller.addEventListener("scroll", update, { passive: true });
    // Content added, removed or renamed changes the scroller without resizing it.
    // Coalesce bursts to the next frame so DOM mutations do not force sync layout.
    const content = new MutationObserver(schedule);
    content.observe(scroller, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    const size =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(update);
    // Its own size, and its children's: a collapsing group changes the
    // scrolled extent without a mutation the observer above sees.
    for (const box of [scroller, ...scroller.children]) size?.observe(box);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", update);
      content.disconnect();
      size?.disconnect();
    };
  }, [axis, scroller]);
  return setScroller;
}
