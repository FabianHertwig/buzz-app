import { useCallback, useSyncExternalStore } from "react";
import {
  readView,
  subscribeView,
  viewRevision,
  writeView,
} from "../../shared/view-state";

// A thread's local name, shared by its tab and its nav row: only this
// viewer, on this device, sees it. One record per account/community keeps
// the 256 newest names, keyed `<channel>:<root>`, "" for a cleared one,
// oldest first. Leaving the community clears it with its other view state.
const NAMES = "tab-names";
const MAX_NAMES = 256;

export const threadNameKey = (channelId: string, rootId: string) =>
  `${channelId}:${rootId}`;

const savedNames = (scope: string) => {
  const names = readView<unknown>(scope, NAMES, undefined);
  return new Map(
    names && typeof names === "object" && !Array.isArray(names)
      ? Object.entries(names)
      : [],
  );
};

/** A thread's saved name, "" once cleared, or undefined if never named. */
export function readThreadName(scope: string, key: string) {
  const name = savedNames(scope).get(key);
  return typeof name === "string" ? name : undefined;
}

/** Saves a name as the newest; undefined forgets it. */
export function saveThreadName(
  scope: string,
  key: string,
  name: string | undefined,
) {
  const names = savedNames(scope);
  const existed = names.delete(key);
  if (name !== undefined) names.set(key, name);
  if (existed || name !== undefined)
    writeView(scope, NAMES, Object.fromEntries([...names].slice(-MAX_NAMES)));
}

/** Re-renders when any thread's local name changes; returns the record's
 * revision, so readers can key memoized names on it. */
export function useThreadNamesRevision(scope: string | undefined) {
  const subscribe = useCallback(
    (listener: () => void) =>
      scope ? subscribeView(scope, listener, NAMES) : () => {},
    [scope],
  );
  const get = useCallback(
    () => (scope ? (viewRevision(scope, NAMES) ?? null) : null),
    [scope],
  );
  return useSyncExternalStore(subscribe, get, get);
}
