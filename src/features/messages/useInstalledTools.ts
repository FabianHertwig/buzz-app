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
  '[aria-expanded="true"], [aria-pressed="true"], dialog[open]';
const buttonSelector = 'button, [role="button"]';
const popupSelector =
  'dialog, [popover], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';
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

/** What `slot` draws to press, without what is in a popup of its own. */
const buttons = (slot: Element) =>
  [...slot.querySelectorAll<HTMLElement>(buttonSelector)].filter((button) => {
    const popup = button.closest(popupSelector);
    return (
      (!popup || popup === slot || !slot.contains(popup)) && drawn(button, slot)
    );
  });

/** Whether an installed tool draws a button the menu's row could press. */
export const drawsButton = (slot: Element) => buttons(slot).length > 0;

const enabled = (button: Element) =>
  !button.matches(":disabled") &&
  button.getAttribute("aria-disabled") !== "true";

const enabledButton = (slot: Element) => buttons(slot).find(enabled);

const words = (text: string | null | undefined) =>
  text?.replace(/\s+/g, " ").trim() ?? "";

function contentName(node: Node, slot: Element): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (
    !(node instanceof Element) ||
    node.getAttribute("aria-hidden") === "true" ||
    !drawn(node, slot)
  )
    return "";
  return (
    node.getAttribute("aria-label") ||
    node.getAttribute("alt") ||
    [...node.childNodes].map((child) => contentName(child, slot)).join(" ")
  );
}

/** What a screen reader calls a button. */
function buttonName(button: Element, slot: Element) {
  const labels = (button.getAttribute("aria-labelledby") ?? "")
    .split(/\s+/)
    .map((id) => (id && document.getElementById(id)?.textContent) || "");
  return (
    words(labels.join(" ")) ||
    words(contentName(button, slot)) ||
    words(button.getAttribute("title"))
  );
}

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
  [...slot.querySelectorAll(openSelector)].some((item) => drawn(item, slot)) ||
  [...slot.querySelectorAll('[role="alert"]')].some(
    (alert) => !!alert.textContent?.trim() && drawn(alert, slot),
  );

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

/** A button an installed tool draws, as its menu row presents it. */
export type InstalledButton = Readonly<{
  index: number;
  name: string;
  disabled: boolean;
}>;
type Press = Readonly<{
  id: string;
  action: InstalledButton;
  button: HTMLElement;
}>;
type Installed = Readonly<{
  out: readonly string[];
  rows: ReadonlyMap<string, readonly InstalledButton[]>;
}>;
const idle: Installed = { out: [], rows: new Map() };
const sameRows = (a: Installed["rows"], b: Installed["rows"]) =>
  a.size === b.size &&
  [...a].every(([id, row]) => {
    const other = b.get(id);
    return (
      other?.length === row.length &&
      row.every((button, index) => {
        const now = other[index];
        return button.name === now?.name && button.disabled === now.disabled;
      })
    );
  });
const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/**
 * The installed plugins' tools of a toolbar, which only draw their own button:
 * a folded one stays mounted but hidden, and the menu has a row to press each
 * button it draws. Each tool's part of the row is marked `data-installed-tool`.
 *
 * `out` are the tools in use, which the fold leaves on the row: one that shows
 * something of its own (see `inUse`), whether its row, its button or its
 * keyboard shortcut started it, and then until its popup has faded out and
 * focus has left it too. `rows` are the buttons each draws, in order. `press`
 * brings a folded tool back and presses one of them; a tool that opens nothing
 * leaves again before a frame paints. One that opens something without taking
 * focus gets it on that button, so the keyboard goes on from there as on a wide
 * row, and leaves as that closes. The toolbar and the dialog both fall back to
 * the draft if neither the tool nor More tools is available.
 */
export function useInstalledTools(
  row: RefObject<HTMLElement | null>,
  /** Whether the toolbar has any installed tools to follow. */
  active: boolean,
  draft: RefObject<HTMLElement | null>,
) {
  const [state, setState] = useState(idle);
  const latest = useRef(state);
  // A plugin can replace its buttons on every render. Keep the elements
  // current without making their identity drive another render.
  const live = useRef(new Map<string, HTMLElement[]>());
  const pressing = useRef<string | undefined>(undefined);
  /** The last tool button pressed, until its tool opens something or the person goes
   * on to something else first: a tool may load before it opens. */
  const awaited = useRef<
    | {
        pick: Press;
        slot: Element;
        /** Only a press from More tools needs to lend focus. */
        before?: HTMLElement[];
      }
    | undefined
  >(undefined);
  /** The button that got focus as its tool opened, until pressed directly. */
  const lent = useRef<HTMLElement | undefined>(undefined);
  // Escape can return to More tools just before a resize removes it.
  // Keep the action for the fold's focus recovery until the person moves on.
  const returning = useRef<Press | undefined>(undefined);
  /** The id of the popup each tool last had open: it is drawn elsewhere, and
   * hands focus back to its button only once it has faded out. `undefined`
   * once it has gone, until the frame after, when that has happened. */
  const popups = useRef(new Map<string, string | undefined>());
  const fading = useRef<MutationObserver | undefined>(undefined);
  const soon = useRef(() => {});
  const pointer = useRef(false);
  // Resolve the opener at close. More tools stands in for a button
  // still folded away. If both have gone, return to the draft.
  const focusTarget = useCallback(
    (folded: boolean, pick: Press | undefined) => {
      if (pick) {
        const { id, action } = pick;
        // A button can update its label (for example a task count). Only
        // a replacement needs to match the original position and name.
        const current = live.current.get(id);
        const button = current?.includes(pick.button)
          ? pick.button
          : current?.[action.index];
        const slot = button?.closest(slotSelector);
        if (
          button &&
          slot &&
          row.current?.contains(slot) &&
          shown(slot) &&
          enabled(button) &&
          drawn(button, slot) &&
          (button === pick.button || buttonName(button, slot) === action.name)
        )
          return button;
      }
      const more = folded
        ? row.current?.querySelector<HTMLElement>(
            "[data-tool-menu]:not([hidden])",
          )
        : null;
      return more ?? draft.current;
    },
    [row, draft],
  );
  const focusToolbar = useCallback(
    (folded = true) => {
      focusTarget(folded, returning.current)?.focus();
    },
    [focusTarget],
  );
  const recoverFocus = useCallback(() => {
    // A dialog hands focus back as it closes, perhaps to what just left.
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body) focusToolbar();
    });
  }, [focusToolbar]);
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
    const pending = awaited.current;
    awaited.current = undefined;
    if (!pending?.before) return;
    const { pick, slot, before } = pending;
    let button = pick.button;
    // A toggle may replace its button (Record → Stop). Follow that action,
    // never a neighbouring button that merely moved into its place.
    if (!slot.contains(button)) {
      const replacement = buttons(slot)[before.indexOf(button)];
      if (!replacement || before.includes(replacement)) return;
      button = replacement;
    }
    if (!button.isConnected || !enabled(button)) return;
    // Into its popup, which hands it back to the button.
    const popup = popups.current.get(pick.id);
    if (
      popup &&
      document.getElementById(popup)?.contains(document.activeElement)
    ) {
      lent.current = button;
      return;
    }
    // Unless the tool moved focus itself, inside it or elsewhere.
    if (movedOn()) return;
    lent.current = button;
    button.focus();
  }, [movedOn]);
  /** Whether the popup a tool had open is still on its way out. */
  const closing = useCallback((id: string, settled: boolean) => {
    const popup = popups.current.get(id);
    const element = popup ? document.getElementById(popup) : null;
    if (element?.matches(popupSelector) && drawn(element, document.body))
      return true;
    if (!popups.current.has(id)) return false;
    if (settled && !popup) {
      popups.current.delete(id);
      return false;
    }
    popups.current.set(id, undefined);
    soon.current();
    return true;
  }, []);
  const check = useCallback(
    (settled = false) => {
      const before = latest.current;
      const out: string[] = [];
      const rows = new Map<string, readonly InstalledButton[]>();
      live.current.clear();
      let fades = false;
      const slots = new Map<string, Element>();
      let opened = false;
      for (const slot of row.current?.querySelectorAll(slotSelector) ?? []) {
        const id = slot.getAttribute("data-fold-slot");
        if (!id) continue;
        slots.set(id, slot);
        const was = before.out.includes(id);
        const opener = [
          ...slot.querySelectorAll('[aria-expanded="true"][aria-controls]'),
        ].find((item) => drawn(item, slot));
        const popup = opener?.getAttribute("aria-controls");
        if (popup) popups.current.set(id, popup);
        const open = inUse(slot);
        const fade = !open && closing(id, settled);
        fades ||= fade;
        const used = open || fade;
        if (open && awaited.current?.pick.id === id) opened = true;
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
        const elements = buttons(slot);
        live.current.set(id, elements);
        rows.set(
          id,
          elements.map((element, index) => ({
            index,
            name: buttonName(element, slot),
            disabled: !enabled(element),
          })),
        );
      }
      const pending = awaited.current;
      if (pending && slots.get(pending.pick.id) !== pending.slot)
        awaited.current = undefined;
      for (const id of popups.current.keys())
        if (!slots.has(id)) popups.current.delete(id);
      // A popup goes from wherever it was drawn, so watch everywhere, briefly.
      if (!fades) {
        fading.current?.disconnect();
        fading.current = undefined;
      } else if (!fading.current) {
        fading.current = new MutationObserver(() => check());
        fading.current.observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["hidden", "style", "class"],
        });
      }
      if (same(out, before.out) && sameRows(rows, before.rows)) {
        if (opened) lend();
        return;
      }
      const next = { out, rows };
      latest.current = next;
      const button = lent.current;
      const home = button?.closest(slotSelector);
      const returned = !!home && !out.some((id) => slots.get(id) === home);
      const hadFocus = returned && document.activeElement === button;
      if (returned) lent.current = undefined;
      // Observers and events run outside React: render before a frame paints.
      flushSync(() => setState(next));
      for (const id of out) {
        const slot = slots.get(id);
        if (slot && !before.out.includes(id)) focusDialog(slot);
      }
      // Making a button inert can drop focus during the commit. With room
      // for the tool again, its button is still there and keeps it.
      if (
        hadFocus &&
        !shown(home) &&
        (document.activeElement === button ||
          document.activeElement === document.body)
      )
        focusToolbar();
      else if (before.out.some((id) => !out.includes(id))) recoverFocus();
      if (opened) lend();
    },
    [row, recoverFocus, lend, closing, focusToolbar],
  );
  useLayoutEffect(() => {
    const element = row.current;
    if (!element || !active) {
      const { out } = latest.current;
      latest.current = idle;
      live.current.clear();
      awaited.current = undefined;
      lent.current = undefined;
      returning.current = undefined;
      setState(idle);
      if (out.length) recoverFocus();
      return;
    }
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => check(true));
    };
    soon.current = later;
    const down = (event: PointerEvent) => {
      pointer.current = event.button === 0;
      returning.current = undefined;
      awaited.current = undefined;
    };
    const up = () => {
      pointer.current = false;
      later();
    };
    const focus = () => {
      if ((awaited.current || returning.current) && movedOn()) {
        awaited.current = undefined;
        returning.current = undefined;
      }
    };
    const click = (event: MouseEvent) => {
      if (pressing.current || !(event.target instanceof Element)) return;
      const button = event.target.closest<HTMLElement>(buttonSelector);
      if (!button) return;
      if (lent.current === button) lent.current = undefined;
      // A direct press can open a dialog too. Its button might fold away
      // before Escape, even on browsers that never focus clicked buttons.
      const slot = button.closest(slotSelector);
      const id = slot?.getAttribute("data-fold-slot");
      if (!slot || !id) return;
      const index = live.current.get(id)?.indexOf(button) ?? -1;
      const action = latest.current.rows.get(id)?.[index];
      if (action) awaited.current = { pick: { id, action, button }, slot };
    };
    const look = () => check();
    // Only plugin descendants can change a tool's visibility. The host's
    // own slot moves and formatting animations must not set this off.
    const appearance = new MutationObserver((records) => {
      if (
        records.some(({ target }) =>
          target.parentElement?.closest(slotSelector),
        )
      )
        look();
    });
    const watchSlots = () => {
      appearance.disconnect();
      for (const slot of element.querySelectorAll(slotSelector))
        appearance.observe(slot, {
          subtree: true,
          attributeFilter: ["style", "class"],
        });
    };
    watchSlots();
    const mutations = new MutationObserver((records) => {
      if (
        records.some(
          ({ type, target }) =>
            type === "childList" &&
            !(target instanceof Element && target.closest(slotSelector)),
        )
      )
        watchSlots();
      look();
    });
    mutations.observe(element, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "aria-expanded",
        "aria-pressed",
        "aria-disabled",
        "aria-hidden",
        "aria-label",
        "aria-labelledby",
        "alt",
        "disabled",
        "hidden",
        "open",
        "title",
      ],
    });
    // A popover opens and closes without changing an attribute.
    element.addEventListener("toggle", look, true);
    element.addEventListener("focusout", later);
    element.addEventListener("click", click, true);
    window.addEventListener("focusin", focus);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("blur", up);
    window.addEventListener("contextmenu", up, true);
    window.addEventListener("dragstart", up, true);
    // Rendering is under way here, so the first look waits for its end.
    queueMicrotask(look);
    return () => {
      cancelAnimationFrame(frame);
      fading.current?.disconnect();
      fading.current = undefined;
      popups.current.clear();
      soon.current = () => {};
      pointer.current = false;
      mutations.disconnect();
      appearance.disconnect();
      element.removeEventListener("toggle", look, true);
      element.removeEventListener("focusout", later);
      element.removeEventListener("click", click, true);
      window.removeEventListener("focusin", focus);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("blur", up);
      window.removeEventListener("contextmenu", up, true);
      window.removeEventListener("dragstart", up, true);
    };
  }, [row, active, check, recoverFocus, movedOn]);
  // A plugin dialog has no trigger. Only a dialog opened by this tool's
  // button should override the default focus return.
  const dialogFocus = useCallback(
    (id: string) => {
      const pick = awaited.current?.pick;
      if (pick?.id !== id) return;
      return () => {
        const target = focusTarget(true, pick);
        // The dialog can cancel a return after asking for its target.
        // Track the action only if More tools actually receives focus.
        if (target?.hasAttribute("data-tool-menu") && !movedOn()) {
          const remember = () => {
            returning.current = pick;
          };
          target.addEventListener("focus", remember, { once: true });
          requestAnimationFrame(() =>
            target.removeEventListener("focus", remember),
          );
        }
        return target ?? false;
      };
    },
    [focusTarget, movedOn],
  );
  const press = useCallback(
    (id: string, action: InstalledButton) => {
      const slot = live.current.get(id)?.[action.index]?.closest(slotSelector);
      if (!slot || !row.current?.contains(slot)) return;
      pressing.current = id;
      awaited.current = undefined;
      try {
        // The row makes room first, so the button is where its popup opens.
        check();
        // Making room can itself replace the button. Press only the
        // action that was picked, never a neighbour that moved into place.
        const before = buttons(slot);
        const button = before[action.index];
        if (
          !button?.isConnected ||
          !enabled(button) ||
          buttonName(button, slot) !== action.name
        )
          return;
        awaited.current = { pick: { id, action, button }, slot, before };
        button.click();
      } finally {
        // React renders what the press opened in a microtask before this one.
        queueMicrotask(() => {
          pressing.current = undefined;
          check();
        });
      }
    },
    [check, row],
  );
  return { ...state, press, dialogFocus, focusToolbar };
}
