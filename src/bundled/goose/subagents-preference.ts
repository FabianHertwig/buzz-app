import { useSyncExternalStore } from "react";

// Intentionally not registered in `src/app/device-settings.ts`: enabling
// Goose's `summon` extension also opts sessions into a shared Buzz MCP server,
// so only the user on this device may change it.
export const GOOSE_SUBAGENTS_KEY = "buzz.goose.subagents.v1";
const CHANGED_EVENT = "buzz-goose-subagents-changed";
let unsavedPreference: boolean | undefined;

function defaultStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** Whether unprotected Goose agents on this device may delegate to subagents
 * through Goose's `summon` platform extension. Off by default. */
export function gooseSubagentsPreference(storage?: Storage): boolean {
  const defaultStore = defaultStorage();
  const usesDefault = storage === undefined || storage === defaultStore;
  if (usesDefault && unsavedPreference !== undefined) return unsavedPreference;
  const target = storage ?? defaultStore;
  if (!target) return false;
  try {
    return target.getItem(GOOSE_SUBAGENTS_KEY) === "on";
  } catch {
    return false;
  }
}

const readDefaultPreference = () => gooseSubagentsPreference();

export function subscribeGooseSubagentsPreference(listener: () => void) {
  if (typeof window === "undefined") return () => {};
  const storage = (event: StorageEvent) => {
    if (event.key !== GOOSE_SUBAGENTS_KEY && event.key !== null) return;
    unsavedPreference = undefined;
    listener();
  };
  window.addEventListener(CHANGED_EVENT, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(CHANGED_EVENT, listener);
    window.removeEventListener("storage", storage);
  };
}

export function useGooseSubagentsPreference() {
  return useSyncExternalStore(
    subscribeGooseSubagentsPreference,
    readDefaultPreference,
  );
}

export function setGooseSubagentsPreference(
  enabled: boolean,
  storage?: Storage,
): string | null {
  let error: string | null = null;
  const defaultStore = defaultStorage();
  const usesDefault = storage === undefined || storage === defaultStore;
  const target = storage ?? defaultStore;
  if (usesDefault) unsavedPreference = enabled;
  try {
    if (!target) throw new Error("storage unavailable");
    target.setItem(GOOSE_SUBAGENTS_KEY, enabled ? "on" : "off");
    if (usesDefault) unsavedPreference = undefined;
  } catch {
    error =
      "This choice is active, but could not be saved on this device. Try again.";
  }
  if (usesDefault && typeof window !== "undefined")
    window.dispatchEvent(new Event(CHANGED_EVENT));
  return error;
}
