/** Below this grid width (in rem) the category bar and labelled actions do
 * not fit, so the picker drops the bar and shows Add emoji as an icon. */
const SPACIOUS_GRID_REM = 18;

export const spaciousGrid = (gridWidth: number, rootFontSize: number) =>
  gridWidth >= SPACIOUS_GRID_REM * rootFontSize;

export const rootFontSize = (document: Document) =>
  Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

/** The composer picker sits above the whole form so it covers no draft. When
 * a tall draft leaves too little room for the panel (`--picker-panel-height`
 * in Emoji.module.css, plus the popup's border, 16px collision padding and 4px
 * offset), it overlaps the draft only as far as it must, never past the trigger. */
export const composerAnchor = (form: Element, trigger: Element) => ({
  contextElement: form,
  getBoundingClientRect() {
    const box = form.getBoundingClientRect();
    // A hidden toolbar (recording a voice note) leaves no trigger to clamp to.
    if (!trigger.getClientRects().length) return box;
    const room =
      Math.min(26 * rootFontSize(document), 0.55 * window.innerHeight) + 22;
    const top = Math.min(
      trigger.getBoundingClientRect().top,
      Math.max(box.top, room),
    );
    return new DOMRect(box.x, top, box.width, box.bottom - top);
  },
});
