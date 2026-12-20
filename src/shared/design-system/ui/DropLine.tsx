/**
 * Where a dragged item will land: a straight bar with round ends, drawn on the
 * edge of the item it lands beside. Place it inside that item; the item must be
 * positioned so the line can sit on its edge. It's for drags that move things
 * between lists or sections; to order one list, use `Reorder`.
 */
export function DropLine({
  edge,
  orientation = "horizontal",
}: {
  /** The item edge the dragged item lands at: before is the top (or start). */
  edge: "before" | "after";
  /** Horizontal for lists and cards, vertical for tabs. */
  orientation?: "horizontal" | "vertical";
}) {
  return (
    <span
      className="buzz-drop-line"
      data-edge={edge}
      data-orientation={orientation}
      aria-hidden="true"
    />
  );
}
