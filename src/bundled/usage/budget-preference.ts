// The thread budget's choices, kept on this device: whether to warn, the
// limit, and the conversations whose warning was dismissed.
import { useSyncExternalStore } from "react";
import { devicePreference } from "../../features/messages/device-preference";

/** Off by default: warning about spend is something a person asks for. */
export const budgetWarnings = devicePreference(
  "buzz-usage-thread-budget.v1",
  "buzz-usage-thread-budget-changed",
);

export const DEFAULT_LIMIT_USD = 10;
/** How many dismissed conversations are remembered; the oldest go first. */
const DISMISSED_KEPT = 500;
const LIMIT_KEY = "buzz-usage-thread-budget-limit.v1";
const DISMISSED_KEY = "buzz-usage-thread-budget-dismissed.v1";
const CHANGED = "buzz-usage-thread-budget-limit-changed";

/** A positive dollar amount, or null. */
export function parseLimit(raw: unknown): number | null {
  const value = typeof raw === "string" ? Number(raw.trim()) : raw;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function readLimit(): number {
  try {
    return parseLimit(localStorage.getItem(LIMIT_KEY)) ?? DEFAULT_LIMIT_USD;
  } catch {
    return DEFAULT_LIMIT_USD;
  }
}
function readDismissed(): readonly string[] {
  try {
    const saved: unknown = JSON.parse(
      localStorage.getItem(DISMISSED_KEY) ?? "[]",
    );
    return Array.isArray(saved)
      ? saved.filter((key): key is string => typeof key === "string")
      : [];
  } catch {
    return [];
  }
}

let dismissed = readDismissed();
function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === DISMISSED_KEY || event.key === null)
      dismissed = readDismissed();
    listener();
  };
  window.addEventListener(CHANGED, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener("storage", storage);
  };
}

/** The conversation a warning is about: a thread, or a channel's top level. */
export const conversationKey = (
  scope: string,
  channelId: string,
  threadRootId?: string,
) => `${scope}|${channelId}|${threadRootId ?? ""}`;

export function useLimit() {
  return useSyncExternalStore(subscribe, readLimit);
}
/** Saves the limit; false when it could not be saved. */
export function setLimit(usd: number): boolean {
  try {
    localStorage.setItem(LIMIT_KEY, String(usd));
    return true;
  } catch {
    return false;
  } finally {
    window.dispatchEvent(new Event(CHANGED));
  }
}

export function useDismissed(key: string) {
  return useSyncExternalStore(subscribe, () => dismissed.includes(key));
}
/** Hides the warning in this conversation, also after reopening it. */
export function dismiss(key: string) {
  dismissed = [...dismissed.filter((kept) => kept !== key), key].slice(
    -DISMISSED_KEPT,
  );
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissed));
  } catch {
    // Dismissed until the app restarts.
  }
  window.dispatchEvent(new Event(CHANGED));
}
