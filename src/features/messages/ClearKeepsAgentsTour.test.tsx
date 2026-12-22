// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import { act, cleanup, render, screen } from "@testing-library/react";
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
  tours.declare({ key: clearKeepsAgentsTourKey, kind: "whats-new" });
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
  await pass(SETTLE_MS);
  expect(cards()).toBe(1);
  view.rerender(both(1, 1));
  expect(cards()).toBe(1);
  // The other composer's own wait runs out, and it closes nothing.
  await pass(SETTLE_MS * 3);
  expect(cards()).toBe(1);
  // Once the first composer goes, a clear in the other can show it.
  view.rerender(both(null, 1));
  expect(cards()).toBe(0);
  view.rerender(both(null, 2));
  await pass(0);
  expect(cards()).toBe(1);
});

it("never opens over an open mention list, and waits for a later clear", async () => {
  const view = render(both(0, 0));
  const list = document.createElement("div");
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Mention suggestions");
  document.body.append(list);
  view.rerender(both(1, 0));
  await pass(SETTLE_MS * 2);
  expect(cards()).toBe(0);
  list.remove();
  await pass(SETTLE_MS * 2);
  expect(cards()).toBe(0);
  view.rerender(both(2, 0));
  await pass(SETTLE_MS);
  expect(cards()).toBe(1);
});

it("stops asking soon after a clear that got no turn, and asks again on the next", async () => {
  const other = "buzz.test/other";
  tours.declare({ key: other, kind: "whats-new", priority: 1 });
  const withdraw = tours.request(other);
  const view = render(both(0, 0));
  view.rerender(both(1, 0));
  await pass(SETTLE_MS * 2);
  expect(tours.current()).toBe(other);
  withdraw();
  // The next day, with the message still cleared, it doesn't open by itself.
  await pass(24 * 60 * 60 * 1000);
  expect(cards()).toBe(0);
  view.rerender(both(2, 0));
  await pass(SETTLE_MS);
  expect(cards()).toBe(1);
});
