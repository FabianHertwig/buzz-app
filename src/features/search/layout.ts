import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  readView,
  subscribeView,
  viewRevision,
  writeView,
} from "../../shared/view-state";

/** The lists search can show before anything is typed, in their usual order.
 * A view keeps its id for good: saved layouts and links name views by it. */
export const SEARCH_VIEWS = [
  "recent",
  "unread",
  "channels",
  "dms",
  "chats",
  "archived",
] as const;
export type SearchViewId = (typeof SEARCH_VIEWS)[number];

/** A search kept as a tab, which runs it again. */
export type SavedSearch = { id: string; label: string; query: string };

/** The parts of a row people can turn off. What it is, its name and whether
 * it's unread always stay, so every mix still reads as the same row. */
export const ROW_PARTS = [
  "message",
  "people",
  "place",
  "labels",
  "time",
] as const;
export type RowPart = (typeof ROW_PARTS)[number];
export type SearchDisplay = Record<RowPart | "preview", boolean>;

/** Rows a section shows on Overview unless its view says otherwise. */
export const SECTION_ROWS = 4;
export const SECTION_ROW_CHOICES = [2, 4, 6, 10] as const;
/** One view's own choices, kept only where they differ from the usual. */
export type ViewTuning = { sort?: "latest" | "name"; rows?: number };

/** How someone arranged search. `order` holds every view and saved search
 * once; tabs and Overview each show some of them, in that order. */
export type SearchLayout = {
  order: readonly string[];
  tabs: readonly string[];
  overview: readonly string[];
  saved: readonly SavedSearch[];
  /** Browsing and searching are different jobs, so each keeps its own. */
  browse: SearchDisplay;
  search: SearchDisplay;
  tuned: Readonly<Record<string, ViewTuning>>;
};

const everything: SearchDisplay = {
  message: true,
  people: true,
  place: true,
  labels: true,
  time: true,
  preview: true,
};
export const defaultSearchLayout: SearchLayout = {
  order: SEARCH_VIEWS,
  tabs: SEARCH_VIEWS,
  overview: ["recent", "unread", "archived"],
  saved: [],
  // Browsing is recognizing a name. A result shows what matched.
  browse: { ...everything, message: false },
  search: everything,
  tuned: {},
};

const KEY = "search-layout";
const LIMIT = 24;
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** A layout from storage, which an older or newer build may have written:
 * anything unknown is dropped, and views it never heard of join at the end. */
export function parseSearchLayout(value: unknown): SearchLayout {
  if (!isObject(value)) return defaultSearchLayout;
  const saved = (Array.isArray(value.saved) ? value.saved : [])
    .filter(
      (one): one is SavedSearch =>
        isObject(one) &&
        typeof one.id === "string" &&
        typeof one.label === "string" &&
        typeof one.query === "string",
    )
    .slice(0, LIMIT)
    .map(({ id, label, query }) => ({ id, label, query }));
  const all: string[] = [...SEARCH_VIEWS, ...saved.map(({ id }) => id)];
  const known = (list: unknown, fallback: readonly string[]) =>
    Array.isArray(list)
      ? all
          .filter((id) => list.includes(id))
          .sort((a, b) => list.indexOf(a) - list.indexOf(b))
      : fallback;
  const order = known(value.order, all);
  // A view added since the layout was saved starts where it does by default.
  const added = SEARCH_VIEWS.filter((id) => !order.includes(id));
  const display = (mode: "browse" | "search"): SearchDisplay => {
    const own = value[mode];
    const usual = defaultSearchLayout[mode];
    if (!isObject(own)) return usual;
    return Object.fromEntries(
      Object.entries(usual).map(([part, on]) => [
        part,
        typeof own[part] === "boolean" ? own[part] : on,
      ]),
    ) as SearchDisplay;
  };
  const tuned: Record<string, ViewTuning> = {};
  if (isObject(value.tuned))
    for (const id of all) {
      const own = value.tuned[id];
      if (!isObject(own)) continue;
      tuned[id] = {
        ...(own.sort === "name" ? { sort: "name" } : {}),
        ...(SECTION_ROW_CHOICES.some((rows) => rows === own.rows)
          ? { rows: own.rows as number }
          : {}),
      };
    }
  const joining = (list: unknown, usual: readonly string[]) => [
    ...known(list, usual),
    ...(Array.isArray(list) ? added.filter((id) => usual.includes(id)) : []),
  ];
  return {
    order: [...order, ...all.filter((id) => !order.includes(id))],
    tabs: joining(value.tabs, defaultSearchLayout.tabs),
    overview: joining(value.overview, defaultSearchLayout.overview),
    saved,
    browse: display("browse"),
    search: display("search"),
    tuned,
  };
}

/** Tabs, Overview and Customize share one order. Each may show only some
 * views, so the shown ones trade places and the rest stay where they are. */
export function arrangeSearch(
  layout: SearchLayout,
  shown: readonly string[],
): SearchLayout {
  const next = [...shown];
  return {
    ...layout,
    order: layout.order.map((id) =>
      shown.includes(id) ? (next.shift() ?? id) : id,
    ),
  };
}

export function saveSearch(
  layout: SearchLayout,
  search: SavedSearch,
): SearchLayout {
  return {
    ...layout,
    saved: [...layout.saved, search].slice(-LIMIT),
    order: [...layout.order, search.id],
    tabs: [...layout.tabs, search.id],
  };
}

export function forgetSearch(layout: SearchLayout, id: string): SearchLayout {
  const without = (ids: readonly string[]) => ids.filter((one) => one !== id);
  return {
    ...layout,
    order: without(layout.order),
    tabs: without(layout.tabs),
    saved: layout.saved.filter((one) => one.id !== id),
  };
}

/** The usual setup again, keeping saved searches. */
export function resetSearchLayout({ saved }: SearchLayout): SearchLayout {
  const ids = saved.map(({ id }) => id);
  return {
    ...defaultSearchLayout,
    saved,
    order: [...defaultSearchLayout.order, ...ids],
    tabs: [...defaultSearchLayout.tabs, ...ids],
  };
}

const unsaved = new Map<string, SearchLayout>();
const listeners = new Set<() => void>();

/** The layout kept on this device for one account in one community. A change
 * that can't be saved still applies until the app closes. */
export function useSearchLayout(scope: string | undefined) {
  const subscribe = useCallback(
    (listener: () => void) => {
      listeners.add(listener);
      const stop = scope && subscribeView(scope, () => listener(), KEY);
      return () => {
        listeners.delete(listener);
        if (stop) stop();
      };
    },
    [scope],
  );
  const revision = useSyncExternalStore(subscribe, () =>
    scope ? viewRevision(scope, KEY) : undefined,
  );
  const pending = useSyncExternalStore(subscribe, () =>
    unsaved.get(scope ?? ""),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: The revision says when to read again.
  const saved = useMemo(
    () => parseSearchLayout(scope && readView<unknown>(scope, KEY, null)),
    [scope, revision],
  );
  const change = (next: SearchLayout) => {
    const partition = scope ?? "";
    unsaved.delete(partition);
    if (scope && writeView(scope, KEY, next)) return;
    unsaved.set(partition, next);
    for (const listener of listeners) listener();
  };
  return [pending ?? saved, change] as const;
}
