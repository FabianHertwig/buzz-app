import { useSyncExternalStore } from "react";

const preferenceKey = "buzz-new-channels-private.v1";
const changedEvent = "buzz-new-channels-private-changed";
let unsavedPreference: boolean | undefined;

// A save in another window supersedes a failed write even after Settings closes.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== preferenceKey && event.key !== null) return;
    unsavedPreference = undefined;
    window.dispatchEvent(new Event(changedEvent));
  });
}

/** Device-local choice to start New channel with Private on. View intent
 * only: the person still sees and can change the switch before creating. */
export function newChannelsPrivatePreference(): boolean {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    return localStorage.getItem(preferenceKey) === "on";
  } catch {
    return false;
  }
}
function subscribe(listener: () => void) {
  window.addEventListener(changedEvent, listener);
  return () => window.removeEventListener(changedEvent, listener);
}
export function useNewChannelsPrivatePreference() {
  const enabled = useSyncExternalStore(subscribe, newChannelsPrivatePreference);
  const unsaved = useSyncExternalStore(
    subscribe,
    () => unsavedPreference !== undefined,
  );
  return { enabled, unsaved };
}
export function setNewChannelsPrivatePreference(enabled: boolean): void {
  unsavedPreference = enabled;
  try {
    localStorage.setItem(preferenceKey, enabled ? "on" : "off");
    unsavedPreference = undefined;
  } catch {
    // Retain the active choice and its recovery state across settings remounts.
  }
  window.dispatchEvent(new Event(changedEvent));
}
