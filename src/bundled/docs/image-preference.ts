const STORAGE_KEY = "buzz-docs-load-external-images.v1";
const SAVE_ERROR = "Docs couldn’t save your image preference on this device.";

type ImagePreferenceSnapshot = Readonly<{
  loadExternal: boolean;
  error?: string;
}>;

export function createImagePreference(
  host = typeof window === "undefined" ? undefined : window,
) {
  let current: ImagePreferenceSnapshot = { loadExternal: false };
  const listeners = new Set<() => void>();
  const publish = (next: ImagePreferenceSnapshot) => {
    if (
      current.loadExternal === next.loadExternal &&
      current.error === next.error
    )
      return;
    current = next;
    for (const listener of listeners) listener();
  };
  const restore = () => {
    try {
      publish({
        loadExternal: host?.localStorage.getItem(STORAGE_KEY) === "on",
      });
    } catch {
      publish({
        loadExternal: false,
        error: "Docs couldn’t read your image preference on this device.",
      });
    }
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) restore();
  };
  restore();
  host?.addEventListener("storage", onStorage);
  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(loadExternal: boolean) {
      try {
        if (!host) throw new Error("No browser storage");
        host.localStorage.setItem(STORAGE_KEY, loadExternal ? "on" : "off");
      } catch {
        // Block images immediately even if turning them off could not be saved.
        publish({
          loadExternal: false,
          error: SAVE_ERROR,
        });
        return false;
      }
      publish({ loadExternal });
      return true;
    },
    dispose() {
      host?.removeEventListener("storage", onStorage);
      listeners.clear();
    },
  };
}

export type ImagePreference = ReturnType<typeof createImagePreference>;
