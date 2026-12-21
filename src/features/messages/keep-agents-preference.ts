import { useSyncExternalStore } from "react";
import type { DeviceSetting } from "../../shared/device-settings";

/** The tour that introduces this, declared at start; Seen remembers it under
 * this key. */
export const clearKeepsAgentsTourKey = "buzz.composer/clear-keeps-agents-1";

const preferenceKey = "buzz-clear-keeps-agents.v1";
const changedEvent = "buzz-clear-keeps-agents-changed";
let unsavedPreference: boolean | undefined;

/** Device-local choice to keep the agents a new message starts with when the
 * whole message is cleared, so ⌘A leaves them out. On unless turned off. */
export function keepAgentsPreference(): boolean {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    return localStorage.getItem(preferenceKey) !== "off";
  } catch {
    return true;
  }
}
function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key !== preferenceKey && event.key !== null) return;
    unsavedPreference = undefined;
    listener();
  };
  window.addEventListener(changedEvent, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changedEvent, listener);
    window.removeEventListener("storage", storage);
  };
}
export function useKeepAgentsPreference() {
  return useSyncExternalStore(subscribe, keepAgentsPreference);
}
export function setKeepAgentsPreference(enabled: boolean): void {
  unsavedPreference = enabled;
  try {
    localStorage.setItem(preferenceKey, enabled ? "on" : "off");
    unsavedPreference = undefined;
  } catch {
    // The choice stays active for this run and reports that it isn't saved.
  }
  window.dispatchEvent(new Event(changedEvent));
}

/** Keeping a message's leading agents when it's cleared, as a device setting. */
export const keepAgentsSetting = {
  key: "conversations.clear_keeps_agents",
  description:
    "When you select a whole new message and delete it, keep the agents it starts with tagged. Off clears them with the text, and ⌘A selects them too.",
  schema: { type: "boolean" },
  read: () => ({
    value: keepAgentsPreference(),
    unsaved:
      unsavedPreference === undefined
        ? null
        : "This choice is active, but could not be saved on this device.",
  }),
  write: (value) => setKeepAgentsPreference(value as boolean),
  subscribe,
} as const satisfies DeviceSetting;
