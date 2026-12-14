const unavailable = '[hidden], [inert], [aria-hidden="true"]';

/** The topmost available modal: the last open one in document order. One
 * that is animating closed keeps `aria-modal` until it is gone, and no longer
 * counts. */
export function activeModal(document: Document) {
  return [
    ...document.querySelectorAll(
      '[aria-modal="true"]:not([data-ending-style]), dialog[open]',
    ),
  ]
    .filter((candidate) => !candidate.closest(unavailable))
    .at(-1);
}

/** Whether a modal the element is not in is on top of it, such as media
 * opened from inside a dialog. Escape then belongs to that modal. */
export function behindModal(element: Element | null) {
  const modal = !!element && activeModal(element.ownerDocument);
  return !!modal && !modal.contains(element);
}

/**
 * Native top-layer hover surfaces paint above ordinary portals regardless of
 * z-index. Reuse popup semantics and Base UI's rendered lifetime, not a second
 * overlay registry. Inline lists, toasts and supplemental previews aren't popups.
 * The element's `own` popup, and popups nested in its portal, don't cover it.
 * A popup marked `data-overlay-ambient` floats beside ongoing work, as a tour
 * does, and covers nothing.
 */
export function behindActiveOverlay(element: Element, own?: Element | null) {
  const document = element.ownerDocument;
  const candidates = document.querySelectorAll(
    '[aria-modal="true"], dialog[open], [role="menu"], [role="listbox"], [role="dialog"]',
  );
  if (candidates.length === 0) return false;
  let modal: Element | undefined;
  const popups: Element[] = [];
  for (const candidate of candidates) {
    if (
      (candidate.getAttribute("aria-modal") === "true" ||
        (candidate.tagName === "DIALOG" && candidate.hasAttribute("open"))) &&
      !candidate.closest(unavailable)
    )
      modal = candidate;
    const role = candidate.getAttribute("role");
    if (role === "menu" || role === "listbox" || role === "dialog")
      popups.push(candidate);
  }
  if (modal && !modal.contains(element)) return true;
  if (popups.length === 0) return false;
  const owned = own?.closest("[data-base-ui-portal]") ?? own;

  let triggers: Element[] | undefined;
  return popups.some((popup) => {
    if (
      popup.contains(element) ||
      owned?.contains(popup) ||
      popup.closest(
        `${unavailable}, [popover="manual"], [data-overlay-ambient]`,
      )
    )
      return false;
    const portal = popup.closest("[data-base-ui-portal]");
    // Nested Base UI portals stay in their parent's portal. Allow a preview
    // inside the active interaction, not a background preview over its menu.
    if (portal?.contains(element)) return false;
    // A Select's listbox lives inside its presentation popup. Don't mistake an
    // inline list inside a larger dialog for another overlay.
    const surface = popup.closest("[data-open]");
    const positioned =
      surface === popup || surface?.getAttribute("role") === "presentation";
    // Base UI marks interactive popups open; closing surfaces no longer own
    // interaction or focus. Custom completions expose an accessible owner link.
    if (portal && positioned) return true;
    if (!popup.id) return false;
    if (!triggers)
      triggers = [
        ...document.querySelectorAll("[aria-haspopup][aria-controls]"),
      ];
    return triggers.some(
      (trigger) =>
        trigger.getAttribute("aria-expanded") !== "false" &&
        trigger.getAttribute("aria-controls")?.split(/\s+/).includes(popup.id),
    );
  });
}

/** Open/close need not move focus or the pointer; watch the existing DOM state. */
export function observeOverlays(update: () => void) {
  const observer = new MutationObserver(update);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: [
      "aria-modal",
      "aria-hidden",
      "inert",
      "hidden",
      "open",
      "aria-expanded",
      "aria-haspopup",
      "aria-controls",
      "data-open",
      "data-closed",
    ],
  });
  return () => observer.disconnect();
}
