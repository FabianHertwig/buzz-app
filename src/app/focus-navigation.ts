import { focusWithKeyboard } from "../shared/design-system/useKeyboardFocusVisibility";

const PRIMARY = "[data-main-workspace], [data-solo-focus-pane]";
const WORKSPACE = `${PRIMARY}, [data-panel-workspace]`;
const COVERING = `${WORKSPACE}, [data-panel-dock]`;

function available(element: HTMLElement) {
  if (
    element.closest('[hidden], [inert], [aria-hidden="true"]') ||
    !element.getClientRects().length
  )
    return false;
  const bounds = element.getBoundingClientRect();
  const front = document
    .elementsFromPoint(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    )
    .find((hit) => hit.closest(COVERING))
    ?.closest(COVERING);
  // Skip notifications, but include dock content without its own workspace.
  return front === element.closest(COVERING);
}

function workspaces() {
  return Array.from(
    document
      .getElementById("main-content")
      ?.querySelectorAll<HTMLElement>(WORKSPACE) ?? [],
  );
}

function focusedWorkspace() {
  return document.activeElement?.closest<HTMLElement>(WORKSPACE);
}

/** A tool tab without a composer must never redirect typing to another pane. */
export function composerFocusTarget() {
  const main = document.getElementById("main-content");
  return composerIn(
    focusedWorkspace() ?? main?.querySelector<HTMLElement>(PRIMARY) ?? main,
  );
}

function composerIn(root: HTMLElement | null | undefined) {
  return Array.from(
    root?.querySelectorAll<HTMLElement>(
      '[data-tab-focus]:is([role="textbox"], input, textarea)',
    ) ?? [],
  ).find(
    (element) =>
      available(element) &&
      !element.matches(
        '[aria-disabled="true"], [disabled], [readonly], [contenteditable="false"]',
      ),
  );
}

/** Search selects a conversation in main, regardless of its previous focus. */
export function conversationFocusTarget(channelId: string) {
  const conversation = document
    .getElementById("main-content")
    ?.querySelector(`[data-channel-workspace="${CSS.escape(channelId)}"]`);
  const main = conversation?.querySelector<HTMLElement>(PRIMARY);
  return (
    composerIn(main) ??
    [
      ...(main?.querySelectorAll<HTMLElement>("[data-message-scroller]") ?? []),
      ...(main?.querySelectorAll<HTMLElement>("[data-channel-history]") ?? []),
    ].find(available)
  );
}

export function focusKeyboardTarget(target: HTMLElement | undefined) {
  if (!target) return;
  focusWithKeyboard(target);
}

/** Focus a sidebar item and keep it visible inside a scrollable sidebar. */
export function focusSidebarTarget(target: HTMLElement | undefined) {
  if (!target) return;
  focusWithKeyboard(target);
  target.scrollIntoView?.({ block: "nearest" });
}

/** Resume typing in a conversation; tool panes fall back to their selected tab. */
export function paneFocusTarget(pane?: "main" | "side", direction: 1 | -1 = 1) {
  const targets = workspaces()
    .filter(
      (workspace) =>
        !pane ||
        workspace.matches(pane === "main" ? PRIMARY : "[data-panel-workspace]"),
    )
    .map(
      (pane) =>
        composerIn(pane) ??
        pane.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]'),
    )
    .filter((target): target is HTMLElement => !!target && available(target));
  if (pane) return targets[0];
  if (targets.length === 0) return undefined;
  const index = targets.findIndex(
    (target) => target.closest(WORKSPACE) === focusedWorkspace(),
  );
  if (index === -1) return direction === 1 ? targets[0] : targets.at(-1);
  return targets[(index + direction + targets.length) % targets.length];
}

function sidebarContainer() {
  const sidebar =
    document.getElementById("shell-navigation") ??
    document.querySelector<HTMLElement>(
      'nav[aria-label="Subscribed channels"]',
    );
  if (!sidebar || sidebar.closest('[hidden], [inert], [aria-hidden="true"]'))
    return undefined;
  return sidebar;
}

function isUsableSidebarItem(el: HTMLElement) {
  return (
    !el.matches('[disabled], [aria-disabled="true"]') &&
    !el.closest('[hidden], [inert], [aria-hidden="true"]') &&
    (el.checkVisibility?.({ visibilityProperty: true }) ?? true)
  );
}

const SIDEBAR_ROWS =
  "button[data-channel-id], button[data-solo-channel-id], button[data-solo-destination-id], button[data-sidebar-row-id], [data-contribution-body] button:not([aria-haspopup]), [data-contribution-body] a[href]";

/** The active conversation row in the sidebar, else the first visible sidebar item. */
export function sidebarActiveTarget() {
  const sidebar = sidebarContainer();
  if (!sidebar) return undefined;
  const current = [
    ...sidebar.querySelectorAll<HTMLElement>('[aria-current="page"]'),
  ].find(isUsableSidebarItem);
  if (current) return current;
  return [
    ...sidebar.querySelectorAll<HTMLElement>(
      `${SIDEBAR_ROWS}, a[href], button`,
    ),
  ].find(isUsableSidebarItem);
}

/** The next or previous focusable sidebar row without activating it. */
export function sidebarStepTarget(direction: 1 | -1) {
  const sidebar = sidebarContainer();
  if (!sidebar) return undefined;
  const matched = [
    ...sidebar.querySelectorAll<HTMLElement>(SIDEBAR_ROWS),
  ].filter(isUsableSidebarItem);
  const rows =
    matched.length > 0
      ? matched
      : [...sidebar.querySelectorAll<HTMLElement>("a[href], button")].filter(
          isUsableSidebarItem,
        );
  if (rows.length === 0) return undefined;
  const active = document.activeElement;
  if (active instanceof HTMLElement && sidebar.contains(active)) {
    const focusedIndex = rows.findIndex(
      (row) => row === active || row.contains(active),
    );
    if (focusedIndex !== -1) return rows[focusedIndex + direction];
    if (direction === 1) {
      return rows.find(
        (row) =>
          (active.compareDocumentPosition(row) &
            Node.DOCUMENT_POSITION_FOLLOWING) !==
          0,
      );
    }
    return [...rows]
      .reverse()
      .find(
        (row) =>
          (active.compareDocumentPosition(row) &
            Node.DOCUMENT_POSITION_PRECEDING) !==
          0,
      );
  }
  const current = rows.find(
    (row) => row.getAttribute("aria-current") === "page",
  );
  return current ?? (direction === 1 ? rows[0] : rows.at(-1));
}

// Places a click keeps for itself: editing, embedded apps, terminals, overlays,
// find, stateful controls and tab strips (tab selection focuses its content).
const OWNS_CLICK = [
  "input",
  "textarea",
  "select",
  '[contenteditable]:not([contenteditable="false"])',
  "iframe",
  ".xterm",
  "dialog",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tablist"]',
  "search",
  '[role="search"]',
  '[role="slider"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radiogroup"]',
  "[data-open][data-side]",
  '[aria-haspopup]:not([aria-haspopup="false"])[aria-expanded="true"]',
].join(", ");

// A modal open now; one still mounted for its closing motion has let focus go.
const OPEN_MODAL = '[aria-modal="true"]:not([data-closed])';

// Open layers a click outside dismisses; their own close returns focus. A layer
// still mounted for its closing motion has already returned it.
const DISMISSIBLE =
  '[aria-modal="true"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"]:not([data-closed]), [data-open][data-side]';

// The message box's frame: its border, padding and the toolbar around it.
const FRAME = "[data-composer-surface]";

// Controls in the frame keep their own clicks; only its empty space resumes.
const CONTROL = 'button, a[href], label, [role="button"], [role="link"]';

// Containers a click in the frame focuses only as a side effect: the frame
// itself, the pane, or the page's tab panel around it.
const PASSIVE = `${FRAME}, ${COVERING}, #main-content, [id^="shell-page-"][role="tabpanel"]`;

/** Focus a click left on no control, or on a container it only passed through. */
function passiveFocus(active: Element | null) {
  return (
    !active ||
    active === document.body ||
    active === document.documentElement ||
    (active.matches(PASSIVE) && !active.closest(OWNS_CLICK))
  );
}

/**
 * A click on the empty space of a message box's frame or toolbar resumes typing
 * in that message box. Clicks elsewhere, on messages, history or the sidebar,
 * keep the focus they give; ⌘L / Ctrl+L resumes typing from anywhere.
 */
export function installComposerClickFocus() {
  let touch = false;
  let dismissing = false;
  // An IME composition in progress, and whether a press interrupted one.
  let composing = false;
  let interrupted = false;
  let frame: number | undefined;
  const down = (event: PointerEvent) => {
    // A finger or pen tap must not raise an on-screen keyboard.
    touch = event.pointerType === "touch" || event.pointerType === "pen";
    dismissing = !!document.querySelector(DISMISSIBLE);
    // The press itself may end the composition (its editor blurs), so note it
    // now, before focus moves.
    interrupted = composing;
  };
  const cancel = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  };
  // A key pressed before the frame (Escape closing what the click opened, say,
  // while rendering stalls) or focus moved by anything after the click
  // supersedes the click; that focus work stands.
  const key = (event: KeyboardEvent) => {
    // A key outside composition means none is open, even if its end was lost.
    if (!event.isComposing) composing = false;
    cancel();
  };
  const compose = (event: CompositionEvent) => {
    composing = event.type === "compositionstart";
  };
  const click = (event: MouseEvent) => {
    if (
      touch ||
      dismissing ||
      // An incidental click must not carry marked text away from its editor.
      interrupted ||
      composing ||
      // Keyboard activation (detail 0) keeps keyboard focus where it is.
      event.detail === 0 ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const surface = target.closest<HTMLElement>(FRAME);
    if (!surface || target.closest(`${CONTROL}, ${OWNS_CLICK}`)) return;
    cancel();
    // Let the click's own work (opening a popover, say) land first.
    frame = requestAnimationFrame(() => {
      frame = undefined;
      const selection = document.getSelection();
      if (
        !surface.isConnected ||
        // A click that opened a modal leaves focus to it, even before the
        // modal's own focus effect has run.
        document.querySelector(OPEN_MODAL) ||
        (selection && !selection.isCollapsed) ||
        !passiveFocus(document.activeElement)
      )
        return;
      composerIn(surface)?.focus({ preventScroll: true });
    });
  };
  window.addEventListener("pointerdown", down, true);
  window.addEventListener("keydown", key, true);
  window.addEventListener("focusin", cancel, true);
  window.addEventListener("compositionstart", compose, true);
  window.addEventListener("compositionend", compose, true);
  window.addEventListener("click", click);
  return () => {
    window.removeEventListener("pointerdown", down, true);
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("focusin", cancel, true);
    window.removeEventListener("compositionstart", compose, true);
    window.removeEventListener("compositionend", compose, true);
    window.removeEventListener("click", click);
    cancel();
  };
}
