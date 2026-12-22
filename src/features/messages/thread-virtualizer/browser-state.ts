import {
  findAdjacentSelectableIndices,
  findFirstSelectableIndex,
  type ThreadGeometry,
} from "./geometry";
import { ownerElement } from "./landmark";
import type { LayoutItem } from "./types";

/**
 * Monitors native scroll motion and settles after 150ms of quiet plus 2
 * stationary animation frames, with a 500ms watchdog at scroll edges.
 * A held primary pointer, active touch, or changing scrollTop vetoes settlement.
 */
export function watchThreadMotion(
  pane: HTMLElement,
  input: () => void,
  settle: (generation: number) => void,
  signal: AbortSignal,
): (intent: number) => void {
  let wheel = 0;
  let offset = 0;
  let timer = 0;
  let raf = 0;
  let touches = 0;
  let pending = false;
  let generation = 0;
  const pointers = new Set<number>();

  const delay = () => {
    const edge =
      pane.scrollTop <= 0 ||
      pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 1;
    const deadline = Math.max(wheel, offset) + 150;
    return (
      (edge ? Math.min(deadline, offset + 500) : deadline) - performance.now()
    );
  };

  const check = () => {
    if (
      timer ||
      raf ||
      !pending ||
      pointers.size ||
      touches ||
      signal.aborted
    ) {
      return;
    }
    timer = window.setTimeout(
      () => {
        timer = 0;
        if (signal.aborted) return;
        if (delay() > 0 || pointers.size || touches) return check();
        raf = requestAnimationFrame(() => {
          if (signal.aborted) {
            raf = 0;
            return;
          }
          const before = pane.scrollTop;
          const started = generation;
          raf = requestAnimationFrame(() => {
            raf = 0;
            if (signal.aborted) return;
            if (pane.scrollTop !== before) offset = performance.now();
            if (
              started !== generation ||
              delay() > 0 ||
              pointers.size ||
              touches
            ) {
              return check();
            }
            pending = false;
            settle(started);
          });
        });
      },
      Math.max(0, Math.ceil(delay())),
    );
  };

  const options = { signal, passive: true };
  pane.addEventListener("scrollend", check, options);
  pane.addEventListener(
    "wheel",
    () => {
      wheel = performance.now();
      input();
    },
    options,
  );
  pane.addEventListener(
    "pointerdown",
    (e) => {
      if (e.button === 0) pointers.add(e.pointerId);
      input();
    },
    options,
  );
  const release = (e: PointerEvent) => {
    pointers.delete(e.pointerId);
    check();
  };
  window.addEventListener("pointerup", release, options);
  window.addEventListener("pointercancel", release, options);
  const clearPointers = () => {
    pointers.clear();
    check();
  };
  for (const event of ["blur", "contextmenu", "dragstart"]) {
    window.addEventListener(event, clearPointers, options);
  }
  window.addEventListener(
    "pointermove",
    (e) => {
      if (!e.buttons) clearPointers();
    },
    options,
  );
  const touch = (e: TouchEvent) => {
    touches = e.touches?.length ?? 0;
    if (touches || e.type === "touchmove") input();
    else check();
  };
  for (const event of [
    "touchstart",
    "touchmove",
    "touchend",
    "touchcancel",
  ] as const) {
    pane.addEventListener(event, touch, options);
  }

  signal.addEventListener(
    "abort",
    () => {
      window.clearTimeout(timer);
      timer = 0;
      cancelAnimationFrame(raf);
      raf = 0;
      pending = false;
      pointers.clear();
    },
    { once: true },
  );

  return (intent: number) => {
    generation = intent;
    offset = performance.now();
    pending = true;
    check();
  };
}

export type PortalFocusHold = Readonly<{
  id: string;
  element: HTMLElement;
}>;

export type BrowserHoldCollector = Readonly<{
  collect: (
    layout: ThreadGeometry,
    ownerOf?: ReadonlyMap<string, string>,
    items?: readonly LayoutItem[],
  ) => Set<number>;
  setPortalFocus: (next: PortalFocusHold | undefined) => void;
}>;

/**
 * Collects browser-owned offscreen focus holds as display-unit indices
 * strictly within `[0, layout.count)`:
 * - Native DOM focus inside `list` (plus ±1 adjacent selectable units so
 *   keyboard stepping never skips across an unmounted gap)
 * - Native DOM focus inside `[data-thread-root]` (holding the first selectable
 *   unit so ArrowDown from the root never skips across an unmounted gap)
 * - Portaled React-tree focus carrying `[data-message-id]` (such as row
 *   overflow and context menus whose popups portal to `document.body`)
 */
export function createBrowserHoldCollector(
  pane: HTMLElement,
  list: HTMLElement,
  onChange: () => void,
  signal: AbortSignal,
): BrowserHoldCollector {
  const doc = pane.ownerDocument;
  let portalFocus: PortalFocusHold | undefined;
  const inThreadRoot = (node: Node | null): boolean => {
    const element = node instanceof Element ? node : node?.parentElement;
    const root = element?.closest<HTMLElement>("[data-thread-root]");
    return (
      !!root &&
      pane.contains(root) &&
      !list.contains(root) &&
      !root.closest("[inert], [hidden], [data-held-root]")
    );
  };
  let rootFocused = inThreadRoot(doc.activeElement);

  list.addEventListener("focusin", onChange, { signal });
  list.addEventListener(
    "focusout",
    () => {
      queueMicrotask(() => {
        if (!signal.aborted) onChange();
      });
    },
    { signal },
  );
  pane.addEventListener(
    "focusin",
    (event) => {
      const next = inThreadRoot(event.target as Node | null);
      if (next !== rootFocused) {
        rootFocused = next;
        onChange();
      }
    },
    { signal },
  );
  pane.addEventListener(
    "focusout",
    (event) => {
      if (!rootFocused && !inThreadRoot(event.target as Node | null)) return;
      queueMicrotask(() => {
        if (signal.aborted) return;
        const next = inThreadRoot(doc.activeElement);
        if (next !== rootFocused) {
          rootFocused = next;
          onChange();
        }
      });
    },
    { signal },
  );
  const checkPortalFocus = () => {
    if (!portalFocus) return;
    if (
      !portalFocus.element.isConnected ||
      !portalFocus.element.contains(doc.activeElement)
    ) {
      portalFocus = undefined;
      onChange();
    }
  };
  doc.addEventListener("focusin", checkPortalFocus, { signal });
  doc.addEventListener(
    "focusout",
    () => {
      if (!portalFocus) return;
      queueMicrotask(() => {
        if (!signal.aborted) checkPortalFocus();
      });
    },
    { signal },
  );
  signal.addEventListener(
    "abort",
    () => {
      portalFocus = undefined;
      rootFocused = false;
    },
    { once: true },
  );

  const collect = (
    layout: ThreadGeometry,
    ownerOf?: ReadonlyMap<string, string>,
    items?: readonly LayoutItem[],
  ) => {
    const holds = new Set<number>();
    const count = layout.count;
    if (count === 0) return holds;

    // 1. Native DOM focus hold (plus ±1 adjacent selectable units).
    const active = doc.activeElement;
    const focusedOwner = ownerElement(active);
    const focusedId = focusedOwner?.dataset.owner;
    if (focusedOwner && focusedId && list.contains(focusedOwner)) {
      const idx = layout.indexOf(focusedId);
      if (idx !== undefined && idx >= 0 && idx < count) {
        holds.add(idx);
        if (items && items.length === count) {
          for (const neighbor of findAdjacentSelectableIndices(items, idx)) {
            holds.add(neighbor);
          }
        } else {
          if (idx > 0) holds.add(idx - 1);
          if (idx + 1 < count) holds.add(idx + 1);
        }
      }
    } else if (inThreadRoot(active)) {
      const first =
        items && items.length === count ? findFirstSelectableIndex(items) : 0;
      if (first !== undefined && first >= 0 && first < count) {
        holds.add(first);
      }
    }

    // 2. Portaled React-tree focus hold (e.g. row overflow / context menus).
    if (portalFocus) {
      if (
        portalFocus.element.isConnected &&
        portalFocus.element.contains(active)
      ) {
        const ownerId = ownerOf?.get(portalFocus.id) ?? portalFocus.id;
        const idx = layout.indexOf(ownerId);
        if (idx !== undefined && idx >= 0 && idx < count) holds.add(idx);
      } else {
        portalFocus = undefined;
      }
    }

    return holds;
  };

  return {
    collect,
    setPortalFocus: (next) => {
      if (
        portalFocus?.id === next?.id &&
        portalFocus?.element === next?.element
      ) {
        return;
      }
      portalFocus = next;
      onChange();
    },
  };
}
