import { fits, MAIN_PANE, type PaneTarget, type Side } from "./model";
import styles from "./Layout.module.css";
import { outsideWindow } from "./pane-window";

/** What is being dragged: something to open, or a pane already in the row. */
export type DragSource =
  | Readonly<{
      kind: "target";
      target: PaneTarget;
      label: string;
      icon?: Node | undefined;
    }>
  | Readonly<{ kind: "pane"; id: string; label: string }>;

export type Drop =
  | Readonly<{ kind: "replace"; pane: string }>
  | Readonly<{ kind: "beside"; pane: string; side: Side }>
  | Readonly<{ kind: "window" }>;

type PaneBox = Readonly<{ id: string; rect: DOMRect; index: number }>;

export type DragGeometry = Readonly<{
  /** The pane cards in row order, as shown. */
  panes(): readonly HTMLElement[];
  /** Total panes in the layout, shown or not. */
  count(): number;
  minWidth(): number;
  gap(): number;
}>;

const dropKey = (drop: Drop | undefined) =>
  !drop
    ? ""
    : drop.kind === "window"
      ? "window"
      : drop.kind === "replace"
        ? `replace:${drop.pane}`
        : `beside:${drop.pane}:${drop.side}`;

/**
 * One drag over the pane row. Pointer moves only write transforms and
 * attributes on elements it already holds, at most once per frame; the
 * layout changes once, on release. The preview changes only when the drop
 * under the pointer changes.
 */
export class PaneDrag {
  private frame: number | undefined;
  private point = { x: 0, y: 0 };
  private boxes: PaneBox[] = [];
  private rowRect: DOMRect;
  private drop: Drop | undefined;
  private shownKey = "";
  private ghost: HTMLElement;

  constructor(
    private readonly source: DragSource,
    private readonly row: HTMLElement,
    private readonly preview: HTMLElement,
    private readonly slot: HTMLElement,
    private readonly geometry: DragGeometry,
    private readonly finish: (drop: Drop | undefined) => void,
  ) {
    this.rowRect = row.getBoundingClientRect();
    this.boxes = geometry.panes().map((element, index) => ({
      id: element.dataset.pane ?? "",
      rect: element.getBoundingClientRect(),
      index,
    }));
    this.ghost = createGhost(row.ownerDocument, source);
    row.ownerDocument.body.append(this.ghost);
    row.toggleAttribute("data-pane-dragging", true);
  }

  move(x: number, y: number) {
    this.point = { x, y };
    this.frame ??= requestAnimationFrame(() => {
      this.frame = undefined;
      this.ghost.style.transform = `translate3d(${this.point.x}px, ${this.point.y}px, 0)`;
      this.update(this.hit(this.point.x, this.point.y));
    });
  }

  release() {
    const drop = this.hit(this.point.x, this.point.y);
    this.end();
    this.finish(drop);
  }

  cancel() {
    this.end();
    this.finish(undefined);
  }

  private end() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.ghost.remove();
    this.update(undefined);
    this.row.removeAttribute("data-pane-dragging");
  }

  private hit(x: number, y: number): Drop | undefined {
    const { source, geometry } = this;
    if (source.kind === "pane" && outsideWindow({ x, y }))
      return { kind: "window" };
    const box = this.boxes.find(
      ({ rect }) =>
        x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom,
    );
    if (!box) return undefined;
    const third = (x - box.rect.left) / box.rect.width;
    const side: Side | undefined =
      third < 1 / 3 ? "before" : third > 2 / 3 ? "after" : undefined;
    if (source.kind === "pane") {
      if (!side || box.id === source.id) return undefined;
      // A move that leaves the order as it is isn't a drop.
      const from = this.boxes.findIndex((item) => item.id === source.id);
      const to = side === "before" ? box.index : box.index + 1;
      if (from === to || from + 1 === to) return undefined;
      return { kind: "beside", pane: box.id, side };
    }
    if (!side) return { kind: "replace", pane: box.id };
    const room = fits(
      geometry.count() + 1,
      this.rowRect.width,
      geometry.minWidth(),
      geometry.gap(),
    );
    return room ? { kind: "beside", pane: box.id, side } : undefined;
  }

  private update(drop: Drop | undefined) {
    this.drop = drop;
    const key = dropKey(drop);
    if (key === this.shownKey) return;
    this.shownKey = key;
    const { preview, slot } = this;
    this.ghost.toggleAttribute("data-window", drop?.kind === "window");
    if (drop?.kind === "replace") {
      const box = this.boxes.find((item) => item.id === drop.pane);
      if (!box) return;
      const left = box.rect.left - this.rowRect.left;
      const top = box.rect.top - this.rowRect.top;
      preview.style.transform = `translate(${left}px, ${top}px)`;
      preview.style.width = `${box.rect.width}px`;
      preview.style.height = `${box.rect.height}px`;
      preview.toggleAttribute("data-shown", true);
    } else preview.removeAttribute("data-shown");
    if (drop?.kind === "beside") {
      const box = this.boxes.find((item) => item.id === drop.pane);
      if (!box) return;
      // Panes sit at even orders; the slot takes the odd one on its side, so
      // the panes slide aside as it grows (Layout.module.css).
      slot.style.order = String(
        box.index * 2 + (drop.side === "before" ? -1 : 1),
      );
      slot.toggleAttribute("data-shown", true);
    } else slot.removeAttribute("data-shown");
  }

  get current() {
    return this.drop;
  }
}

function createGhost(doc: Document, source: DragSource) {
  const ghost = doc.createElement("div");
  ghost.className = styles.ghost ?? "";
  ghost.setAttribute("aria-hidden", "true");
  if (source.kind === "target" && source.icon) {
    const icon = doc.createElement("span");
    icon.append(source.icon.cloneNode(true));
    ghost.append(icon);
  }
  const label = doc.createElement("span");
  label.textContent = source.label;
  ghost.append(label);
  const hint = doc.createElement("span");
  hint.className = styles.ghostHint ?? "";
  hint.textContent = "New window";
  ghost.append(hint);
  return ghost;
}

/** Sidebar rows a pane can open: conversations by channel, pages by key. */
export function rowSource(
  element: Element,
  conversation: (channelId: string) => PaneTarget | undefined,
): DragSource | undefined {
  const row = element.closest<HTMLElement>(
    "[data-channel-row-context], [data-pane-plugin]",
  );
  if (!row) return undefined;
  const label =
    row.getAttribute("aria-label") ??
    row.querySelector(".navigation-item-label, [data-row-label]")
      ?.textContent ??
    row.textContent?.trim().split("\n")[0] ??
    "";
  const icon = row.querySelector("svg, img") ?? undefined;
  const channelId = row.dataset.channelRowContext;
  if (channelId) {
    const target = conversation(channelId);
    return target && { kind: "target", target, label, icon };
  }
  const { panePlugin, panePage } = row.dataset;
  if (!panePlugin || !panePage) return undefined;
  return {
    kind: "target",
    target: {
      version: 1,
      kind: "page",
      pluginId: panePlugin,
      pageId: panePage,
    } as PaneTarget,
    label,
    icon,
  };
}

export const isMain = (id: string) => id === MAIN_PANE;
