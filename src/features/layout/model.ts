import type { OpenTarget } from "../navigation/targets";

/** What a pane shows: a conversation or a plugin page. Content only; where
 * it sits is the layout's job. */
export type PaneTarget = Extract<OpenTarget, { kind: "conversation" | "page" }>;

/** The main pane shows the app's own navigation and has no target here. */
export const MAIN_PANE = "main";

export type Pane = Readonly<{ id: string; target?: PaneTarget }>;

/** One row of panes. `shares` are flex weights in pane order for panes
 * that fill. `widths` are pixel widths someone dragged a pane to, by pane
 * id; a pane without one sits at its preferred width (or fills). */
export type Layout = Readonly<{
  panes: readonly Pane[];
  shares: readonly number[];
  focused: string;
  widths?: Readonly<Record<string, number>>;
}>;

export type Side = "before" | "after";

export const MAX_PANES = 4;

export const singlePane = (): Layout => ({
  panes: [{ id: MAIN_PANE }],
  shares: [1],
  focused: MAIN_PANE,
});

export function isPaneTarget(target: OpenTarget): target is PaneTarget {
  return target.kind === "conversation" || target.kind === "page";
}

const indexOf = (layout: Layout, id: string) =>
  layout.panes.findIndex((pane) => pane.id === id);

/** Whether `count` panes of at least `min` fit `width` with `gap` between. */
export function fits(count: number, width: number, min: number, gap: number) {
  return count * min + Math.max(0, count - 1) * gap <= width;
}

/** Open `target` in a new pane beside `ref`. The new pane takes an even
 * share and focus; undefined when the row is full. */
export function openBeside(
  layout: Layout,
  ref: string,
  side: Side,
  target: PaneTarget,
  id: string,
): Layout | undefined {
  const at = indexOf(layout, ref);
  if (at < 0 || layout.panes.length >= MAX_PANES) return undefined;
  const index = side === "before" ? at : at + 1;
  const total = layout.shares.reduce((sum, share) => sum + share, 0);
  const share = total / layout.panes.length;
  return {
    ...layout,
    panes: insert(layout.panes, index, { id, target }),
    shares: insert(layout.shares, index, share),
    focused: id,
  };
}

/** Show `target` in pane `id`. The main pane follows navigation instead. */
export function replacePane(
  layout: Layout,
  id: string,
  target: PaneTarget,
): Layout {
  if (id === MAIN_PANE) return { ...layout, focused: id };
  return {
    ...layout,
    panes: layout.panes.map((pane) => (pane.id === id ? { id, target } : pane)),
    focused: id,
  };
}

/** Move pane `id` to `side` of pane `ref`, keeping its share. */
export function movePane(
  layout: Layout,
  id: string,
  ref: string,
  side: Side,
): Layout {
  const from = indexOf(layout, id);
  if (from < 0 || id === ref || indexOf(layout, ref) < 0) return layout;
  const pane = layout.panes[from] as Pane;
  const share = layout.shares[from] as number;
  const panes = layout.panes.filter((_, index) => index !== from);
  const shares = layout.shares.filter((_, index) => index !== from);
  const at = panes.findIndex((item) => item.id === ref);
  const index = side === "before" ? at : at + 1;
  return {
    ...layout,
    panes: insert(panes, index, pane),
    shares: insert(shares, index, share),
    focused: id,
  };
}

/** Swap pane `id` one place left or right. */
export function stepPane(layout: Layout, id: string, step: -1 | 1): Layout {
  const from = indexOf(layout, id);
  const neighbour = layout.panes[from + step];
  if (from < 0 || !neighbour) return layout;
  return movePane(layout, id, neighbour.id, step < 0 ? "before" : "after");
}

/** Close pane `id`. Its share goes to the pane that takes focus. The main
 * pane can't close here: the host first moves a neighbour's content into it. */
export function closePane(layout: Layout, id: string): Layout {
  const at = indexOf(layout, id);
  if (at < 0 || id === MAIN_PANE) return layout;
  const panes = layout.panes.filter((_, index) => index !== at);
  const shares = [...layout.shares];
  const [freed = 0] = shares.splice(at, 1);
  const heir = Math.max(0, Math.min(at, panes.length) - (at > 0 ? 1 : 0));
  shares[heir] = (shares[heir] ?? 0) + freed;
  const focused =
    layout.focused === id ? (panes[heir] as Pane).id : layout.focused;
  const { [id]: _closed, ...widths } = layout.widths ?? {};
  return { panes, shares, focused, widths };
}

/** Pane `id` leaves the row, as when it pops out to its own window. */
export const removePane = closePane;

export function focusPane(layout: Layout, id: string): Layout {
  return indexOf(layout, id) < 0 || layout.focused === id
    ? layout
    : { ...layout, focused: id };
}

/** Focus the pane `step` places from the focused one, wrapping. */
export function stepFocus(layout: Layout, step: -1 | 1): Layout {
  const count = layout.panes.length;
  const at = indexOf(layout, layout.focused);
  const next = layout.panes[(at + step + count) % count] as Pane;
  return focusPane(layout, next.id);
}

/** Even the fill shares and return every pane to its preferred width. */
export function evenShares(layout: Layout): Layout {
  return { ...layout, shares: layout.panes.map(() => 1), widths: {} };
}

/** Pin panes to dragged pixel widths; undefined returns one to preferred. */
export function setWidths(
  layout: Layout,
  updates: Readonly<Record<string, number | undefined>>,
): Layout {
  const widths: Record<string, number> = { ...layout.widths };
  for (const [id, width] of Object.entries(updates)) {
    if (width === undefined || !(width > 0)) delete widths[id];
    else if (indexOf(layout, id) >= 0) widths[id] = Math.round(width);
  }
  return { ...layout, widths };
}

/** Shares after the divider after pane `index` moves to `offset` pixels from
 * that pane's leading edge. The pair keeps its combined share; neither pane
 * goes below `min`. `pair` is the two panes' combined pixel width. */
export function resizePair(
  shares: readonly number[],
  index: number,
  offset: number,
  pair: number,
  min: number,
): number[] {
  const left = shares[index];
  const right = shares[index + 1];
  if (left === undefined || right === undefined || pair <= 0)
    return [...shares];
  const sum = left + right;
  const width = Math.min(pair - min, Math.max(min, offset));
  const next = [...shares];
  next[index] = (sum * width) / pair;
  next[index + 1] = sum - (next[index] as number);
  return next;
}

/** The panes a `width`-wide row shows: all of them when they fit at `min`,
 * otherwise only the focused one. The rest stay in the layout. */
export function visiblePanes(
  layout: Layout,
  width: number,
  min: number,
  gap: number,
): readonly Pane[] {
  if (fits(layout.panes.length, width, min, gap)) return layout.panes;
  return layout.panes.filter((pane) => pane.id === layout.focused);
}

/** Read a saved layout, dropping anything malformed. */
export function parseLayout(
  value: unknown,
  parseTarget: (value: unknown) => PaneTarget | undefined,
): Layout | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.panes) || !Array.isArray(record.shares))
    return undefined;
  const panes: Pane[] = [];
  const shares: number[] = [];
  record.panes.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const { id, target } = item as Record<string, unknown>;
    const share = (record.shares as unknown[])[index];
    if (typeof id !== "string" || panes.some((pane) => pane.id === id)) return;
    const weight =
      typeof share === "number" && Number.isFinite(share) && share > 0
        ? share
        : 1;
    if (id === MAIN_PANE) {
      panes.push({ id });
      shares.push(weight);
      return;
    }
    const parsed = parseTarget(target);
    if (!parsed) return;
    panes.push({ id, target: parsed });
    shares.push(weight);
  });
  if (!panes.some((pane) => pane.id === MAIN_PANE) || panes.length > MAX_PANES)
    return undefined;
  const focused =
    typeof record.focused === "string" &&
    panes.some((pane) => pane.id === record.focused)
      ? record.focused
      : MAIN_PANE;
  const widths: Record<string, number> = {};
  if (record.widths && typeof record.widths === "object")
    for (const [id, width] of Object.entries(record.widths))
      if (
        typeof width === "number" &&
        Number.isFinite(width) &&
        width > 0 &&
        panes.some((pane) => pane.id === id)
      )
        widths[id] = width;
  return { panes, shares, focused, widths };
}

function insert<T>(items: readonly T[], index: number, item: T): T[] {
  return [...items.slice(0, index), item, ...items.slice(index)];
}
