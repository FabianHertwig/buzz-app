import { useSyncExternalStore } from "react";

export type ColorMode = "light" | "dark";

const colorMode = (): ColorMode =>
  document.documentElement.dataset.colorMode === "dark" ? "dark" : "light";

const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;

/** One observer on the root's `data-color-mode` for every subscriber, so a
 * list of many diffs or QR codes watches the document once. */
function subscribeColorMode(listener: () => void) {
  listeners.add(listener);
  if (!observer) {
    observer = new MutationObserver(() => {
      for (const notify of listeners) notify();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-color-mode"],
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    observer?.disconnect();
    observer = undefined;
  };
}

/** The app's current color mode, following a change. */
export const useColorMode = () =>
  useSyncExternalStore(subscribeColorMode, colorMode);
