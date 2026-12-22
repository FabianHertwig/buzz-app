import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { focusMovedAwayFromPopup } from "../../shared/design-system/ui/finalFocus";

const slotSelector = "[data-installed-tool]";
const openSelector =
  '[aria-expanded="true"], [aria-pressed="true"], dialog[open], [role="alert"]:not(:empty)';
const buttonSelector = 'button, [role="button"]';
const fieldSelector =
  'input:not([type="hidden"]):not(:disabled), textarea:not(:disabled), [contenteditable="true"]';

/** Whether `element` would draw if its slot did, so only what the tool itself
 * hides counts. A folded slot is hidden with `visibility: collapse`, which its
 * contents inherit, so `hidden` in there is always the tool's own. */
function drawn(element: Element, slot: Element) {
  const { visibility } = getComputedStyle(element);
  if (
    visibility !== "visible" &&
    visibility !== getComputedStyle(slot).visibility
  )
    return false;
  let at: Element | null = element;
  while (at && at !== slot) {
    if (getComputedStyle(at).display === "none") return false;
    at = at.parentElement;
  }
  return true;
}

const shown = (slot: Element) => {
  const { display, visibility } = getComputedStyle(slot);
  return display !== "none" && visibility === "visible";
};

const buttons = (slot: Element) =>
  [...slot.querySelectorAll<HTMLElement>(buttonSelector)].filter((button) =>
    drawn(button, slot),
  );

/** Whether an installed tool draws a button the menu's row could press. */
export const drawsButton = (slot: Element) => buttons(slot).length > 0;

const enabledButton = (slot: Element) =>
  buttons(slot).find(
    (button) =>
      !button.matches(":disabled") &&
      button.getAttribute("aria-disabled") !== "true",
  );

function popoverOpen(slot: Element) {
  // jsdom has no popovers and refuses the selector.
  try {
    return !!slot.querySelector(":popover-open");
  } catch {
    return false;
  }
}

/** Whether the tool shows something of its own: a popup, a dialog, a pressed
 * toggle or an error. What it keeps in a closed popup doesn't count. */
const inUse = (slot: Element) =>
  popoverOpen(slot) ||
  [...slot.querySelectorAll(openSelector)].some((item) => drawn(item, slot));

/** A dialog a hidden tool opened (from its keyboard shortcut) could not take
 * focus as it opened, so give it now that it shows. */
function focusDialog(slot: Element) {
  const dialog = slot.querySelector<HTMLDialogElement>("dialog[open]");
  if (!dialog || dialog.contains(document.activeElement)) return;
  const target =
    dialog.querySelector<HTMLElement>("[autofocus]") ??
    dialog.querySelector<HTMLElement>(fieldSelector) ??
    enabledButton(dialog);
  target?.focus();
}

type Installed = Readonly<{ out: readonly string[]; off: readonly string[] }>;
const idle: Installed = { out: [], off: [] };
const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/**
 * The installed plugins' tools of a toolbar, which only draw their own button:
 * a folded one stays mounted but hidden, and its row in the menu presses that
 * button. Each tool's part of the row is marked `data-installed-tool`.
 *
 * `out` are the tools in use, which the fold leaves on the row: one that shows
 * something of its own (see `inUse`), whether its row, its button or its
 * keyboard shortcut started it, and then until focus has left it too. `off`
 * are those with no enabled button to press. `press` brings a folded tool back
 * and presses its first enabled button; one that opens nothing leaves again
 * before a frame paints. One that opens something without taking focus gets it
 * on that button, so the keyboard goes on from there as on a wide row, and
 * leaves as that closes. `left` is called when one leaves with the focus, for
 * the host to put it somewhere.
 */
export function useInstalledTools(
  row: RefObject<HTMLElement | null>,
  /** Whether the toolbar has any installed tools to follow. */
  active: boolean,
  left: () => void,
) {
  const [state, setState] = useState(idle);
  const latest = useRef(state);
  const pressing = useRef<string | undefined>(undefined);
  /** What `press` pressed, until its tool opens something or the person goes
   * on to something else first: a tool may load before it opens. */
  const awaited = useRef<{ id: string; button: HTMLElement } | undefined>(
    undefined,
  );
  /** The button that got focus as its tool opened, until pressed directly. */
  const lent = useRef<HTMLElement | undefined>(undefined);
  const pointer = useRef(false);
  const leftLatest = useRef(left);
  leftLatest.current = left;
  const recoverFocus = useCallback(() => {
    // A dialog hands focus back as it closes, perhaps to what just left.
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body) leftLatest.current();
    });
  }, []);
  /** Whether focus left the menu, which may still be closing around it. */
  const movedOn = useCallback(
    () =>
      focusMovedAwayFromPopup(
        null,
        row.current?.querySelector("[data-tool-menu]"),
      ),
    [row],
  );
  const lend = useCallback(() => {
    const button = awaited.current?.button;
    awaited.current = undefined;
    // Unless the tool moved focus itself, inside it or elsewhere.
    if (!button?.isConnected || movedOn()) return;
    lent.current = button;
    button.focus();
  }, [movedOn]);
  const check = useCallback(() => {
    const before = latest.current;
    const out: string[] = [];
    const off: string[] = [];
    const slots = new Map<string, Element>();
    let opened = false;
    for (const slot of row.current?.querySelectorAll(slotSelector) ?? []) {
      const id = slot.getAttribute("data-fold-slot");
      if (!id) continue;
      slots.set(id, slot);
      const was = before.out.includes(id);
      const used = inUse(slot);
      if (used && awaited.current?.id === id) opened = true;
      if (
        pressing.current === id ||
        used ||
        // Leaving under a held pointer would move what it is about to click.
        (was &&
          (pointer.current ||
            (slot.contains(document.activeElement) &&
              document.activeElement !== lent.current)))
      )
        out.push(id);
      if (!enabledButton(slot)) off.push(id);
    }
    if (same(out, before.out) && same(off, before.off)) {
      if (opened) lend();
      return;
    }
    const next = { out, off };
    latest.current = next;
    const button = lent.current;
    const home = button?.closest(slotSelector);
    const returned = !!home && !out.some((id) => slots.get(id) === home);
    if (returned) lent.current = undefined;
    // Observers and events run outside React: render before a frame paints.
    flushSync(() => setState(next));
    for (const id of out) {
      const slot = slots.get(id);
      if (slot && !before.out.includes(id)) focusDialog(slot);
    }
    // Browsers drop focus from what is hidden only later. With room for the
    // tool again, its button is still there and keeps it.
    if (returned && document.activeElement === button && !shown(home))
      leftLatest.current();
    else if (before.out.some((id) => !out.includes(id))) recoverFocus();
    if (opened) lend();
  }, [row, recoverFocus, lend]);
  useLayoutEffect(() => {
    const element = row.current;
    if (!element || !active) {
      const { out } = latest.current;
      latest.current = idle;
      awaited.current = undefined;
      lent.current = undefined;
      setState(idle);
      if (out.length) recoverFocus();
      return;
    }
    let frame = 0;
    const soon = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(check);
    };
    const down = () => {
      pointer.current = true;
      awaited.current = undefined;
    };
    const up = () => {
      pointer.current = false;
      soon();
    };
    const focus = () => {
      if (awaited.current && movedOn()) awaited.current = undefined;
    };
    const click = (event: MouseEvent) => {
      if (!pressing.current && lent.current?.contains(event.target as Node))
        lent.current = undefined;
    };
    const mutations = new MutationObserver(check);
    mutations.observe(element, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "aria-expanded",
        "aria-pressed",
        "aria-disabled",
        "disabled",
        "hidden",
        "open",
      ],
    });
    // A popover opens and closes without changing an attribute.
    element.addEventListener("toggle", check, true);
    element.addEventListener("focusout", soon);
    element.addEventListener("click", click, true);
    window.addEventListener("focusin", focus);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    // Rendering is under way here, so the first look waits for its end.
    queueMicrotask(check);
    return () => {
      cancelAnimationFrame(frame);
      pointer.current = false;
      mutations.disconnect();
      element.removeEventListener("toggle", check, true);
      element.removeEventListener("focusout", soon);
      element.removeEventListener("click", click, true);
      window.removeEventListener("focusin", focus);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
  }, [row, active, check, recoverFocus, movedOn]);
  const press = useCallback(
    (id: string) => {
      pressing.current = id;
      awaited.current = undefined;
      try {
        // The row makes room first, so the button is where its popup opens.
        check();
        const slot = [
          ...(row.current?.querySelectorAll(slotSelector) ?? []),
        ].find((item) => item.getAttribute("data-fold-slot") === id);
        const button = slot && enabledButton(slot);
        if (button) awaited.current = { id, button };
        button?.click();
      } finally {
        // React renders what the press opened in a microtask before this one.
        queueMicrotask(() => {
          pressing.current = undefined;
          check();
        });
      }
    },
    [row, check],
  );
  return { ...state, press };
}
