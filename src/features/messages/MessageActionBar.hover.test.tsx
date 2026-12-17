// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, type ComponentProps } from "react";
import { MessageActionBar } from "./MessageActionBar";
import { OVERLAPPING_CONTROL_REST_MS } from "../../shared/design-system/ui/hoverIntent";

// The hover owner reads event timestamps, which jsdom takes from its own
// realm's clock. This file runs on the forks project, where fake timers move
// that clock too.
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function Row({
  arrived,
  ...props
}: ComponentProps<typeof MessageActionBar> & { arrived?: boolean }) {
  const rowRef = useRef<HTMLDivElement>(null);
  // A message that arrives under the pointer is hovered before any event.
  const hovered = arrived ? { "data-test-hovered": "" } : {};
  return (
    <div ref={rowRef} data-testid="message" {...hovered}>
      <div data-message-action-anchor {...hovered}>
        <span>Message bubble</span>
      </div>
      <MessageActionBar {...props} rowRef={rowRef} />
    </div>
  );
}

function pointerMedia() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
}

// jsdom never matches :hover. Stand in for it with an attribute on the element
// under the pointer and its ancestors, and send the events a move there sends.
function pointerAt() {
  const { matches, querySelector } = Element.prototype;
  const hovered = "[data-test-hovered]";
  const swap = (selector: string) => selector.replaceAll(":hover", hovered);
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (
    this: Element,
    selector: string,
  ) {
    return matches.call(this, swap(selector));
  });
  vi.spyOn(Element.prototype, "querySelector").mockImplementation(function (
    this: Element,
    selector: string,
  ) {
    return querySelector.call(this, swap(selector));
  });
  const ancestors = (node: Element) => {
    const path: Element[] = [];
    for (let at: Element | null = node; at; at = at.parentElement)
      path.push(at);
    return path;
  };
  let current: Element | undefined;
  const at = (y: number) => ({ clientX: 50, clientY: y, pointerType: "mouse" });
  return {
    /** The pointer arrives at `y` over `target`, and 1 ms passes. */
    move(target: Element, y: number) {
      if (target !== current) {
        const left = current ? ancestors(current) : [];
        for (const node of left) node.removeAttribute("data-test-hovered");
        fireEvent.pointerOver(target, at(y));
        // pointerenter alone: the shorthand also sends pointerover.
        for (const node of ancestors(target)) {
          node.setAttribute("data-test-hovered", "");
          if (!left.includes(node))
            fireEvent(node, createEvent.pointerEnter(node, at(y)));
        }
        current = target;
      }
      fireEvent.pointerMove(target, at(y));
      act(() => vi.advanceTimersByTime(1));
    },
    press(target: Element, y: number) {
      fireEvent.pointerDown(target, at(y));
    },
  };
}

/**
 * A message beside one the pointer rests on at `y`. Both have registered with
 * the timeline's shared hover owner, as rows the pointer has crossed have.
 */
function fromNeighbour(y: number) {
  pointerMedia();
  // Installs the clipboard that Copy link writes to.
  userEvent.setup();
  vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  vi.useFakeTimers();
  const rows = (arrival = false) => (
    <>
      <Row link="buzz://link" copyText={() => "Hello"} />
      <Row copyText={() => "Neighbour"} />
      {arrival && <Row arrived copyText={() => "Arrival"} />}
    </>
  );
  const { rerender } = render(rows());
  const [row, neighbour] = screen.getAllByTestId("message");
  if (!row || !neighbour) throw new Error("Expected two messages");
  const pointer = pointerAt();
  const rest = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  pointer.move(within(neighbour).getByText("Message bubble"), y);
  rest(OVERLAPPING_CONTROL_REST_MS);
  const actions = within(row);
  return {
    ...pointer,
    rest,
    bubble: actions.getByText("Message bubble"),
    button: (name: string) =>
      actions.getByRole("button", { name, hidden: true }),
    status: () => actions.getByRole("status", { hidden: true }).textContent,
    shown: () => row.hasAttribute("data-actions-revealed"),
    /** A message arrives under the pointer; returns whether it is shown. */
    arrive() {
      rerender(rows(true));
      const arrival = screen.getAllByTestId("message").at(-1);
      return () => !!arrival?.hasAttribute("data-actions-revealed");
    },
  };
}

// A toolbar opens above its message. A pointer that enters moving upward is
// heading for the content it would cover, so the toolbar waits for a rest.
it("waits for the pointer to rest on a message it entered moving upward", () => {
  const { move, rest, bubble, shown } = fromNeighbour(300);
  move(bubble, 290);
  expect(shown()).toBe(false);
  rest(OVERLAPPING_CONTROL_REST_MS - 2);
  // Movement on the message restarts the wait.
  move(bubble, 288);
  rest(OVERLAPPING_CONTROL_REST_MS - 2);
  expect(shown()).toBe(false);
  rest(1);
  expect(shown()).toBe(true);
});

it("shows a message entered moving upward as soon as it is pressed", () => {
  const { move, press, bubble, shown } = fromNeighbour(300);
  move(bubble, 290);
  expect(shown()).toBe(false);
  press(bubble, 290);
  expect(shown()).toBe(true);
});

it("never shows a message the pointer crossed moving upward without resting", () => {
  const { move, rest, bubble, shown } = fromNeighbour(300);
  move(bubble, 290);
  expect(shown()).toBe(false);
  move(document.body, 280);
  rest(OVERLAPPING_CONTROL_REST_MS);
  expect(shown()).toBe(false);
});

it("shows a message entered moving downward at once", () => {
  const { move, bubble, shown } = fromNeighbour(100);
  move(bubble, 110);
  expect(shown()).toBe(true);
});

// Only the pointer's events trim its path, so one that stopped after moving
// upward still reads as moving. It has not entered what arrives under it.
it("shows a message that arrives under a pointer stopped after moving upward at once", async () => {
  const { move, rest, arrive } = fromNeighbour(300);
  move(document.body, 290);
  rest(OVERLAPPING_CONTROL_REST_MS);
  const shown = arrive();
  // The next frame places the toolbar; a rest would take longer.
  await act(() => vi.advanceTimersByTimeAsync(16));
  expect(shown()).toBe(true);
});

// Copy link's check holds the toolbar open, and the row observes the pointer
// again when the check clears. Its hover carries on: the pointer entered the
// message before, however it has moved within the message since.
it("keeps the toolbar under a pointer that rested on the message when Copy link's check clears", async () => {
  const { move, rest, bubble, button, status, shown } = fromNeighbour(300);
  move(bubble, 290);
  rest(OVERLAPPING_CONTROL_REST_MS);
  expect(shown()).toBe(true);
  // From the keyboard: the pointer stays where it rested.
  await act(async () => fireEvent.click(button("Copy link")));
  expect(status()).toBe("Copied");
  rest(1500);
  expect(status()).toBe("");
  // The next frame places the toolbar again; a rest would take longer.
  await act(() => vi.advanceTimersByTimeAsync(16));
  expect(shown()).toBe(true);
});

it("keeps the toolbar under a pointer that just moved up within it when Copy link's check clears", async () => {
  const { move, press, rest, bubble, button, status, shown } =
    fromNeighbour(100);
  move(bubble, 110);
  move(button("Copy link"), 30);
  press(button("Copy link"), 30);
  await act(async () => fireEvent.click(button("Copy link")));
  expect(status()).toBe("Copied");
  rest(1500 - 20);
  // Up onto the next control just before the check clears.
  move(button("More message actions"), 24);
  rest(19);
  expect(status()).toBe("");
  await act(() => vi.advanceTimersByTimeAsync(16));
  expect(shown()).toBe(true);
});

it("keeps the toolbar under a pointer that just moved up within the message when Copy link's check clears", async () => {
  const { move, press, rest, bubble, button, status, shown } =
    fromNeighbour(100);
  move(bubble, 110);
  move(button("Copy link"), 30);
  press(button("Copy link"), 30);
  await act(async () => fireEvent.click(button("Copy link")));
  expect(status()).toBe("Copied");
  // Back onto the message, then up within it just before the check clears.
  move(bubble, 120);
  rest(1500 - 21);
  move(bubble, 110);
  rest(19);
  expect(status()).toBe("");
  await act(() => vi.advanceTimersByTimeAsync(16));
  expect(shown()).toBe(true);
});

// The check shows the toolbar by itself. A pointer that entered moving upward
// in that time has not rested, so no hover carries on when the check clears.
it("waits for a pointer that entered the message moving upward just before Copy link's check clears", async () => {
  const { move, rest, bubble, button, status, shown } = fromNeighbour(300);
  // From the keyboard: the pointer is still on the neighbour.
  fireEvent.focusIn(bubble);
  await act(async () => fireEvent.click(button("Copy link")));
  expect(status()).toBe("Copied");
  rest(1500 - 20);
  move(bubble, 290);
  expect(shown()).toBe(true);
  rest(19);
  expect(status()).toBe("");
  await act(() => vi.advanceTimersByTimeAsync(16));
  expect(shown()).toBe(false);
  rest(OVERLAPPING_CONTROL_REST_MS);
  expect(shown()).toBe(true);
});
