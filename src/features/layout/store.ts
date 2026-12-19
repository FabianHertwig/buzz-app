import { useSyncExternalStore } from "react";
import { readView, writeView } from "../../shared/view-state";
import { parseOpenTarget } from "../navigation/targets";
import {
  isPaneTarget,
  parseLayout,
  singlePane,
  type Layout,
  type PaneTarget,
} from "./model";

const KEY = "pane-layout.v1";

function parseTarget(value: unknown): PaneTarget | undefined {
  try {
    const target = parseOpenTarget(value);
    return isPaneTarget(target) ? target : undefined;
  } catch {
    return undefined;
  }
}

export type LayoutStore = Readonly<{
  get(): Layout;
  set(next: Layout | ((current: Layout) => Layout)): void;
  subscribe(listener: () => void): () => void;
  /** Show another workspace's saved layout, or a single pane. */
  rescope(scope: string | undefined): void;
}>;

/** The pane row's layout. The main window saves it per community and
 * viewer workspace; a pop-out window keeps it in memory. */
export function createLayoutStore(
  scope: string | undefined,
  persist = true,
): LayoutStore {
  let current = scope ? load(scope, persist) : singlePane();
  let currentScope = scope;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    get: () => current,
    set(next) {
      const value = typeof next === "function" ? next(current) : next;
      if (value === current) return;
      current = value;
      if (persist && currentScope)
        try {
          writeView(currentScope, KEY, value);
        } catch {
          // The row still works for this session.
        }
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    rescope(scope) {
      if (scope === currentScope) return;
      currentScope = scope;
      current = scope ? load(scope, persist) : singlePane();
      notify();
    },
  };
}

function load(scope: string, persist: boolean): Layout {
  if (!persist) return singlePane();
  return parseLayout(readView(scope, KEY, null), parseTarget) ?? singlePane();
}

export function useLayout(store: LayoutStore) {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
