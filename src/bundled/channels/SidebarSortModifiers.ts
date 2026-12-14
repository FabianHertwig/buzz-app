import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  readView,
  subscribeView,
  viewRevision,
  writeView,
} from "../../shared/view-state";

const sortModifiersKey = "sidebar:sort-modifiers";
const noSubscription = () => () => {};

type SavedModifiers = Record<string, Record<string, boolean>>;

function savedModifiers(scope: string): SavedModifiers {
  const saved = readView<unknown>(scope, sortModifiersKey, {});
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
  const result: SavedModifiers = {};
  for (const [card, entries] of Object.entries(saved)) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries))
      continue;
    const valid = Object.fromEntries(
      Object.entries(entries).filter(
        (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
      ),
    );
    if (Object.keys(valid).length) result[card] = valid;
  }
  return result;
}

/**
 * Per-card saved state for plugin sort modifiers, remembered on this device
 * alongside Unreads first. Unsaved modifiers fall back to their defaultEnabled.
 */
export function useSidebarSortModifiers(scope: string | undefined) {
  const subscribe = useCallback(
    (change: () => void) =>
      scope ? subscribeView(scope, change, sortModifiersKey) : noSubscription(),
    [scope],
  );
  const get = useCallback(
    () => (scope ? viewRevision(scope, sortModifiersKey) : undefined),
    [scope],
  );
  const revision = useSyncExternalStore(subscribe, get, get);
  return useMemo(() => {
    const saved = scope && revision ? savedModifiers(scope) : {};
    return {
      isEnabled: (card: string, modifierId: string, defaultEnabled = false) =>
        saved[card]?.[modifierId] ?? defaultEnabled,
      savedEnabledIds: () => {
        const ids = new Set<string>();
        for (const entries of Object.values(saved)) {
          for (const [id, on] of Object.entries(entries)) {
            if (on) ids.add(id);
          }
        }
        return [...ids];
      },
    };
  }, [scope, revision]);
}

export function setSidebarSortModifier(
  scope: string,
  card: string,
  modifierId: string,
  on: boolean,
) {
  const all = savedModifiers(scope);
  writeView(scope, sortModifiersKey, {
    ...all,
    [card]: {
      ...all[card],
      [modifierId]: on,
    },
  });
}
