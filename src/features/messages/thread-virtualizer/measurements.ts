import type { ThreadGeometry } from "./geometry";

export type ThreadMeasurementSync = {
  added: Map<string, HTMLElement>;
  extrasChanged: boolean;
};

export type ThreadMeasurements = {
  readonly delivering: boolean;
  sync(): ThreadMeasurementSync;
  ingest(
    layout: ThreadGeometry,
    all: boolean,
    entries?: readonly ResizeObserverEntry[],
    added?: ReadonlyMap<string, HTMLElement>,
  ): void;
};

/**
 * Single ResizeObserver feeding the scroll controller all thread geometry.
 *
 * Topology invariant: NEVER observe `rowsContainer` (`[data-thread-rows]`) or
 * `list` (`<ol>`), because writing `list.style.height` mutates both and triggers
 * `ResizeObserver loop completed with undelivered notifications`.
 * Instead observe:
 * 1. `pane` (the scroll viewport)
 * 2. Every direct child of `rowsContainer` except `list` (intro, root, older-page status, setup, typing)
 * 3. Every direct non-`rowsContainer` flow child of `pane` (notices, `endElement`)
 * 4. Every `<li data-owner>` direct child of `list` (deferring `.observe()` across RO delivery)
 */
export function watchThreadMeasurements(
  pane: HTMLElement,
  rowsContainer: HTMLElement,
  list: HTMLElement,
  endElement: HTMLElement | null,
  nodes: Map<string, HTMLElement>,
  deliver: (entries: readonly ResizeObserverEntry[]) => void,
  signal: AbortSignal,
): ThreadMeasurements {
  let delivering = false;
  let frame = 0;
  const pending = new Set<HTMLElement>();
  const extras = new Set<HTMLElement>();

  const observer =
    typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver((entries) => {
          delivering = true;
          try {
            deliver(entries ?? []);
          } finally {
            delivering = false;
          }
        });

  const observe = (node: HTMLElement) => {
    observer?.observe(node, { box: "border-box" });
  };
  const unobserve = (node: HTMLElement) => {
    observer?.unobserve?.(node);
  };

  observe(pane);

  const syncExtras = () => {
    const nextExtras = new Set<HTMLElement>();
    for (const child of rowsContainer.children) {
      if (child instanceof HTMLElement && child !== list) {
        nextExtras.add(child);
        // An unheld `<HeldRoot>` wraps the root row in `display: contents`
        // boxes that generate no ResizeObserver box, so observe its direct
        // children once revealed. Skip while `[data-held-root]` hides it.
        const threadRoot = child.hasAttribute("data-thread-root")
          ? child
          : child.firstElementChild?.hasAttribute("data-thread-root")
            ? child.firstElementChild
            : null;
        if (
          threadRoot instanceof HTMLElement &&
          !threadRoot.hasAttribute("data-held-root")
        ) {
          for (const rootChild of threadRoot.children) {
            if (rootChild instanceof HTMLElement && rootChild !== list) {
              nextExtras.add(rootChild);
            }
          }
        }
      }
    }
    for (const child of pane.children) {
      if (
        child instanceof HTMLElement &&
        child !== rowsContainer &&
        child !== list &&
        !child.querySelector("[data-jump-to-latest]")
      ) {
        nextExtras.add(child);
      }
    }
    if (
      endElement &&
      endElement !== pane &&
      endElement !== rowsContainer &&
      endElement !== list
    ) {
      nextExtras.add(endElement);
    }

    let changed = false;
    for (const node of extras) {
      if (nextExtras.has(node)) continue;
      unobserve(node);
      pending.delete(node);
      extras.delete(node);
      changed = true;
    }
    for (const node of nextExtras) {
      if (extras.has(node)) continue;
      extras.add(node);
      changed = true;
      if (delivering) pending.add(node);
      else observe(node);
    }
    return changed;
  };

  // Watch direct child additions/removals on rowsContainer (shallow only, never
  // subtree or list height) so non-React sibling insertions/removals above or
  // below <ol> are observed and reconciled immediately without observing
  // rowsContainer itself with ResizeObserver.
  const childObserver =
    typeof MutationObserver === "undefined"
      ? undefined
      : new MutationObserver(() => {
          if (signal.aborted) return;
          if (!syncExtras()) return;
          schedulePending();
          deliver([]);
        });
  childObserver?.observe(rowsContainer, { childList: true });

  signal.addEventListener(
    "abort",
    () => {
      childObserver?.disconnect();
      observer?.disconnect?.();
      cancelAnimationFrame(frame);
      frame = 0;
      pending.clear();
      extras.clear();
      nodes.clear();
    },
    { once: true },
  );

  const schedulePending = () => {
    if (!pending.size || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (signal.aborted) {
        pending.clear();
        return;
      }
      for (const node of pending) {
        if (node.isConnected) observe(node);
      }
      pending.clear();
    });
  };

  return {
    get delivering() {
      return delivering;
    },

    sync() {
      // 1. Sync dynamic surrounding siblings (never rowsContainer or list).
      const extrasChanged = syncExtras();

      // 2. Sync mounted `<li data-owner>` direct children of `list`.
      const added = new Map<string, HTMLElement>();
      for (const [id, node] of nodes) {
        if (node.parentElement === list && node.dataset.owner === id) continue;
        unobserve(node);
        pending.delete(node);
        nodes.delete(id);
      }
      for (const node of list.children) {
        if (!(node instanceof HTMLElement)) continue;
        const id = node.dataset.owner;
        if (id === undefined || nodes.get(id) === node) continue;
        nodes.set(id, node);
        added.set(id, node);
        if (delivering) pending.add(node);
        else observe(node);
      }

      // The controller measures added rows synchronously in this commit; register
      // their continuous RO observations after the current delivery depth clears.
      schedulePending();
      return { added, extrasChanged };
    },

    ingest(
      layout: ThreadGeometry,
      all: boolean,
      entries?: readonly ResizeObserverEntry[],
      added?: ReadonlyMap<string, HTMLElement>,
    ) {
      if (all) {
        for (const [id, node] of nodes) {
          layout.measure(id, node.getBoundingClientRect().height);
        }
        return;
      }
      if (!entries) {
        for (const [id, node] of added ?? []) {
          layout.measure(id, node.getBoundingClientRect().height);
        }
        return;
      }
      if (entries.length === 0) {
        // Test stubs may invoke ResizeObserver callbacks with 0 args.
        for (const [id, node] of nodes) {
          layout.measure(id, node.getBoundingClientRect().height);
        }
        return;
      }
      for (const entry of entries) {
        const node = entry.target;
        if (!(node instanceof HTMLElement)) continue;
        const id = node.dataset.owner;
        if (id !== undefined && nodes.get(id) === node) {
          layout.measure(
            id,
            entry.borderBoxSize?.[0]?.blockSize ??
              node.getBoundingClientRect().height,
          );
        }
      }
    },
  };
}
