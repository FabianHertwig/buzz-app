import { messageToolbarDelayPreference } from "./message-toolbar-delay-preference";

type Point = { x: number; y: number };
type Hover = {
  row: HTMLElement;
  bar: HTMLElement;
  scope?(): Element | null;
  hit(target: EventTarget | null): boolean;
  isHovered(): boolean;
  retain(target: EventTarget | null, point: Point): boolean;
  changed(revealed: boolean): void;
};

/** Native histories mark their scroller; embedded rows can live in any page. */
export function messageActionScroller(row: HTMLElement): HTMLElement | null {
  const marked = row.closest<HTMLElement>("[data-message-scroller]");
  if (marked) return marked;
  const documentScroller = row.ownerDocument.scrollingElement;
  for (let node = row.parentElement; node; node = node.parentElement) {
    if (node === documentScroller || node === row.ownerDocument.body) continue;
    if (
      /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY) &&
      node.scrollHeight - node.clientHeight > 1
    )
      return node;
  }
  return null;
}

// Travel may cross another message, but resting there must select that message.
export const MESSAGE_ACTION_TRAVEL_IDLE_MS = 150;
const documents = new WeakMap<Document, ReturnType<typeof hoverOwner>>();
const pointers = new WeakMap<
  Document,
  { target: EventTarget | null; point: Point }
>();

export function rememberMessagePointer(event: Event) {
  if (!("clientX" in event) || !(event.target instanceof Node)) return;
  const document = event.target.ownerDocument;
  if (!document) return;
  pointers.set(document, {
    target:
      (event as PointerEvent).pointerType === "touch" ? null : event.target,
    point: {
      x: Number(event.clientX),
      y: Number((event as PointerEvent).clientY),
    },
  });
}

/** The convex route from the departure point to every edge of the toolbar. */
export function inToolbarRoute(point: Point, origin: Point, box: DOMRect) {
  const corners = [
    { x: box.left - 2, y: box.top - 2 },
    { x: box.right + 2, y: box.top - 2 },
    { x: box.right + 2, y: box.bottom + 2 },
    { x: box.left - 2, y: box.bottom + 2 },
  ];
  const cross = (a: Point, b: Point, p: Point) =>
    (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  return corners.some((a, index) => {
    const b = corners[(index + 1) % corners.length];
    if (!b) return false;
    if (Math.abs(cross(origin, a, b)) < 0.001) return false;
    const signs = [
      cross(origin, a, point),
      cross(a, b, point),
      cross(b, origin, point),
    ];
    return signs.every((n) => n >= -0.001) || signs.every((n) => n <= 0.001);
  });
}

const distance = (point: Point, box: DOMRect) =>
  Math.hypot(
    Math.max(box.left - point.x, 0, point.x - box.right),
    Math.max(box.top - point.y, 0, point.y - box.bottom),
  );

function hoverOwner(document: Document) {
  const entries = new Map<Element, Hover>();
  const view = document.defaultView ?? window;
  let current: Hover | undefined;
  let revealed = false;
  let origin: Point | undefined;
  let previous: Point | undefined;
  let closest: Point | undefined;
  let timer: number | undefined;
  let pending: Hover | undefined;
  let dwellTimer: number | undefined;
  let delay = messageToolbarDelayPreference.read();
  const cancel = () => {
    view.clearTimeout(timer);
    timer = undefined;
  };
  const setRevealed = (next: boolean) => {
    if (!current || revealed === next) return;
    revealed = next;
    current.changed(next);
  };
  const select = (next: Hover | undefined) => {
    cancel();
    if (current === next) return;
    current?.row.removeAttribute("data-actions-hovered");
    setRevealed(false);
    current = next;
    current?.row.setAttribute("data-actions-hovered", "");
    origin = previous = closest = pointers.get(document)?.point;
  };
  const candidate = (target: EventTarget | null) => {
    for (
      let node = target instanceof Element ? target : null;
      node;
      node = node.parentElement
    ) {
      const entry = entries.get(node);
      if (entry) return entry.hit(target) ? entry : undefined;
    }
  };
  const stillOver = (entry: Hover) => {
    const pointer = pointers.get(document);
    if (!entry.row.isConnected) return false;
    if (!pointer) return entry.isHovered();
    const { target, point } = pointer;
    return (
      target !== null &&
      candidate(document.elementFromPoint(point.x, point.y)) === entry
    );
  };
  const cancelDwell = () => {
    view.clearTimeout(dwellTimer);
    dwellTimer = undefined;
    pending = undefined;
  };
  const revealPending = () => {
    const next = pending;
    cancelDwell();
    if (!next || next !== current) return;
    if (stillOver(next)) setRevealed(true);
    else select(undefined);
  };
  const startDwell = (next: Hover | undefined) => {
    if (delay === "never" || pending === next) return;
    cancelDwell();
    if (!next) return;
    pending = next;
    dwellTimer = view.setTimeout(() => {
      dwellTimer = undefined;
      if (timer === undefined) revealPending();
    }, delay);
  };
  const selectCandidate = (next: Hover | undefined, immediate = false) => {
    select(next);
    if (delay === "never") return;
    if (!delay || immediate || revealed) {
      cancelDwell();
      setRevealed(true);
      return;
    }
    startDwell(next);
    if (pending && dwellTimer === undefined) revealPending();
  };
  const stopPreference = messageToolbarDelayPreference.subscribe(() => {
    const next = messageToolbarDelayPreference.read();
    if (next === delay) return;
    delay = next;
    if (delay === "never") {
      cancelDwell();
      setRevealed(false);
    } else if (!delay && timer === undefined) {
      revealPending();
    } else if (pending) {
      const entry = pending;
      cancelDwell();
      if (delay) startDwell(entry);
    }
  });
  const update = (event: PointerEvent, immediate = false) => {
    const point = { x: event.clientX, y: event.clientY };
    if (event.pointerType === "touch") {
      const { target } = event;
      pointers.set(document, { target: null, point });
      cancelDwell();
      if (
        target instanceof Node &&
        (current?.bar.contains(target) ||
          (current?.row.contains(target) && current.retain(target, point)))
      ) {
        cancel();
      } else {
        select(undefined);
      }
      return;
    }
    const target =
      event.type === "pointerout" ? event.relatedTarget : event.target;
    pointers.set(document, { target, point });
    const bypassDwell = immediate && (event.button === 2 || event.ctrlKey);
    if (current?.hit(target)) {
      selectCandidate(current, bypassDwell);
      origin = previous = closest = point;
      return;
    }
    if (
      (!immediate ||
        (target instanceof Node && current?.row.contains(target))) &&
      current?.retain(target, point)
    ) {
      cancel();
      cancelDwell();
      previous = closest = point;
      return;
    }
    const scope =
      current?.scope?.() ??
      current?.row.closest("[data-message-scroller]") ??
      current?.row.closest("[data-message-id]")?.parentElement ??
      current?.row.parentElement;
    if (
      !immediate &&
      current &&
      origin &&
      previous &&
      closest &&
      target instanceof Element &&
      scope?.contains(target) &&
      current.bar.matches(":popover-open") &&
      current.bar.getBoundingClientRect().width > 0
    ) {
      const box = current.bar.getBoundingClientRect();
      const nextDistance = distance(point, box);
      const closestDistance = distance(closest, box);
      // Apply the tolerance to the closest point so small reversals cannot add up.
      if (
        inToolbarRoute(point, origin, box) &&
        nextDistance <= closestDistance + 0.5
      ) {
        if (nextDistance < closestDistance) closest = point;
        if (
          point.x !== previous.x ||
          point.y !== previous.y ||
          timer === undefined
        ) {
          cancel();
          timer = view.setTimeout(
            () =>
              selectCandidate(
                candidate(pointers.get(document)?.target ?? null),
              ),
            MESSAGE_ACTION_TRAVEL_IDLE_MS,
          );
        }
        if (delay) startDwell(candidate(target));
        previous = point;
        return;
      }
    }
    selectCandidate(candidate(target), bypassDwell);
  };
  const move = (event: PointerEvent) => update(event);
  const press = (event: PointerEvent) => update(event, true);
  const clear = () => {
    cancelDwell();
    select(undefined);
  };
  const scroll = ({ target }: Event) => {
    if (!(target instanceof Node)) return;
    if (
      timer !== undefined &&
      current &&
      (target.contains(current.row) || target.contains(current.bar))
    ) {
      clear();
    }
    if (pending && target.contains(pending.row) && !stillOver(pending)) {
      if (current === pending) clear();
      else cancelDwell();
    }
  };
  const events = ["pointerover", "pointerout", "pointermove"] as const;
  for (const type of events) document.addEventListener(type, move, true);
  document.addEventListener("pointerdown", press, true);
  document.addEventListener("pointercancel", clear, true);
  document.addEventListener("scroll", scroll, true);
  view.addEventListener("blur", clear);
  return {
    add(entry: Hover) {
      entries.set(entry.row, entry);
      if (entry.isHovered() && (!delay || stillOver(entry))) {
        if (!current) selectCandidate(entry);
        else if (delay && timer !== undefined) startDwell(entry);
      }
      return () => {
        entries.delete(entry.row);
        if (pending === entry) cancelDwell();
        if (current === entry) clear();
        if (entries.size) return;
        stopPreference();
        for (const type of events)
          document.removeEventListener(type, move, true);
        document.removeEventListener("pointerdown", press, true);
        document.removeEventListener("pointercancel", clear, true);
        document.removeEventListener("scroll", scroll, true);
        view.removeEventListener("blur", clear);
        documents.delete(document);
        pointers.delete(document);
      };
    },
  };
}

export function observeMessageActionHover(entry: Hover) {
  const document = entry.row.ownerDocument;
  let owner = documents.get(document);
  if (!owner) {
    owner = hoverOwner(document);
    documents.set(document, owner);
  }
  return owner.add(entry);
}
