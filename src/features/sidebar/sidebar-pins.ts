import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  readView,
  subscribeView,
  viewRevision,
  writeView,
} from "../../shared/view-state";

const PINNED_PAGES_SCOPE = "shell";
const PINNED_PAGES_KEY = "sidebar:pinned-pages";
const PINNED_CHANNELS_KEY = "sidebar:pinned-channels";
const PINNED_SECTIONS_KEY = "sidebar:pinned-sections";
const EMPTY: readonly string[] = [];
const noSubscription = () => () => {};

function readIdList(scope: string, key: string): readonly string[] {
  const raw = readView<unknown>(scope, key, EMPTY);
  if (!Array.isArray(raw)) return EMPTY;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() && !seen.has(item)) {
      seen.add(item);
      ids.push(item);
    }
  }
  return ids;
}

function writeIdList(
  scope: string,
  key: string,
  ids: readonly string[],
): readonly string[] {
  writeView(scope, key, ids);
  return ids;
}

function toggleInList(
  scope: string,
  key: string,
  id: string,
  pinned?: boolean,
): readonly string[] {
  const current = readIdList(scope, key);
  const exists = current.includes(id);
  const want = pinned ?? !exists;
  if (want === exists) return current;
  return writeIdList(
    scope,
    key,
    want ? [...current, id] : current.filter((entry) => entry !== id),
  );
}

/** Page keys pinned to the top of the sidebar on this device. */
export function savedPinnedSidebarPages(): readonly string[] {
  return readIdList(PINNED_PAGES_SCOPE, PINNED_PAGES_KEY);
}

export function setPinnedSidebarPage(
  pageKey: string,
  pinned: boolean,
): readonly string[] {
  return toggleInList(PINNED_PAGES_SCOPE, PINNED_PAGES_KEY, pageKey, pinned);
}

export function togglePinnedSidebarPage(pageKey: string): readonly string[] {
  return toggleInList(PINNED_PAGES_SCOPE, PINNED_PAGES_KEY, pageKey);
}

/** Channel IDs pinned to the top of the sidebar for one community on this device. */
export function savedPinnedSidebarChannels(
  scope: string | undefined,
): readonly string[] {
  return scope ? readIdList(scope, PINNED_CHANNELS_KEY) : EMPTY;
}

export function setPinnedSidebarChannel(
  scope: string,
  channelId: string,
  pinned: boolean,
): readonly string[] {
  return toggleInList(scope, PINNED_CHANNELS_KEY, channelId, pinned);
}

export function togglePinnedSidebarChannel(
  scope: string,
  channelId: string,
): readonly string[] {
  return toggleInList(scope, PINNED_CHANNELS_KEY, channelId);
}

/** Section keys pinned to the top of the sidebar for one community on this device. */
export function savedPinnedSidebarSections(
  scope: string | undefined,
): readonly string[] {
  return scope ? readIdList(scope, PINNED_SECTIONS_KEY) : EMPTY;
}

export function setPinnedSidebarSection(
  scope: string,
  sectionKey: string,
  pinned: boolean,
): readonly string[] {
  return toggleInList(scope, PINNED_SECTIONS_KEY, sectionKey, pinned);
}

export function togglePinnedSidebarSection(
  scope: string,
  sectionKey: string,
): readonly string[] {
  return toggleInList(scope, PINNED_SECTIONS_KEY, sectionKey);
}

function useIdList(scope: string | undefined, key: string): readonly string[] {
  const subscribe = useCallback(
    (change: () => void) =>
      scope ? subscribeView(scope, change, key) : noSubscription(),
    [scope, key],
  );
  const getRevision = useCallback(
    () => (scope ? viewRevision(scope, key) : undefined),
    [scope, key],
  );
  const revision = useSyncExternalStore(subscribe, getRevision, getRevision);
  return useMemo(
    () =>
      scope && revision !== null && revision !== undefined
        ? readIdList(scope, key)
        : EMPTY,
    [scope, key, revision],
  );
}

export type StickyPinControls = Readonly<{
  pinned: readonly string[];
  isPinned(id: string): boolean;
  toggle(id: string): void;
  set(id: string, pinned: boolean): void;
}>;

/** Pages pinned to stay visible above the scrolling sidebar. */
export function usePinnedSidebarPages(): StickyPinControls {
  const pinned = useIdList(PINNED_PAGES_SCOPE, PINNED_PAGES_KEY);
  const pinnedSet = useMemo(() => new Set(pinned), [pinned]);
  const isPinned = useCallback((id: string) => pinnedSet.has(id), [pinnedSet]);
  const toggle = useCallback((id: string) => {
    togglePinnedSidebarPage(id);
  }, []);
  const set = useCallback((id: string, value: boolean) => {
    setPinnedSidebarPage(id, value);
  }, []);
  return useMemo(
    () => ({ pinned, isPinned, toggle, set }),
    [pinned, isPinned, toggle, set],
  );
}

/** Conversations pinned to stay visible above the scrolling sidebar. */
export function usePinnedSidebarChannels(
  scope: string | undefined,
): StickyPinControls {
  const pinned = useIdList(scope, PINNED_CHANNELS_KEY);
  const pinnedSet = useMemo(() => new Set(pinned), [pinned]);
  const isPinned = useCallback((id: string) => pinnedSet.has(id), [pinnedSet]);
  const toggle = useCallback(
    (id: string) => {
      if (scope) togglePinnedSidebarChannel(scope, id);
    },
    [scope],
  );
  const set = useCallback(
    (id: string, value: boolean) => {
      if (scope) setPinnedSidebarChannel(scope, id, value);
    },
    [scope],
  );
  return useMemo(
    () => ({ pinned, isPinned, toggle, set }),
    [pinned, isPinned, toggle, set],
  );
}

/** Sidebar sections pinned to stay visible above the scrolling sidebar. */
export function usePinnedSidebarSections(
  scope: string | undefined,
): StickyPinControls {
  const pinned = useIdList(scope, PINNED_SECTIONS_KEY);
  const pinnedSet = useMemo(() => new Set(pinned), [pinned]);
  const isPinned = useCallback((id: string) => pinnedSet.has(id), [pinnedSet]);
  const toggle = useCallback(
    (id: string) => {
      if (scope) togglePinnedSidebarSection(scope, id);
    },
    [scope],
  );
  const set = useCallback(
    (id: string, value: boolean) => {
      if (scope) setPinnedSidebarSection(scope, id, value);
    },
    [scope],
  );
  return useMemo(
    () => ({ pinned, isPinned, toggle, set }),
    [pinned, isPinned, toggle, set],
  );
}
