// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { sidebarScrollAnchor } from "./sidebar-scroll-anchor";

function rect(top: number, height: number, left = 0, width = 240): DOMRect {
  return {
    x: left,
    y: top,
    top,
    left,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

it("keeps scroll position across row insertions above the viewport without elementsFromPoint", () => {
  const viewport = document.createElement("div");
  document.body.append(viewport);
  let scrollTop = 200;
  Object.defineProperties(viewport, {
    scrollTop: {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
    },
    clientHeight: { get: () => 400 },
    getBoundingClientRect: { value: () => rect(0, 400) },
  });

  // 20 rows, each 40px tall. At scrollTop=200, row 5 sits at top=0.
  let shift = 0;
  const rows: HTMLElement[] = [];
  for (let i = 0; i < 20; i++) {
    const row = document.createElement("button");
    row.dataset.variant = "row";
    if (i === 5) row.setAttribute("inert", "");
    Object.defineProperty(row, "getBoundingClientRect", {
      value: () => rect(i * 40 - scrollTop + shift, 40),
    });
    viewport.append(row);
    rows.push(row);
  }

  const elementsFromPoint = vi.fn(() => []);
  Object.defineProperty(document, "elementsFromPoint", {
    configurable: true,
    value: elementsFromPoint,
  });

  const adjustments: number[] = [];
  const anchor = sidebarScrollAnchor(viewport, (next) => {
    adjustments.push(next);
    scrollTop = next;
  });

  anchor.capture();
  // Binary search path skips document.elementsFromPoint when no row is moving.
  expect(elementsFromPoint).not.toHaveBeenCalled();

  // Inserting 2 rows (80px) above the viewport pushes visible rows down by 80px.
  shift = 80;
  anchor.refresh();
  expect(adjustments).toEqual([280]);

  // Animated slide ([data-moving]) falls back to hit-testing.
  rows[6]?.setAttribute("data-moving", "");
  anchor.capture();
  expect(elementsFromPoint).toHaveBeenCalled();
  anchor.dispose();
});

it("skips forced scrollTop reads on refresh while at scrollTop 0 with no anchors", () => {
  const viewport = document.createElement("div");
  document.body.append(viewport);
  let reads = 0;
  Object.defineProperty(viewport, "scrollTop", {
    get: () => {
      reads++;
      return 0;
    },
  });
  const anchor = sidebarScrollAnchor(viewport, () => {});
  anchor.capture();
  expect(reads).toBe(1);
  anchor.refresh();
  anchor.refresh(true);
  expect(reads).toBe(1);
  anchor.dispose();
});
