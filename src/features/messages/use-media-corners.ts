import { useCallback } from "react";
import { mediaCornerPath } from "./media-corners";

const pendingCorners = new Set<HTMLElement>();
let cornerFlushScheduled = false;

function applyMediaCorner(
  element: HTMLElement,
  width: number,
  height: number,
  radius: number,
) {
  const path = mediaCornerPath(width, height, radius || 0);
  const clip = `path("${path}")`;
  if (element.style.getPropertyValue("--media-corner-clip") !== clip)
    element.style.setProperty("--media-corner-clip", clip);
  // Set the SVG attribute so the outline does not depend on CSS d support.
  const outline = element.querySelector("[data-image-outline] path");
  if (outline && outline.getAttribute("d") !== path)
    outline.setAttribute("d", path);
  if (!("smoothCorners" in element.dataset)) element.dataset.smoothCorners = "";
}

function flushMediaCorners() {
  cornerFlushScheduled = false;
  // Read all element dimensions and radii before writing CSS custom properties
  // or attributes so mounting many images/videos pays one layout pass.
  const measured: [HTMLElement, number, number, number][] = [];
  for (const element of pendingCorners) {
    if (!element.isConnected) continue;
    const { offsetWidth: width, offsetHeight: height } = element;
    if (!width || !height) continue;
    const radius = Number.parseFloat(
      getComputedStyle(element).borderTopLeftRadius,
    );
    measured.push([element, width, height, radius]);
  }
  pendingCorners.clear();
  for (const [element, width, height, radius] of measured)
    applyMediaCorner(element, width, height, radius);
}

function scheduleCornerFlush(element: HTMLElement) {
  pendingCorners.add(element);
  if (cornerFlushScheduled) return;
  cornerFlushScheduled = true;
  queueMicrotask(flushMediaCorners);
}

/** CSS chooses where to clip, so floating menus can escape the media surface. */
export function useMediaCorners() {
  return useCallback((element: HTMLElement | null) => {
    if (!element || typeof ResizeObserver === "undefined") return;
    const sync = () => {
      const { offsetWidth: width, offsetHeight: height } = element;
      if (!width || !height) return;
      const radius = Number.parseFloat(
        getComputedStyle(element).borderTopLeftRadius,
      );
      applyMediaCorner(element, width, height, radius);
    };
    scheduleCornerFlush(element);
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => {
      pendingCorners.delete(element);
      observer.disconnect();
      element.style.removeProperty("--media-corner-clip");
      delete element.dataset.smoothCorners;
    };
  }, []);
}
