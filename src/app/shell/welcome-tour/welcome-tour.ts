import { useSyncExternalStore } from "react";
import type { Seen } from "../../../features/seen/service";
import {
  activeModal,
  observeOverlays,
} from "../../../shared/design-system/overlayLayer";

/** Set once when first run creates this account's key, so the welcome tour is
 * for people new to Buzz, not everyone after an upgrade or a key restore.
 * Other introductions can check it to stay out of a newcomer's way. */
export const newToBuzzKey = "buzz.shell/new-to-buzz";
/** Set once the welcome tour is finished or closed. */
export const welcomeTourKey = "buzz.shell/welcome-tour-1";

/** Marks this account as new to Buzz: the welcome tour is due. */
export function markNewToBuzz(seen: Seen) {
  if (seen.has(newToBuzzKey) === false) seen.mark(newToBuzzKey);
}

/** The window the shell hides its sidebar in, where the tour can't show. */
const NARROW = "(max-width: 650px)";
/** Whether the window is wide enough for the tour, which points at the sidebar. */
export const tourFits = () => !window.matchMedia?.(NARROW).matches;

/** Whether a modal, such as Search, is open; the tour waits behind it. */
export function useModalOpen() {
  return useSyncExternalStore(observeOverlays, () => !!activeModal(document));
}

/** Search's "Take the Buzz tour" asks the shell to start it again. */
const listeners = new Set<() => void>();
export const welcomeTour = {
  start() {
    for (const listener of listeners) listener();
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
