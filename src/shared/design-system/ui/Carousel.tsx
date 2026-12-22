import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import styles from "./Carousel.module.css";

/** Items shown each side of the front one: a neighbour, then a faded edge. */
const REACH = 2;
/** How far a drag or sideways scroll travels before it moves one item. */
const SWIPE = 40;

type CarouselProps<Item> = {
  items: readonly Item[];
  itemKey(item: Item): string;
  /** Names an item for the control that brings it to the front. */
  itemLabel(item: Item): string;
  /** Names the group for assistive technology. */
  label: string;
  /** Draws an item. Only the front one can be used; the rest are inert. */
  children(item: Item, front: boolean): ReactNode;
  /** Sets `--carousel-slot-width` and the space around the track. */
  className?: string | undefined;
};

type Front = Readonly<{ keys: readonly string[]; key: string | undefined }>;

function sameKeys(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

/**
 * A few cards to look through one at a time, such as the people in a new
 * conversation. One card sits in front with its neighbours behind it;
 * choosing a neighbour, dragging, a sideways scroll or the arrow keys bring
 * another forward. One item is drawn alone, with nothing to move. An item
 * added later comes to the front. The caller owns what each card is and does.
 */
export function Carousel<Item>({
  items,
  itemKey,
  itemLabel,
  label,
  children,
  className,
}: CarouselProps<Item>) {
  const keys = items.map(itemKey);
  // It starts on the middle item, so three are all in view; with an even
  // number, the one just before the middle, so two start on the first.
  const [state, setState] = useState<Front>(() => ({
    keys,
    key: keys[Math.floor((keys.length - 1) / 2)],
  }));
  let current = state;
  if (!sameKeys(state.keys, keys)) {
    const added = keys.find((key) => !state.keys.includes(key));
    const was = state.key === undefined ? 0 : state.keys.indexOf(state.key);
    const kept =
      state.key !== undefined && keys.includes(state.key)
        ? state.key
        : keys[Math.min(Math.max(was, 0), keys.length - 1)];
    current = { keys, key: added ?? kept };
    setState(current);
  }
  const front = Math.max(
    0,
    current.key === undefined ? 0 : keys.indexOf(current.key),
  );
  const many = items.length > 1;
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; moved: boolean } | undefined>(undefined);
  const dragged = useRef(false);
  const wheel = useRef({ delta: 0, at: 0 });
  const show = (index: number) => {
    const key = keys[Math.min(keys.length - 1, Math.max(0, index))];
    if (key !== undefined && key !== current.key) setState({ keys, key });
  };
  const move = (step: number) => show(front + step);
  const moveRef = useRef(move);
  moveRef.current = move;

  // Keyboard moves keep focus on the item that comes to the front.
  const focusFront = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a new item comes to the front.
  useEffect(() => {
    if (!focusFront.current) return;
    focusFront.current = false;
    track.current
      ?.querySelector<HTMLElement>(
        "[data-front] :is(button, a[href], [role='button'], [tabindex]:not([tabindex='-1']))",
      )
      ?.focus({ preventScroll: true });
  }, [front]);
  const onKeyDown = (event: KeyboardEvent) => {
    if (!many) return;
    const step =
      event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    focusFront.current = true;
    move(step);
  };
  const onPointerDown = (event: PointerEvent) => {
    if (!many || event.button !== 0) return;
    drag.current = { x: event.clientX, moved: false };
  };
  const onPointerUp = () => {
    drag.current = undefined;
    // The click that ends a drag doesn't also reach a card.
    setTimeout(() => {
      dragged.current = false;
    });
  };
  const onPointerMove = (event: PointerEvent) => {
    const start = drag.current;
    if (!start) return;
    // Released somewhere the track didn't hear it: the drag is over.
    if (!(event.buttons & 1)) {
      onPointerUp();
      return;
    }
    const dx = event.clientX - start.x;
    if (Math.abs(dx) < SWIPE) return;
    // Once it's a drag, the track keeps the pointer until release, wherever
    // that happens. Not before, so a plain click still reaches its card.
    if (!start.moved) event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, moved: true };
    dragged.current = true;
    move(dx < 0 ? 1 : -1);
  };
  const onClickCapture = (event: MouseEvent) => {
    if (!dragged.current) return;
    event.preventDefault();
    event.stopPropagation();
  };
  // A trackpad's sideways swipe moves one item per gesture.
  useEffect(() => {
    const element = track.current;
    if (!element || !many) return;
    const listener = (event: WheelEvent) => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      event.preventDefault();
      const now = event.timeStamp;
      const gesture = wheel.current;
      if (now - gesture.at > 250) gesture.delta = 0;
      gesture.at = now;
      if (gesture.delta === Number.POSITIVE_INFINITY) return;
      gesture.delta += event.deltaX;
      if (Math.abs(gesture.delta) < SWIPE) return;
      moveRef.current(gesture.delta > 0 ? 1 : -1);
      gesture.delta = Number.POSITIVE_INFINITY;
    };
    element.addEventListener("wheel", listener, { passive: false });
    return () => element.removeEventListener("wheel", listener);
  }, [many]);

  if (!items.length) return null;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a carousel is a named group, not a form fieldset.
    <div
      ref={track}
      role="group"
      aria-roledescription={many ? "carousel" : undefined}
      aria-label={label}
      data-buzz-ui=""
      data-many={many || undefined}
      className={className ? `${styles.track} ${className}` : styles.track}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onLostPointerCapture={onPointerUp}
      onClickCapture={onClickCapture}
    >
      {items.map((item, index) => {
        const offset = index - front;
        const distance = Math.abs(offset);
        if (distance > REACH) return null;
        const isFront = offset === 0;
        const edge = distance === REACH;
        return (
          <div
            key={keys[index]}
            className={styles.slot}
            style={
              { "--offset": offset, "--distance": distance } as CSSProperties
            }
            data-front={isFront || undefined}
            data-edge={edge || undefined}
            aria-hidden={edge || undefined}
          >
            <div
              className={styles.item}
              inert={!isFront}
              aria-hidden={!isFront || undefined}
            >
              {children(item, isFront)}
            </div>
            {!isFront && (
              <button
                type="button"
                tabIndex={-1}
                className={styles.bring}
                aria-label={`Show ${itemLabel(item)}`}
                onClick={() => show(index)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
