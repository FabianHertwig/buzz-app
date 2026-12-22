import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Report = (
  entries: Array<{ target: Element; isIntersecting: boolean }>,
) => void;
// The queue watches each image twice: near its scroller, and in the window.
let reports: { near?: Report; shown?: Report };
let frames: FrameRequestCallback[];
let queue: typeof import("./image-queue");
const frame = () => {
  for (const run of frames.splice(0)) run(0);
};
const report = (to: "near" | "shown", isIntersecting: boolean, of: Element[]) =>
  reports[to]?.(of.map((target) => ({ target, isIntersecting })));

beforeEach(async () => {
  frames = [];
  reports = {};
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) =>
    frames.push(run),
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: Report, options?: IntersectionObserverInit) {
        reports[options?.rootMargin ? "near" : "shown"] = callback;
      }
      observe() {}
      unobserve() {}
    },
  );
  queue = await import("./image-queue");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function boxes(count: number, parent: Element = document.body) {
  return Array.from({ length: count }, () =>
    parent.appendChild(document.createElement("span")),
  );
}

it("loads a frame's share at a time, in view first, and nothing far from view", () => {
  const started: Element[] = [];
  const all = boxes(60);
  for (const box of all) queue.queueLoad(box, () => started.push(box));
  // The observers' first reports come after the first frame.
  frame();
  expect(started).toEqual(all.slice(0, 24));
  report("near", false, all.slice(50));
  report("shown", true, all.slice(40, 50));
  frame();
  expect(started.slice(24)).toEqual([
    ...all.slice(40, 50),
    ...all.slice(24, 38),
  ]);
  frame();
  frame();
  expect(started).toHaveLength(50);

  report("near", true, all.slice(50));
  frame();
  expect(started).toHaveLength(60);
});

it("loads nothing for an image that left before its turn", () => {
  const start = vi.fn();
  const box = document.body.appendChild(document.createElement("span"));
  const cancel = queue.queueLoad(box, start);
  cancel();
  frame();
  expect(start).not.toHaveBeenCalled();
});

it("slows loads and holds touch-ups only while the reader scrolls that scroller", () => {
  const timeline = document.body.appendChild(document.createElement("div"));
  const sidebar = document.body.appendChild(document.createElement("div"));
  const all = boxes(10, timeline);
  const first = timeline.firstElementChild as Element;
  const loaded: Element[] = [];
  const touchUp = vi.fn();
  for (const box of all) queue.queueLoad(box, () => loaded.push(box));
  const image = timeline.appendChild(document.createElement("img"));
  queue.queueTouchUp(image, touchUp);
  report("shown", true, [image]);

  // A jump or a restored position scrolls without the reader's hand.
  timeline.dispatchEvent(new Event("scroll"));
  expect(queue.scrolling(first)).toBe(false);

  sidebar.dispatchEvent(new Event("wheel", { bubbles: true }));
  sidebar.dispatchEvent(new Event("scroll"));
  expect(queue.scrolling(first)).toBe(false);

  timeline.dispatchEvent(new Event("wheel", { bubbles: true }));
  timeline.dispatchEvent(new Event("scroll"));
  expect(queue.scrolling(first)).toBe(true);
  frame();
  expect(loaded).toEqual(all.slice(0, 8));
  expect(touchUp).not.toHaveBeenCalled();

  // It coasts on without further input, then stops.
  vi.advanceTimersByTime(100);
  timeline.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(100);
  expect(queue.scrolling(first)).toBe(true);
  vi.advanceTimersByTime(100);
  expect(queue.scrolling(first)).toBe(false);
  frame();
  expect(loaded).toEqual(all);
  expect(touchUp).toHaveBeenCalledOnce();
});
