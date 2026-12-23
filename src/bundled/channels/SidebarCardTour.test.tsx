// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SeenStore } from "../../shared/design-system/ui/EducationHint";
import { readView, writeView } from "../../shared/view-state";
import {
  SidebarCardResize,
  answerShownCommunities,
  useSidebarCardSize,
} from "./SidebarCardResize";
import {
  SeenContext,
  fromEarlierSidebarKey,
  sidebarTourKey,
} from "./seen-context";
import { keepMessy, runTidyShow, tidyShow } from "./tidy-show";

/** How the sidebar's cards size around the tour: full until it's answered in
 * a community coming from the earlier sidebar, then what the answer saved. */

const ROW = 32;
const gripTip = "buzz.channels/sidebar-grip-tip";
let marks: Set<string>;
const listeners = new Set<() => void>();
const seen: SeenStore = {
  has: (key) => marks.has(key),
  mark: (key) => {
    marks.add(key);
    for (const listener of listeners) listener();
  },
  subscribe: (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
/** A new account: the tour is marked seen without ever being shown. */
const answer = () => act(() => seen.mark(sidebarTourKey));
/** What the tour does once answered in the community on screen. */
const answered = () => {
  answerShownCommunities();
  seen.mark(fromEarlierSidebarKey);
  seen.mark(sidebarTourKey);
};
/** Reports from the cards' size observers, as a re-wrap would send. */
let resized: () => void = () => {};

beforeEach(() => {
  localStorage.clear();
  marks = new Set();
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    run(0);
    return 1;
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(report: () => void) {
        resized = report;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // Reduced motion: the tidy show trims at once.
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Card({
  card,
  rows,
  scope = "scope",
}: {
  card: string;
  rows: number;
  scope?: string;
}) {
  const [size, resize, toggle, tidy] = useSidebarCardSize(scope, card);
  return (
    <div data-testid={card} data-size={String(size)}>
      <SidebarCardResize
        label={card}
        size={size}
        onResize={resize}
        onToggle={toggle}
        tidy={tidy}
      >
        {Array.from({ length: rows }, (_, index) => `Row ${index}`).map(
          (row) => (
            <div key={row} data-card-row="">
              <button type="button">{row}</button>
            </div>
          ),
        )}
      </SidebarCardResize>
    </div>
  );
}

function sidebar(cards: Record<string, number>, scope = "scope") {
  return render(
    <SeenContext.Provider value={seen}>
      {Object.entries(cards).map(([card, rows]) => (
        <Card key={card} card={card} rows={rows} scope={scope} />
      ))}
    </SeenContext.Provider>,
  );
}

const size = (card: string) => screen.getByTestId(card).dataset.size;
const saved = () => readView<unknown>("scope", "sidebar:card-sizes", {});
const ALL = String(Number.MAX_SAFE_INTEGER);

/** jsdom has no layout: stack every list's rows at a fixed pitch, or wrap
 * them as tiles, `perRow` to a line. */
function layOut(perRow = 1) {
  for (const list of document.querySelectorAll<HTMLElement>(
    "[data-card-row]:first-child",
  )) {
    const parent = list.parentElement as HTMLElement;
    const rows = [...parent.querySelectorAll<HTMLElement>("[data-card-row]")];
    for (const [index, row] of rows.entries()) {
      const line = Math.floor(index / perRow);
      row.getBoundingClientRect = () =>
        ({ top: line * ROW, bottom: (line + 1) * ROW }) as DOMRect;
    }
    parent.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    const full = Math.ceil(rows.length / perRow) * ROW;
    Object.defineProperty(parent, "scrollHeight", {
      value: full,
      configurable: true,
    });
    Object.defineProperty(parent, "offsetHeight", {
      get: () => Number.parseFloat(parent.style.maxHeight) || full,
      configurable: true,
    });
  }
}

it("keeps unsized cards full until the tour is answered, except Solo", () => {
  sidebar({ "group:work": 12, solo: 12 });
  expect(size("group:work")).toBe(ALL);
  expect(size("solo")).toBe("undefined");
});

it("leaves a community already sized on the new sidebar as it is", () => {
  writeView("scope", "sidebar:card-sizes", { "group:home": 3 });
  sidebar({ "group:work": 12, "group:home": 12 });
  expect(size("group:work")).toBe("undefined");
  expect(size("group:home")).toBe("3");
});

it("keeps the first answer about the community while the tour is open", async () => {
  sidebar({ "group:work": 12, "group:home": 12 });
  // Sizing one card mid-tour doesn't make the community count as sized.
  act(() => writeView("scope", "sidebar:card-sizes", { "group:home": 4 }));
  expect(size("group:work")).toBe(ALL);
  expect(size("group:home")).toBe("4");
});

it("trims unsized cards to the default once the tour is answered", async () => {
  sidebar({ "group:work": 12 });
  await act(() => runTidyShow(answered));
  expect(size("group:work")).toBe("undefined");
  expect(saved()).toEqual({});
});

it("keeps what shows on Stay messy, and later cards start at the default", () => {
  const view = sidebar({ "group:work": 12, "group:home": 4 });
  act(() => keepMessy(answered));
  // Only the card that would have trimmed saves full.
  expect(saved()).toEqual({ "group:work": Number.MAX_SAFE_INTEGER });
  expect(size("group:work")).toBe(ALL);
  expect(size("group:home")).toBe("undefined");
  view.unmount();
  sidebar({ "group:work": 12, "group:new": 12 });
  expect(size("group:new")).toBe("undefined");
});

it("retires the grip tip only for a resize that changes what shows", () => {
  answer();
  sidebar({ "group:work": 5 });
  layOut();
  const grip = screen.getByRole("separator", { name: "Resize group:work" });
  // Five rows already all show: double-clicking changes nothing.
  fireEvent.doubleClick(grip);
  expect(marks.has(gripTip)).toBe(false);
  // A press and release without moving is half of a double-click.
  fireEvent.pointerDown(grip, { button: 0, pointerId: 1, clientY: 160 });
  fireEvent.pointerUp(window, { pointerId: 1, clientY: 160 });
  expect(marks.has(gripTip)).toBe(false);
  fireEvent.keyDown(grip, { key: "ArrowUp" });
  expect(marks.has(gripTip)).toBe(true);
});

it("keeps focus on the grip when a keyboard resize retires its tip", () => {
  answer();
  sidebar({ "group:work": 9 });
  layOut();
  const grip = screen.getByRole("separator", { name: "Resize group:work" });
  grip.focus();
  fireEvent.keyDown(grip, { key: "ArrowUp" });
  expect(marks.has(gripTip)).toBe(true);
  expect(
    screen.getByRole("separator", { name: "Resize group:work" }),
  ).toHaveFocus();
});

it("doesn't count icons that all fit at the default as trimming", () => {
  sidebar({ "group:work": 8 });
  // Eight icons, four to a line: seven rounds up to all eight.
  layOut(4);
  act(() => resized());
  expect(tidyShow.pending()).toBe(false);
  fireEvent.doubleClick(
    screen.getByRole("separator", { name: "Resize group:work" }),
  );
  expect(marks.has(gripTip)).toBe(false);
});

it("leaves other communities showing everything once answered, Solo at the default", () => {
  const here = sidebar({ "group:work": 12 });
  act(() => keepMessy(answered));
  here.unmount();
  sidebar({ "group:work": 12, solo: 12 }, "elsewhere");
  expect(size("group:work")).toBe(ALL);
  expect(size("solo")).toBe("undefined");
});

it("starts a new account's cards at the default", () => {
  answer();
  sidebar({ "group:work": 12 });
  expect(size("group:work")).toBe("undefined");
});

it("ignores a community recorded as earlier once the person turns out new", () => {
  sidebar({ "group:work": 12 });
  expect(size("group:work")).toBe(ALL);
  answer();
  expect(size("group:work")).toBe("undefined");
});
