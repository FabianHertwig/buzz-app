import { OVERLAPPING_CONTROL_REST_MS } from "../../shared/design-system/ui/hoverIntent";

type Point = { x: number; y: number };
type Hover = {
  row: HTMLElement;
  bar: HTMLElement;
  scope?(): Element | null;
  hit(target: EventTarget | null): boolean;
  retain(target: EventTarget | null, point: Point): boolean;
  changed(hovered: boolean): void;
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
// A toolbar opens above its message, over the content the pointer is heading
// for when it enters moving upward. That entry waits for the pointer to rest.
const UPWARD_PX = 3;
const UPWARD_WINDOW_MS = 60;
const documents = new WeakMap<Document, ReturnType<typeof hoverOwner>>();
const pointers = new WeakMap<
  Document,
  {
    target: EventTarget | null;
    point: Point;
    /** The pointer's path, oldest first, from where it was a window ago. */
    trail: { y: number; time: number }[];
  }
>();

/**
 * `time` is absent for a pointer with no path to here: one that left the
 * page, or a touch. A press ends its approach, so the path restarts there and
 * a toolbar that remounts under the press never waits.
 */
function remember(
  document: Document,
  target: EventTarget | null,
  point: Point,
  time: number | undefined,
  pressed = false,
) {
  const trail =
    (time !== undefined && !pressed && pointers.get(document)?.trail) || [];
  if (time !== undefined) {
    const last = trail.at(-1);
    if (last?.time !== time || last.y !== point.y)
      trail.push({ y: point.y, time });
    // Keep one sample from before the window: the pointer was still there
    // when the window began, however long ago that sample was taken.
    const recent = trail.findIndex(
      (sample) => sample.time > time - UPWARD_WINDOW_MS,
    );
    if (recent > 1) trail.splice(0, recent - 1);
  }
  pointers.set(document, { target, point, trail });
}

function movingUp(document: Document) {
  const trail = pointers.get(document)?.trail;
  const first = trail?.[0];
  const last = trail?.at(-1);
  return !!first && !!last && last.y - first.y <= -UPWARD_PX;
}

/**
 * A pointer with no movement for a window is at rest, however it last moved.
 * Read between events, when nothing has trimmed the trail to the present. A
 * new event reads the clock that pointer events are stamped with.
 */
function resting(document: Document) {
  const last = pointers.get(document)?.trail.at(-1);
  const view = document.defaultView ?? window;
  return !last || new view.Event("").timeStamp - last.time >= UPWARD_WINDOW_MS;
}

export function rememberMessagePointer(event: Event) {
  if (!("clientX" in event) || !(event.target instanceof Node)) return;
  const document = event.target.ownerDocument;
  if (!document) return;
  remember(
    document,
    event.target,
    {
      x: Number(event.clientX),
      y: Number((event as PointerEvent).clientY),
    },
    (event as PointerEvent).pointerType === "touch"
      ? undefined
      : event.timeStamp,
  );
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
  let origin: Point | undefined;
  let previous: Point | undefined;
  let closest: Point | undefined;
  let timer: number | undefined;
  // The current message is chosen, but its toolbar waits for the pointer to rest.
  let waiting = false;
  // A row that stopped observing while this hover showed its toolbar. Until
  // the next selection, observing it again resumes that hover.
  let resumable: Element | undefined;
  const cancel = () => {
    view.clearTimeout(timer);
    timer = undefined;
  };
  const reveal = () => {
    cancel();
    if (!waiting) return;
    waiting = false;
    current?.changed(true);
  };
  const rest = () => {
    cancel();
    timer = view.setTimeout(reveal, OVERLAPPING_CONTROL_REST_MS);
  };
  /** Keep the current message: movement restarts its wait and a press ends it. */
  const stay = (point: Point, pressed: boolean) => {
    if (!waiting || pressed) reveal();
    else if (point.x !== previous?.x || point.y !== previous.y) rest();
  };
  const select = (next: Hover | undefined, rested = false) => {
    resumable = undefined;
    if (current === next) {
      if (!waiting) cancel();
      return;
    }
    cancel();
    if (!waiting) current?.changed(false);
    current = next;
    origin = previous = closest = pointers.get(document)?.point;
    waiting = !!next && !rested && movingUp(document);
    if (waiting) rest();
    else current?.changed(true);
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
  const update = (event: PointerEvent, immediate = false) => {
    const point = { x: event.clientX, y: event.clientY };
    if (event.pointerType === "touch") {
      const { target } = event;
      if (
        target instanceof Node &&
        (current?.bar.contains(target) ||
          (current?.row.contains(target) && current.retain(target, point)))
      ) {
        reveal();
      } else {
        select(undefined);
      }
      return;
    }
    const target =
      event.type === "pointerout" ? event.relatedTarget : event.target;
    remember(
      document,
      target,
      point,
      target ? event.timeStamp : undefined,
      immediate,
    );
    if (current?.hit(target)) {
      stay(point, immediate);
      origin = previous = closest = point;
      return;
    }
    if (
      (!immediate ||
        (target instanceof Node && current?.row.contains(target))) &&
      current?.retain(target, point)
    ) {
      stay(point, immediate);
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
      !waiting &&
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
          // The pause that ends travel is already longer than the rest.
          timer = view.setTimeout(
            () =>
              select(candidate(pointers.get(document)?.target ?? null), true),
            MESSAGE_ACTION_TRAVEL_IDLE_MS,
          );
        }
        previous = point;
        return;
      }
    }
    select(candidate(target), immediate);
  };
  const move = (event: PointerEvent) => update(event);
  const press = (event: PointerEvent) => update(event, true);
  const clear = () => select(undefined);
  const scroll = ({ target }: Event) => {
    if (
      timer !== undefined &&
      !waiting &&
      current &&
      target instanceof Node &&
      (target.contains(current.row) || target.contains(current.bar))
    ) {
      clear();
    }
  };
  const events = ["pointerover", "pointerout", "pointermove"] as const;
  for (const type of events) document.addEventListener(type, move, true);
  document.addEventListener("pointerdown", press, true);
  document.addEventListener("pointercancel", clear, true);
  document.addEventListener("scroll", scroll, true);
  view.addEventListener("blur", clear);
  return {
    add(entry: Hover, initiallyHovered: boolean) {
      entries.set(entry.row, entry);
      // The rest is for a pointer entering a message. A row observes again
      // when its state changes, as when Copy link's check clears: its hover
      // carries on. A pointer at rest has not entered the row it is found on.
      if (initiallyHovered && !current)
        select(entry, resumable === entry.row || resting(document));
      return () => {
        entries.delete(entry.row);
        if (current === entry) {
          const shown = !waiting;
          clear();
          if (shown) resumable = entry.row;
        }
        if (entries.size) return;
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

export function observeMessageActionHover(
  entry: Hover,
  initiallyHovered: boolean,
) {
  const document = entry.row.ownerDocument;
  let owner = documents.get(document);
  if (!owner) {
    owner = hoverOwner(document);
    documents.set(document, owner);
  }
  return owner.add(entry, initiallyHovered);
}
