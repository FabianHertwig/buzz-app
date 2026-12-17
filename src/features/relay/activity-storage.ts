/** Where one community's `/buzz/v1` activity list is kept across restarts. */

export interface ActivityStorage {
  load(): unknown;
  save(value: unknown): void;
  clear(): void;
}

const activityStorageKey = (scope: string) => `buzz-activity-v2:${scope}`;

/** `localStorage` under one partition; a full or blocked store keeps the list
 * in memory only. */
export function browserActivityStorage(scope: string): ActivityStorage {
  const key = activityStorageKey(scope);
  return {
    load() {
      try {
        return JSON.parse(localStorage.getItem(key) ?? "null");
      } catch {
        return;
      }
    },
    save(value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        // Over quota or unavailable: the next start reads page one.
      }
    },
    clear() {
      purgeActivityStorage(scope);
    },
  };
}

/** Clear cache, an access refusal and sign-out: forget the saved list, so the
 * next connect reads page one. */
export function purgeActivityStorage(scope: string) {
  try {
    localStorage.removeItem(activityStorageKey(scope));
  } catch {
    // Unavailable storage holds nothing to forget.
  }
}
