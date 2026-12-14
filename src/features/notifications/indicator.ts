import { invoke, isTauri } from "@tauri-apps/api/core";

export type IndicatorPermission =
  | "default"
  | "setup"
  | "enabled"
  | "disabled"
  | "denied"
  | "unavailable";
// Device-wide, like the Dock itself. Builds without this choice ignore the key.
const DOT_KEY = "buzz-dock-unread-dot.v1";
type DotStorage = Pick<Storage, "getItem" | "setItem">;
function readDot(storage: DotStorage | undefined) {
  try {
    return storage?.getItem(DOT_KEY) !== "0";
  } catch {
    return true;
  }
}

export interface IndicatorPlatform {
  permission(request: boolean): Promise<IndicatorPermission>;
  set(label: string | null): Promise<void>;
  /** Opens the System Settings pane that holds the Dock badge switch. */
  openSettings?(): Promise<void>;
}
export function indicatorPlatform(): IndicatorPlatform | undefined {
  const os = globalThis.navigator?.platform ?? "";
  if (!isTauri() || !/Mac/i.test(os)) return;
  return {
    permission: (request) => invoke("dock_permission", { request }),
    set: (label) =>
      invoke("unread_indicator_set", {
        unread: label !== null,
        label: label === "•" ? null : label,
      }),
    openSettings: () => invoke("open_notification_settings"),
  };
}

function badgeCountLabel(count: number | undefined) {
  if (!Number.isSafeInteger(count) || (count ?? 0) <= 0) return;
  return (count as number) > 99 ? "99+" : String(count);
}

/** One ordered native projection. Pending work always converges on current intent. */
export function createUnreadIndicator(
  platform = indicatorPlatform(),
  host:
    | Pick<Window, "addEventListener" | "removeEventListener">
    | undefined = typeof window === "undefined" ? undefined : window,
  storage: DotStorage | undefined = typeof localStorage === "undefined"
    ? undefined
    : localStorage,
) {
  let closed = false,
    unread = false,
    activity = 0,
    badgeCount: number | undefined;
  let state = Object.freeze({
    permission: "unavailable" as IndicatorPermission,
    requesting: false as boolean,
    error: null as string | null,
    /** Whether unread outside Activity shows a dot when Activity has none. */
    unreadDot: readDot(storage),
  });
  const listeners = new Set<() => void>();
  let desired: string | null = null;
  let applied: string | null | undefined;
  let writing: Promise<void> | undefined;
  let checking: Promise<void> | undefined;
  const publish = (patch: Partial<typeof state>) => {
    if (closed) return;
    state = Object.freeze({ ...state, ...patch });
    for (const listener of listeners) listener();
  };
  const failed = (error: unknown) =>
    publish({ error: error instanceof Error ? error.message : String(error) });
  function project() {
    const count = badgeCountLabel(badgeCount) ?? badgeCountLabel(activity);
    desired =
      !closed && state.permission === "enabled"
        ? (count ?? (unread && state.unreadDot ? "•" : null))
        : null;
    if (!platform || writing || desired === applied) return;
    let attempted = desired;
    writing = (async () => {
      while (applied !== desired) {
        const next = desired;
        attempted = next;
        try {
          await platform.set(next);
          applied = next;
        } catch (error) {
          failed(error);
          // No retry loop. A later user action or unread transition can retry.
          if (desired === next) break;
        }
      }
    })().finally(() => {
      writing = undefined;
      if (desired !== attempted) project();
    });
  }
  function check(request: boolean): Promise<void> {
    if (closed || !platform) return Promise.resolve();
    if (checking) {
      return request && !state.requesting
        ? checking.then(() => check(true))
        : checking;
    }
    publish({ requesting: request, error: null });
    checking = Promise.resolve()
      .then(() => platform.permission(request))
      .then((permission) => {
        publish({ permission });
      })
      .catch((error: unknown) => {
        publish({ permission: "unavailable" });
        failed(error);
      })
      .finally(() => {
        checking = undefined;
        publish({ requesting: false });
        project();
      });
    return checking;
  }
  const refresh = () => {
    void check(false);
  };
  project(); // Clear an earlier frontend's unread state before observing any new state.
  if (platform) {
    host?.addEventListener("focus", refresh);
    refresh();
  }
  return {
    available: !!platform,
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: () => check(false),
    /** A read after a known change. One already in flight may have sampled
     * the earlier state, so this one starts behind it. */
    reread: () => (checking ? checking.then(() => check(false)) : check(false)),
    request: () => check(true),
    /** Returning to Buzz focuses its window, and that focus re-reads the setting. */
    openSettings() {
      void platform?.openSettings?.().catch(failed);
    },
    setUnreadDot(value: boolean) {
      if (closed || value === state.unreadDot) return;
      try {
        storage?.setItem(DOT_KEY, value ? "1" : "0");
      } catch {
        // Still applies for this run; the next launch starts from the default.
      }
      publish({ unreadDot: value });
      project();
    },
    setUnread(value: boolean) {
      if (!closed) {
        unread = value;
        project();
      }
    },
    /** How many Activity conversations are unread; a positive count shows as a number. */
    setActivity(count: number) {
      if (!closed) {
        activity = count;
        project();
      }
    },
    /** A plugin-owned count replaces Buzz's badge while positive; zero restores it. */
    setBadgeCount(value: number | undefined) {
      if (!closed) {
        badgeCount = value;
        project();
      }
    },
    async dispose() {
      closed = true;
      host?.removeEventListener("focus", refresh);
      listeners.clear();
      project();
      while (writing) await writing;
    },
  };
}
export type UnreadIndicator = ReturnType<typeof createUnreadIndicator>;
