// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScrollRow } from "./ScrollRow";

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  HTMLElement.prototype.setPointerCapture = () => {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function drawRow() {
  const open = vi.fn();
  render(
    <ScrollRow data-testid="row">
      <button type="button" onClick={open}>
        Card
      </button>
    </ScrollRow>,
  );
  const row = screen.getByTestId("row");
  Object.defineProperty(row, "scrollWidth", { value: 800 });
  Object.defineProperty(row, "clientWidth", { value: 400 });
  const card = screen.getByRole("button", { name: "Card" });
  // A mouse press on the card that moves past the slop, then lets go.
  const drag = () => {
    const at = { pointerId: 1, pointerType: "mouse", button: 0 };
    fireEvent.pointerDown(card, { ...at, clientX: 100 });
    fireEvent.pointerMove(card, { ...at, clientX: 60 });
    fireEvent.pointerUp(card, { ...at, clientX: 60 });
  };
  return { open, card, drag };
}

it("keeps the click a drag ends on from opening the card", () => {
  const { open, card, drag } = drawRow();
  drag();
  fireEvent.click(card, { detail: 1 });
  expect(open).not.toHaveBeenCalled();
});

it("opens the card from the keyboard after a drag that no click followed", () => {
  const { open, card, drag } = drawRow();
  drag();
  // Enter on a focused button dispatches a click with no press count.
  fireEvent.click(card, { detail: 0 });
  expect(open).toHaveBeenCalledOnce();
});

it("opens the card on a later click after a drag that no click followed", async () => {
  const { open, card, drag } = drawRow();
  drag();
  await new Promise((resolve) => setTimeout(resolve));
  fireEvent.click(card, { detail: 1 });
  expect(open).toHaveBeenCalledOnce();
});

it("glides past a hidden item rather than stopping on it", () => {
  render(
    <ScrollRow data-testid="row">
      <div data-testid="first">First</div>
      <div hidden>Blank</div>
      <div data-testid="last">Last</div>
    </ScrollRow>,
  );
  const row = screen.getByTestId("row");
  let left = 0;
  Object.defineProperties(row, {
    scrollWidth: { value: 1200 },
    clientWidth: { value: 400 },
    scrollLeft: { get: () => left, set: (value: number) => (left = value) },
  });
  // Shown items start at 0 and 600 along the row; the hidden one has no box.
  const place = (testId: string, start: number) => {
    const item = screen.getByTestId(testId);
    const box = () => ({ left: start - left }) as DOMRect;
    item.getBoundingClientRect = box;
    item.getClientRects = () => [box()] as unknown as DOMRectList;
  };
  place("first", 0);
  place("last", 600);
  const at = { pointerId: 1, pointerType: "mouse", button: 0 };
  fireEvent.pointerDown(row, { ...at, clientX: 500 });
  fireEvent.pointerMove(row, { ...at, clientX: 250 });
  fireEvent.pointerUp(row, { ...at, clientX: 250 });
  // Let go at 250 with no speed: the nearest item start is the first's.
  expect(left).toBe(0);
});

it("settles the first sideways wheel on an item, though snapping starts with it", async () => {
  render(
    <ScrollRow data-testid="row">
      <div data-testid="first">First</div>
      <div data-testid="second">Second</div>
    </ScrollRow>,
  );
  const row = screen.getByTestId("row");
  let left = 0;
  Object.defineProperties(row, {
    scrollWidth: { value: 800 },
    clientWidth: { value: 400 },
    scrollLeft: { get: () => left, set: (value: number) => (left = value) },
  });
  for (const [testId, start] of [
    ["first", 0],
    ["second", 150],
  ] as const) {
    const item = screen.getByTestId(testId);
    const box = () => ({ left: start - left }) as DOMRect;
    item.getBoundingClientRect = box;
    item.getClientRects = () => [box()] as unknown as DOMRectList;
  }
  fireEvent.wheel(row, { deltaX: 120 });
  // The browser scrolled the row before its snapping applied.
  left = 120;
  fireEvent.scroll(row);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(left).toBe(150);
});
