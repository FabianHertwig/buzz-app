// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SETTLE_MS, ToursService } from "../tours/service";
import { ClearKeepsAgentsTour } from "./ClearKeepsAgentsTour";
import { clearKeepsAgentsTourKey } from "./keep-agents-preference";

let root: Context;
let tours: ToursService;
beforeEach(() => {
  vi.useFakeTimers();
  root = new Context();
  const marked = new Set<string>();
  tours = new ToursService(root, {
    has: (key) => marked.has(key),
    mark: (key) => void marked.add(key),
    subscribe: () => () => {},
  });
  tours.declare({
    key: clearKeepsAgentsTourKey,
    kind: "whats-new",
    immediate: true,
  });
});
afterEach(async () => {
  cleanup();
  await root.fiber.dispose();
  vi.useRealTimers();
});

/** Reads the tours as the app's composers do: a new proxy on every render. */
function Composer({ clears }: { clears: number }) {
  const anchor = useRef<HTMLDivElement>(null);
  return (
    <div ref={anchor}>
      <ClearKeepsAgentsTour
        presented
        tours={root.reflect.get("tours")}
        clears={clears}
        anchorRef={anchor}
        onAnswer={() => {}}
      />
    </div>
  );
}
/** The main composer and a thread's, with how often each has been cleared. */
const both = (main: number | null, thread: number) => (
  <>
    {main !== null && <Composer key="main" clears={main} />}
    <Composer key="thread" clears={thread} />
  </>
);
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const cards = () =>
  screen.queryAllByRole("heading", { name: "Your agents stay tagged" }).length;

it("shows on one composer at a time, and a clear in another doesn't move or hide it", async () => {
  const view = render(both(0, 0));
  view.rerender(both(1, 0));
  await pass(0);
  expect(cards()).toBe(1);
  view.rerender(both(1, 1));
  await pass(SETTLE_MS * 3);
  expect(cards()).toBe(1);
  // Once the first composer goes, a clear in the other can show it.
  view.rerender(both(null, 1));
  await pass(SETTLE_MS * 3);
  expect(cards()).toBe(0);
  view.rerender(both(null, 2));
  await pass(0);
  expect(cards()).toBe(1);
});

it("a covering thread can show and answer the card while the main composer is inert", async () => {
  const sheet = (covered: boolean, main: number, thread: number) => (
    <>
      <div inert={covered}>
        <Composer clears={main} />
      </div>
      {covered && <Composer clears={thread} />}
    </>
  );
  const view = render(sheet(false, 0, 0));
  view.rerender(sheet(false, 1, 0));
  await pass(0);
  expect(cards()).toBe(1);
  view.rerender(sheet(true, 1, 0));
  await pass(0);
  expect(cards()).toBe(0);
  expect(tours.current()).toBeUndefined();
  view.rerender(sheet(true, 1, 1));
  await pass(0);
  expect(cards()).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
  view.rerender(sheet(false, 1, 1));
  await pass(0);
  expect(cards()).toBe(0);
});

it("shows at once over a tour that's open, which comes back once it's answered", async () => {
  const other = "buzz.test/other";
  tours.declare({ key: other, kind: "whats-new" });
  tours.request(other);
  await pass(SETTLE_MS);
  expect(tours.current()).toBe(other);
  const view = render(both(0, 0));
  view.rerender(both(1, 0));
  await pass(0);
  expect(cards()).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
  expect(cards()).toBe(0);
  expect(tours.current()).toBe(other);
});

it("never shows again once it's answered", async () => {
  const view = render(both(0, 0));
  view.rerender(both(1, 0));
  await pass(0);
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  view.rerender(both(2, 1));
  await pass(24 * 60 * 60 * 1000);
  expect(cards()).toBe(0);
});

it("waits behind a modal that's open, then shows", async () => {
  const modal = document.createElement("div");
  modal.setAttribute("aria-modal", "true");
  document.body.append(modal);
  const view = render(both(0, 0));
  view.rerender(both(1, 0));
  await pass(0);
  expect(cards()).toBe(0);
  modal.remove();
  await pass(0);
  expect(cards()).toBe(1);
});
