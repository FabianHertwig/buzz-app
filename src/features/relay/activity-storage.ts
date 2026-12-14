/**
 * Where a community's `/buzz/v1` activity list keeps what survives a
 * restart: the list, the carryover and mute flags, and each running
 * window's outstanding marks, each in its own key, and which windows still
 * run.
 */

import { intentWire, parseIntentWire } from "./activity-api";

/** Whether the carryover and mute move ran, kept apart from the list: a
 * corrupt or forgotten list never loses them, and they only ever turn on. */
export interface ActivityFlagStorage {
  load(): unknown;
  /** False when the value could not be saved, such as over quota. */
  save(value: unknown): boolean;
}

/** The marks each running window still owes the relay, apart from the list,
 * so one window's list save never drops another's marks. */
export interface ActivityIntentStorage extends ActivityFlagStorage {
  clear(): void;
}

/** Which of a partition's windows still run, so a start takes over only
 * the marks of windows that closed: a running window settles its own, and a
 * copy resent from elsewhere could land after its later marks. */
export interface ActivityWindows {
  /** Holds `id`'s claim until `close`, then runs `adopt` alone among the
   * partition's windows, with a check of which entries' windows still run.
   * Resolves once `adopt` has run. */
  open(
    id: string,
    adopt: (running: (other: string) => boolean) => void,
  ): Promise<void>;
  close(id: string): void;
}

export interface ActivityStorage {
  load(): unknown;
  /** False when the list could not be saved. */
  save(value: unknown): boolean;
  /** Forgets the list only, never `flags` or `intents`. */
  clear(): void;
  flags: ActivityFlagStorage;
  intents: ActivityIntentStorage;
  /** Absent where windows can't be told apart: a start then takes every
   * saved entry, as a single window would. */
  windows?: ActivityWindows | undefined;
}

type SavedIntents = Record<string, readonly unknown[]>;

/** Each window's saved marks, by window; anything unreadable is none. */
function loadWindows(storage: ActivityIntentStorage): SavedIntents {
  try {
    const raw = storage.load() as Record<string, unknown> | null | undefined;
    const windows = raw?.v === 1 ? raw.windows : undefined;
    if (typeof windows !== "object" || !windows) return {};
    return Object.fromEntries(
      Object.entries(windows).filter(([, wires]) => Array.isArray(wires)),
    ) as SavedIntents;
  } catch {
    return {};
  }
}

/** False when the marks could not be saved. */
function saveWindows(storage: ActivityIntentStorage, windows: SavedIntents) {
  if (Object.keys(windows).length) return storage.save({ v: 1, windows });
  storage.clear();
  return true;
}

/** Saves one window's outstanding marks, leaving every other window's.
 * False when they could not be saved. */
export function saveWindowIntents(
  storage: ActivityIntentStorage,
  id: string,
  wires: readonly unknown[],
) {
  const { [id]: _, ...others } = loadWindows(storage);
  return saveWindows(
    storage,
    wires.length ? { ...others, [id]: wires } : others,
  );
}

/** At start, the marks windows that no longer run saved and never saw
 * answered: they are this window's to send now, in each window's order, and
 * move to its entry. A running window's entry stays its own. Anything
 * unreadable is skipped. */
export function adoptIntents(
  storage: ActivityIntentStorage,
  id: string,
  running: (other: string) => boolean,
) {
  const windows = loadWindows(storage);
  const { [id]: own = [], ...others } = windows;
  const kept: SavedIntents = {};
  const wires: unknown[] = [];
  for (const [other, entry] of Object.entries(others))
    if (running(other)) kept[other] = entry;
    else wires.push(...entry);
  const intents = wires.flatMap((wire) => parseIntentWire(wire) ?? []);
  const mine = [...intents.map(intentWire), ...own];
  saveWindows(storage, mine.length ? { ...kept, [id]: mine } : kept);
  return intents;
}

export type Flags = Readonly<{ carried: boolean; mutesMoved: boolean }>;

/** The saved flags; any that can't be read are off. */
export function loadFlags(storage: ActivityFlagStorage): Flags {
  const raw = storage.load() as Record<string, unknown> | null | undefined;
  return {
    carried: raw?.carried === true,
    mutesMoved: raw?.mutesMoved === true,
  };
}

/** One `localStorage` key; a full or blocked store keeps its value in memory
 * only. */
function localStorageKey(key: string) {
  return {
    load() {
      try {
        return JSON.parse(localStorage.getItem(key) ?? "null");
      } catch {
        return;
      }
    },
    save(value: unknown) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
        return true;
      } catch {
        // Over quota or unavailable: the caller decides what to keep.
        return false;
      }
    },
    clear() {
      try {
        localStorage.removeItem(key);
      } catch {
        // Unavailable storage holds nothing to forget.
      }
    },
  };
}

const activityStorageKey = (scope: string) => `buzz-activity-v2:${scope}`;
const activityFlagsKey = (scope: string) => `buzz-activity-flags-v1:${scope}`;
const activityIntentsKey = (scope: string) =>
  `buzz-activity-intents-v1:${scope}`;

/** Web Locks tell a partition's running windows apart: each holds a lock
 * named for its entry while it runs, and a start adopts under one lock for
 * the partition, so two starts never take the same entry. Undefined where
 * the browser has none. */
function webLockWindows(scope: string): ActivityWindows | undefined {
  const locks = globalThis.navigator?.locks;
  if (!locks) return;
  const lockOf = (id: string) => `buzz-activity-window:${scope}:${id}`;
  const releases = new Map<string, () => void>();
  const closed = new Set<string>();
  return {
    async open(id, adopt) {
      await new Promise<void>((granted) => {
        void locks.request(
          lockOf(id),
          () =>
            new Promise<void>((release) => {
              if (closed.has(id)) release();
              else releases.set(id, release);
              granted();
            }),
        );
      });
      await locks.request(`buzz-activity-adopt:${scope}`, async () => {
        const { held = [] } = await locks.query();
        const names = new Set(held.map((lock) => lock.name));
        adopt((other) => names.has(lockOf(other)));
      });
    },
    close(id) {
      closed.add(id);
      releases.get(id)?.();
      releases.delete(id);
    },
  };
}

/** The list, its flags and the outstanding marks under one partition. */
export function browserActivityStorage(scope: string): ActivityStorage {
  const flags = localStorageKey(activityFlagsKey(scope));
  return {
    ...localStorageKey(activityStorageKey(scope)),
    flags: { load: flags.load, save: flags.save },
    intents: localStorageKey(activityIntentsKey(scope)),
    windows: webLockWindows(scope),
  };
}

/** Clear cache and an access refusal: forget the saved rows, previews and
 * marker, so the next connect reads page one, but keep whether the carryover
 * and mute move ran, as `clear` does: running them again would carry stale
 * NIP-RS unread. */
export function forgetActivityList(scope: string) {
  const storage = browserActivityStorage(scope);
  storage.clear();
  storage.intents.clear();
}

/** Sign-out and partition erase: the list, its flags and the saved marks. */
export function purgeActivityStorage(scope: string) {
  localStorageKey(activityStorageKey(scope)).clear();
  localStorageKey(activityFlagsKey(scope)).clear();
  localStorageKey(activityIntentsKey(scope)).clear();
}
