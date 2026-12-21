import { MotionConfig, Reorder, useDragControls } from "motion/react";
import {
  type ComponentProps,
  createContext,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { GripVerticalIcon } from "../icons";
import { IconButton } from "./IconButton";

/** Neighbors slide aside and stop without a bounce, since they land against
 * each other. The picked-up item settles into its gap the same way. */
const settle = { type: "spring", visualDuration: 0.22, bounce: 0 } as const;

type ListContext = {
  labelOf: (value: string) => string;
  instructionsId: string;
  /** Moves an item one place, for its handle's arrow keys. */
  step: (value: string, delta: 1 | -1) => void;
  /** Follows an item picked up with the keyboard, until it's dropped. */
  hold: (value: string, change: "pick up" | "drop" | "cancel") => void;
};
const List = createContext<ListContext | null>(null);
const Item = createContext<{
  value: string;
  start: (event: PointerEvent) => void;
} | null>(null);

function useInside<T>(value: T | null, parent: string): T {
  if (!value) throw new Error(`Put this inside a ${parent}`);
  return value;
}

/**
 * One set of things people put in their own order: a list ("y"), a row of
 * tabs ("x") or a wrapping grid ("xy"). The picked-up item follows the pointer
 * and its neighbors slide out of the way. Items stay in their own list. When
 * things can't slide aside, such as a tab moving to another pane, show a
 * `DropLine` instead.
 *
 * `values` is the order and must be unique. `onReorder` gets the new order
 * each time an item passes another, during the drag. When the list scrolls,
 * put the scrolling on an element around it, which then scrolls as an item
 * nears its edge.
 */
export function ReorderList({
  values,
  onReorder,
  labelOf,
  axis = "y",
  as = "ul",
  children,
  ...props
}: {
  values: string[];
  onReorder: (values: string[]) => void;
  /** Names an item for its handle, and when its new place is announced. */
  labelOf: (value: string) => string;
  axis?: "x" | "y" | "xy";
  as?: "ul" | "div";
  children: ReactNode;
} & Pick<ComponentProps<"div">, "className" | "role" | "aria-label">) {
  const [said, setSaid] = useState("");
  const instructionsId = useId();
  const held = useRef<string>(undefined);
  const movedByKeyboard = useRef(false);

  const announceMove = (value: string, order: string[]) => {
    movedByKeyboard.current = true;
    setSaid(
      `${labelOf(value)} moved to ${order.indexOf(value) + 1} of ${order.length}`,
    );
  };
  // React keeps focus on an item it moves but restores the scroll position,
  // which can leave the item out of view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Runs once the new order is in the page.
  useLayoutEffect(() => {
    if (!movedByKeyboard.current) return;
    movedByKeyboard.current = false;
    document.activeElement
      ?.closest("[data-reorder-item]")
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [values]);

  const context: ListContext = {
    labelOf,
    instructionsId,
    step: (value, delta) => {
      const to = values.indexOf(value) + delta;
      if (to < 0 || to >= values.length) return;
      const next = values.filter((one) => one !== value);
      next.splice(to, 0, value);
      onReorder(next);
      announceMove(value, next);
    },
    hold: (value, change) => {
      held.current = change === "pick up" ? value : undefined;
      const place = `${values.indexOf(value) + 1} of ${values.length}`;
      setSaid(
        change === "pick up"
          ? `${labelOf(value)} picked up, ${place}`
          : change === "drop"
            ? `${labelOf(value)} dropped, ${place}`
            : `Move canceled. ${labelOf(value)} is back where it was`,
      );
    },
  };
  return (
    <MotionConfig reducedMotion="user" transition={settle}>
      <List.Provider value={context}>
        <Reorder.Group
          {...props}
          as={as}
          axis={axis}
          values={values}
          onReorder={(next, moved) => {
            onReorder(next);
            if (moved !== undefined && held.current === moved)
              announceMove(moved, next);
          }}
        >
          {children}
        </Reorder.Group>
        <span id={instructionsId} hidden>
          Press Space to pick up, then the arrow keys to move. Space drops it
          and Escape cancels.
        </span>
        <span className="sr-only" role="status">
          {said}
        </span>
      </List.Provider>
    </MotionConfig>
  );
}

/**
 * One movable item. Drag it anywhere, or only by the `ReorderHandle` inside it
 * when `handle` is set, which keeps its own controls easy to press and its text
 * selectable. Without a handle the item takes focus: Space picks it up and the
 * arrow keys move it. Use `as="button"` when pressing the item does something.
 */
export function ReorderItem({
  value,
  handle = false,
  as = "li",
  children,
  className,
  ...props
}: {
  value: string;
  handle?: boolean;
  as?: "li" | "div" | "button";
  children: ReactNode;
} & Pick<
  ComponentProps<"div">,
  | "id"
  | "className"
  | "role"
  | "aria-selected"
  | "aria-pressed"
  | "aria-controls"
  | "onClick"
>) {
  const { hold, instructionsId } = useInside(useContext(List), "ReorderList");
  const controls = useDragControls();
  const [dragging, setDragging] = useState(false);
  const [held, setHeld] = useState(false);

  // Motion picks up, moves and drops the item. This follows along, to lift it
  // and say what happened.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === " " && !event.repeat) {
      setHeld(!held);
      hold(value, held ? "drop" : "pick up");
    } else if (event.key === "Escape" && held) {
      // Only cancel the move, not a dialog around the list.
      event.stopPropagation();
      setHeld(false);
      hold(value, "cancel");
    }
  };
  const onBlur = (_event: FocusEvent) => {
    if (!held) return;
    setHeld(false);
    hold(value, "drop");
  };
  return (
    <Reorder.Item
      {...props}
      {...(handle
        ? { tabIndex: undefined }
        : { onKeyDown, onBlur, "aria-describedby": instructionsId })}
      {...(as === "button" && { type: "button" as const })}
      as={as}
      value={value}
      layout="position"
      dragListener={!handle}
      dragControls={controls}
      dragTransition={{ bounceStiffness: 500, bounceDamping: 45 }}
      onDragStart={() => setDragging(true)}
      onDragEnd={() => setDragging(false)}
      className={
        className ? `buzz-reorder-item ${className}` : "buzz-reorder-item"
      }
      data-reorder-item=""
      data-dragging={dragging || held || undefined}
    >
      <Item.Provider value={{ value, start: (event) => controls.start(event) }}>
        {children}
      </Item.Provider>
    </Reorder.Item>
  );
}

/** The grip for a `ReorderItem` with `handle` set. It takes focus, and the
 * arrow keys move its item. */
export function ReorderHandle() {
  const { labelOf, step } = useInside(useContext(List), "ReorderList");
  const { value, start } = useInside(useContext(Item), "ReorderItem");
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const back = ["ArrowUp", rtl ? "ArrowRight" : "ArrowLeft"];
    const forward = ["ArrowDown", rtl ? "ArrowLeft" : "ArrowRight"];
    const delta = back.includes(event.key)
      ? -1
      : forward.includes(event.key)
        ? 1
        : undefined;
    if (!delta) return;
    event.preventDefault();
    step(value, delta);
  };
  return (
    <IconButton
      data-reorder-handle=""
      aria-label={`Reorder ${labelOf(value)}`}
      title="Drag, or use the arrow keys, to reorder"
      size="sm"
      variant="glyph"
      icon={<GripVerticalIcon size={16} aria-hidden="true" />}
      onPointerDown={start}
      onKeyDown={onKeyDown}
    />
  );
}
