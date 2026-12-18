/**
 * Keeps a row's overlay slot over the space its name reserves, so controls
 * that follow the name sit beside the row's button instead of inside it.
 * `space` names the reserved element's data attribute. With `matchWidth`,
 * the slot also takes the space's width, so its contents shrink with it.
 */
export function placeAfterName(
  slot: HTMLElement,
  space: string,
  { matchWidth = false }: { matchWidth?: boolean } = {},
) {
  const row = slot.parentElement;
  const reserved = row?.querySelector<HTMLElement>(`[${space}]`);
  const name = reserved?.parentElement;
  if (!row || !reserved || !name) return () => {};
  let placed = false;
  const measure = () => {
    // A hovered control holds still: revealed row actions would otherwise move
    // it out from under the pointer. It catches up when the pointer leaves.
    // A slot not yet placed sits wherever it falls, so it always moves.
    if (placed && slot.matches(":hover")) return;
    const rect = reserved.getBoundingClientRect();
    // A hidden space has no box: keep the last place rather than move the
    // slot, and any focusable control in it, to the viewport's origin. It
    // catches up when the space shows, which resizes it.
    if (!rect.width && !rect.height) return;
    const box = row.getBoundingClientRect();
    // Layout pixels: a transformed sidebar scales both boxes alike.
    const scale = row.offsetWidth ? box.width / row.offsetWidth : 1;
    slot.style.left = `${(rect.left - box.left) / scale}px`;
    slot.style.top = `${(rect.top + rect.height / 2 - box.top) / scale}px`;
    if (matchWidth) slot.style.width = `${rect.width / scale}px`;
    placed = true;
  };
  measure();
  slot.addEventListener("pointerleave", measure);
  if (typeof ResizeObserver === "undefined")
    return () => slot.removeEventListener("pointerleave", measure);
  // The space moves only as the label, the name, the row or the space resizes.
  // The label matters alone when revealed actions shrink an already truncated
  // name: the hover reserve is a margin, outside the space's observed box.
  const observer = new ResizeObserver(measure);
  const label = name.firstElementChild;
  for (const target of [row, name, reserved, ...(label ? [label] : [])])
    observer.observe(target);
  return () => {
    slot.removeEventListener("pointerleave", measure);
    observer.disconnect();
  };
}
