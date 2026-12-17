import {
  type AutoScrollOptions,
  type ClientRect,
  type DndContextProps,
  type DragStartEvent,
  DndContext as KitDndContext,
  useDndContext,
  useDndMonitor,
} from "@dnd-kit/core";
import { useEffect, useMemo, useState } from "react";

type Point = { x: number; y: number };

/** Which ways the pointer has moved since the drag began. */
type Moved = { left: boolean; right: boolean; up: boolean; down: boolean };

type Drag = { pointer: Point; moved: Moved };

const NO_MOVED: Moved = {
  left: false,
  right: false,
  up: false,
  down: false,
};

/** dnd-kit's own pace: one step every 5 ms. */
const INTERVAL = 5;

const DISABLED_AUTO_SCROLL = { enabled: false };

type AutoScroll = Pick<AutoScrollOptions, "acceleration" | "threshold">;

type Props = Omit<DndContextProps, "autoScroll"> & {
  /** As dnd-kit's options: the edge band as a share of the list, and its speed. */
  autoScroll?: AutoScroll;
};

/**
 * dnd-kit's DndContext with the app's own auto-scroll, for every drag in the
 * app. dnd-kit's auto-scroller is off, which leaves its layout shift
 * compensation on.
 */
export function DndContext({ autoScroll, children, ...props }: Props) {
  return (
    <KitDndContext {...props} autoScroll={DISABLED_AUTO_SCROLL}>
      <AutoScroller {...autoScroll} />
      {children}
    </KitDndContext>
  );
}

/**
 * Scrolls a list while a dragged item is held near its edge: the same edge
 * bands, speeds and choice of list as dnd-kit's auto-scroller, which moves
 * the list with scrollBy.
 *
 * In WebKit, repeated scrollBy calls let the page and compositor drift apart,
 * so the list is painted away from where it responds. Whole steps stop that
 * only without page zoom; setting the position stops it under zoom too. An
 * axis with no band (threshold 0) or a non-finite step is left alone, so it
 * neither jumps the list to 0 nor claims the scroll loop from an inner list.
 */
function AutoScroller({
  acceleration = 10,
  threshold: { x: bandX, y: bandY } = { x: 0.2, y: 0.2 },
}: AutoScroll) {
  const { activatorEvent, scrollableAncestors, scrollableAncestorRects } =
    useDndContext();
  const [drag, setDrag] = useState<Drag>();
  const monitor = useMemo(
    () => ({
      onDragStart: ({ activatorEvent: event }: DragStartEvent) =>
        setDrag(
          event instanceof MouseEvent
            ? {
                pointer: { x: event.clientX, y: event.clientY },
                moved: NO_MOVED,
              }
            : undefined,
        ),
      onDragEnd: () => setDrag(undefined),
      onDragCancel: () => setDrag(undefined),
    }),
    [],
  );
  useDndMonitor(monitor);
  const dragging = drag !== undefined;
  useEffect(() => {
    // Track the live pointer rather than active.rect.current so DndContext
    // modifiers and drags without a DragOverlay cannot skew auto-scroll.
    if (!dragging || !(activatorEvent instanceof MouseEvent)) return;
    const view = activatorEvent.view ?? window;
    const eventName =
      activatorEvent.type === "pointerdown" ? "pointermove" : "mousemove";
    const pointerId =
      "pointerId" in activatorEvent &&
      typeof activatorEvent.pointerId === "number"
        ? activatorEvent.pointerId
        : undefined;
    const onMove = (event: MouseEvent) => {
      if (
        pointerId !== undefined &&
        "pointerId" in event &&
        event.pointerId !== pointerId
      )
        return;
      setDrag(
        (from) => from && follow(from, { x: event.clientX, y: event.clientY }),
      );
    };
    view.addEventListener(eventName, onMove, { capture: true });
    return () => view.removeEventListener(eventName, onMove, { capture: true });
  }, [dragging, activatorEvent]);
  useEffect(() => {
    // Only a drag begun by a pointer or mouse press has a pointer to follow.
    // dnd-kit does not auto-scroll a keyboard drag either.
    if (!drag) return;
    // Outermost first, and the first list with somewhere to go is the one.
    for (let index = scrollableAncestors.length - 1; index >= 0; index -= 1) {
      const list = scrollableAncestors[index];
      const rect = scrollableAncestorRects[index];
      if (!list || !rect) continue;
      const step = scrollStep(
        list,
        rect,
        drag.pointer,
        drag.moved,
        acceleration,
        { x: bandX, y: bandY },
      );
      const dx = step.x && Number.isFinite(step.x) ? whole(step.x) : 0;
      const dy = step.y && Number.isFinite(step.y) ? whole(step.y) : 0;
      if (!dx && !dy) continue;
      const timer = setInterval(() => {
        if (dx) list.scrollLeft += dx;
        if (dy) list.scrollTop += dy;
      }, INTERVAL);
      return () => clearInterval(timer);
    }
  }, [
    drag,
    scrollableAncestors,
    scrollableAncestorRects,
    acceleration,
    bandX,
    bandY,
  ]);
  return null;
}

/** The drag after the pointer moves to `to`, or the same one if it has not. */
function follow(from: Drag, to: Point): Drag {
  const { pointer, moved } = from;
  if (to.x === pointer.x && to.y === pointer.y) return from;
  return {
    pointer: to,
    moved: {
      left: moved.left || to.x < pointer.x,
      right: moved.right || to.x > pointer.x,
      up: moved.up || to.y < pointer.y,
      down: moved.down || to.y > pointer.y,
    },
  };
}

/**
 * How far one step scrolls `list` on each axis, as dnd-kit works it out: the
 * speed grows with how deep into an edge's band the pointer is, a list at its
 * end does not scroll that way, and nothing scrolls a way the pointer has not
 * moved since the drag began.
 */
function scrollStep(
  list: Element,
  rect: ClientRect,
  pointer: Point,
  moved: Moved,
  acceleration: number,
  threshold: Point,
): Point {
  const page = list === document.scrollingElement;
  const maxLeft = list.scrollWidth - (page ? innerWidth : list.clientWidth);
  const maxTop = list.scrollHeight - (page ? innerHeight : list.clientHeight);
  const band = { x: rect.width * threshold.x, y: rect.height * threshold.y };
  const speed = (depth: number, size: number) =>
    acceleration * Math.abs(depth / size);
  const step = { x: 0, y: 0 };
  if (band.y > 0) {
    if (list.scrollTop > 0 && pointer.y <= rect.top + band.y) {
      if (moved.up) step.y = -speed(rect.top + band.y - pointer.y, band.y);
    } else if (list.scrollTop < maxTop && pointer.y >= rect.bottom - band.y) {
      if (moved.down) step.y = speed(rect.bottom - band.y - pointer.y, band.y);
    }
  }
  if (band.x > 0) {
    if (list.scrollLeft < maxLeft && pointer.x >= rect.right - band.x) {
      if (moved.right) step.x = speed(rect.right - band.x - pointer.x, band.x);
    } else if (list.scrollLeft > 0 && pointer.x <= rect.left + band.x) {
      if (moved.left) step.x = -speed(rect.left + band.x - pointer.x, band.x);
    }
  }
  return step;
}

/** Rounds away from zero, so the slowest step is a whole pixel. */
const whole = (value: number) => Math.sign(value) * Math.ceil(Math.abs(value));
