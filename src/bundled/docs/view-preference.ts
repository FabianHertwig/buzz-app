import { useSyncExternalStore } from "react";

export type DocsView = "grid" | "list";
const key = "buzz-docs-view.v1";
const changed = "buzz-docs-view-changed";
const UNSAVED = "Docs couldn’t save the view on this device.";
const UNREAD = "Docs couldn’t read the saved view on this device.";

// A choice storage refused still applies in this window until a save
// succeeds here or another window saves one.
let unsaved: DocsView | undefined;
/** Whether another window saved a view, which replaces one this window
 * couldn't save. Every storage listener checks it first, so the order they
 * run in doesn't matter. */
const savedElsewhere = (event: StorageEvent) => {
  if (event.storageArea !== localStorage) return false;
  if (event.key !== key && event.key !== null) return false;
  unsaved = undefined;
  return true;
};
// Clears an unsaved choice even while nothing else listens.
let watching = false;
const watchOtherWindows = () => {
  if (watching || typeof window === "undefined") return;
  watching = true;
  window.addEventListener("storage", savedElsewhere);
};

const stored = (): Readonly<{ value: DocsView; problem?: string }> => {
  try {
    return { value: localStorage.getItem(key) === "list" ? "list" : "grid" };
  } catch {
    return { value: "grid", problem: UNREAD };
  }
};

/** Grid or list for the Docs page on this device, and why it isn't saved
 * when it isn't. */
export function docsViewState(): Readonly<{
  value: DocsView;
  unsaved?: string;
}> {
  if (unsaved) return { value: unsaved, unsaved: UNSAVED };
  const { value, problem } = stored();
  return problem ? { value, unsaved: problem } : { value };
}

export const docsView = (): DocsView => docsViewState().value;

/** Shows `view` at once and saves it when this device allows. */
export function setDocsView(view: DocsView): void {
  try {
    localStorage.setItem(key, view);
    unsaved = undefined;
  } catch {
    unsaved = view;
    watchOtherWindows();
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(changed));
}

export function subscribeDocsView(listener: () => void) {
  if (typeof window === "undefined") return () => {};
  const storage = (event: StorageEvent) => {
    if (savedElsewhere(event)) listener();
  };
  window.addEventListener(changed, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener("storage", storage);
  };
}

export function useDocsView() {
  return useSyncExternalStore(subscribeDocsView, docsView);
}
