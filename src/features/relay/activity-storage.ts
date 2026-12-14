/**
 * Where a community's `/buzz/v1` activity list keeps what survives a
 * restart: the list, the carryover and mute flags, and each running
 * window's outstanding marks, each in its own key, and which windows still
 * run.
 */

import { intentWire, parseIntentWire, type ReadIntent } from "./activity-api";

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
  /** Holds `id`'s claim until `close`; rejects when it can't be held, or
   * isn't granted within `ADOPT_WAIT_MS`. */
  open(id: string): Promise<void>;
  /** Runs `adopt` alone among the partition's windows, with a check of
   * which entries' windows still run. Rejects without running it when that
   * waits past `ADOPT_WAIT_MS`: a stalled window must not hold up marks. */
  adopt(adopt: (running: (other: string) => boolean) => void): Promise<void>;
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

/** Access to some channels was lost: every window's saved marks for them
 * go, so no start sends them; a window still running gives its own way when
 * its `retain` runs. Saves only when something went. */
export function dropSavedIntents(
  storage: ActivityIntentStorage,
  canRead: (channelId: string) => boolean,
) {
  const windows = loadWindows(storage);
  const kept: SavedIntents = {};
  let dropped = false;
  for (const [id, wires] of Object.entries(windows)) {
    // One this build can't read may be a newer build's: it stays.
    const readable = wires.filter((wire) => {
      const channelId = parseIntentWire(wire)?.target.channelId;
      return channelId === undefined || canRead(channelId);
    });
    dropped ||= readable.length !== wires.length;
    if (readable.length) kept[id] = readable;
  }
  if (dropped) saveWindows(storage, kept);
}

/** A mark as saved, and when it was made (ms since the epoch) when that is
 * known: marks made before a clear, and an older mark beside a newer one that
 * conflicts with it, are told apart by it. The time is kept in the saved
 * record only; the request body is rebuilt from the typed intent. */
export type SavedIntent = Readonly<{
  intent: ReadIntent;
  at: number | undefined;
}>;

export const savedWire = (intent: ReadIntent, at: number | undefined) => ({
  ...intentWire(intent),
  ...(at === undefined ? {} : { at }),
});

function parseSaved(wire: unknown): SavedIntent | undefined {
  const intent = parseIntentWire(wire);
  if (!intent) return;
  const at = (wire as { at?: unknown }).at;
  return { intent, at: typeof at === "number" ? at : undefined };
}

/** The marks windows that no longer run saved and never saw answered, as
 * far as `keep` takes them: they are this window's to send now, in each
 * window's order, and move to its entry. A running window's entry stays its
 * own. Anything unreadable, or not kept, is dropped. */
export function adoptIntents(
  storage: ActivityIntentStorage,
  id: string,
  running: (other: string) => boolean,
  keep: (saved: SavedIntent) => boolean = () => true,
) {
  const windows = loadWindows(storage);
  const { [id]: own = [], ...others } = windows;
  const kept: SavedIntents = {};
  const wires: unknown[] = [];
  for (const [other, entry] of Object.entries(others))
    if (running(other)) kept[other] = entry;
    else wires.push(...entry);
  const taken = wires.flatMap((wire) => parseSaved(wire) ?? []).filter(keep);
  // Nothing to take: rewriting the key could put back a stale copy of an
  // entry another window saved meanwhile.
  if (!wires.length) return taken;
  const mine = [
    ...taken.map(({ intent, at }) => savedWire(intent, at)),
    ...own,
  ];
  saveWindows(storage, mine.length ? { ...kept, [id]: mine } : kept);
  return taken;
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
    /** `clear` for a purge, which must report a removal that did not happen:
     * `removeItem` throws. Where there is no `localStorage` there is nothing
     * to remove. */
    purge() {
      if (typeof localStorage === "undefined") return;
      localStorage.removeItem(key);
    },
  };
}

const activityStorageKey = (scope: string) => `buzz-activity-v2:${scope}`;
const activityFlagsKey = (scope: string) => `buzz-activity-flags-v1:${scope}`;
const activityIntentsKey = (scope: string) =>
  `buzz-activity-intents-v1:${scope}`;

/** How long a start waits for its window's lock, then as long again for
 * another window's adoption, before sending without adopting; a read's
 * adoption waits as long without holding anything up. A window that never
 * got its lock looks closed to the others, which may send its marks again:
 * a repeat, never a loss. */
export const ADOPT_WAIT_MS = 5_000;

/** Web Locks tell a partition's running windows apart: each holds a lock
 * named for its entry while it runs, and adoption runs under one lock for
 * the partition, so two windows never take the same entry. Undefined where
 * the browser has none. */
function webLockWindows(scope: string): ActivityWindows | undefined {
  const locks = globalThis.navigator?.locks;
  if (!locks) return;
  const lockOf = (id: string) => `buzz-activity-window:${scope}:${id}`;
  const releases = new Map<string, () => void>();
  const closed = new Set<string>();
  return {
    open(id) {
      const waited = new AbortController();
      const timer = setTimeout(() => waited.abort(), ADOPT_WAIT_MS);
      return new Promise<void>((granted, refused) => {
        locks
          .request(
            lockOf(id),
            { signal: waited.signal },
            () =>
              new Promise<void>((release) => {
                if (closed.has(id)) release();
                else releases.set(id, release);
                granted();
              }),
          )
          .catch(refused);
      }).finally(() => clearTimeout(timer));
    },
    async adopt(adopt) {
      const waited = new AbortController();
      const timer = setTimeout(() => waited.abort(), ADOPT_WAIT_MS);
      try {
        await locks.request(
          `buzz-activity-adopt:${scope}`,
          { signal: waited.signal },
          async () => {
            const { held = [] } = await locks.query();
            const names = new Set(held.map((lock) => lock.name));
            adopt((other) => names.has(lockOf(other)));
          },
        );
      } finally {
        clearTimeout(timer);
      }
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
 * NIP-RS unread. A key that cannot be removed throws, so the caller's purge
 * reports it. */
export function forgetActivityList(scope: string) {
  purgeKeys([activityStorageKey(scope), activityIntentsKey(scope)]);
}

/** Removes every key, even after one fails, then rethrows the first failure,
 * so one key that cannot go does not leave the others on disk. */
function purgeKeys(keys: readonly string[]) {
  const failures = keys.flatMap((key) => {
    try {
      localStorageKey(key).purge();
      return [];
    } catch (error) {
      return [error];
    }
  });
  if (failures.length) throw failures[0];
}

/** Sign-out and partition erase: the list, its flags and the saved marks. */
export function purgeActivityStorage(scope: string) {
  purgeKeys([
    activityStorageKey(scope),
    activityFlagsKey(scope),
    activityIntentsKey(scope),
  ]);
}
