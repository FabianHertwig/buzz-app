import { useSyncExternalStore } from "react";

const preferenceKey = "buzz-time-zone-change-prompt.v1";
const changedEvent = "buzz-time-zone-change-prompt-changed";
const preferences = ["always", "ask", "never"] as const;
export type TimeZonePromptPreference = (typeof preferences)[number];
let unsavedPreference: TimeZonePromptPreference | undefined;
// The device zone whose update last failed, per profile scope.
const failedTimeZoneUpdates = new Map<string, string>();

/** Device-local choice for when this device's time zone no longer matches the
 * one a profile shares: have the profile updated without being asked (unless
 * chosen otherwise), be asked, or neither. */
export function timeZonePromptPreference(): TimeZonePromptPreference {
  if (unsavedPreference) return unsavedPreference;
  try {
    const saved = localStorage.getItem(preferenceKey);
    return preferences.find((preference) => preference === saved) ?? "always";
  } catch {
    return "always";
  }
}
function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key !== preferenceKey && event.key !== null) return;
    unsavedPreference = undefined;
    failedTimeZoneUpdates.clear();
    listener();
  };
  window.addEventListener(changedEvent, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changedEvent, listener);
    window.removeEventListener("storage", storage);
  };
}
export const useTimeZonePromptPreference = () =>
  useSyncExternalStore(subscribe, timeZonePromptPreference);

/** The device zone whose update last failed for the profile in `scope`. It
 * outlasts the prompt, so always update does not try that zone again on its
 * own until the choice is made again. */
export const useFailedTimeZoneUpdate = (scope: string) =>
  useSyncExternalStore(subscribe, () => failedTimeZoneUpdates.get(scope));
export function setFailedTimeZoneUpdate(scope: string, zone?: string): void {
  if (zone) failedTimeZoneUpdates.set(scope, zone);
  else failedTimeZoneUpdates.delete(scope);
  window.dispatchEvent(new Event(changedEvent));
}

export function setTimeZonePromptPreference(
  preference: TimeZonePromptPreference,
): void {
  unsavedPreference = preference;
  failedTimeZoneUpdates.clear();
  try {
    localStorage.setItem(preferenceKey, preference);
    unsavedPreference = undefined;
  } catch {
    // Unsaved, the choice still holds in this window.
  }
  window.dispatchEvent(new Event(changedEvent));
}
