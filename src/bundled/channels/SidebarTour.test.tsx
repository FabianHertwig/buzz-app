// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, expect, test, vi, type Mock } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import type { SeenStore } from "../../shared/design-system/ui/EducationHint";
import type { Tours } from "../../features/tours/service";
import { SeenContext, ToursContext } from "./seen-context";
import { SidebarTour, sidebarTourPages } from "./SidebarTour";
import { sidebarTourKey } from "./seen-context";
import { tidyShow } from "./tidy-show";

const firstTitle = "Meet the new sidebar";

let marks: Set<string>;
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
const seen: SeenStore = {
  has: (key) => marks.has(key),
  mark: (key) => {
    marks.add(key);
    notify();
  },
  subscribe: (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** Grants the turn to whoever asks while the tour is unseen. */
const asking = new Set<string>();
const tours: Tours = {
  declare: () => () => {},
  request: (key) => {
    asking.add(key);
    notify();
    return () => {
      asking.delete(key);
      notify();
    };
  },
  current: () => [...asking].find((key) => !marks.has(key)),
  end: (key) => seen.mark(key),
  subscribe: seen.subscribe,
};

let unregister: (() => void) | undefined;
let keep: Mock<() => void>;
beforeEach(() => {
  marks = new Set();
  keep = vi.fn<() => void>();
  // Reduced motion: "Tidy it up" trims at once.
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  unregister?.();
  unregister = undefined;
});

/** A card that would trim, so the tour asks about tidying. */
function untidyCard() {
  const rows = document.createElement("div");
  document.body.append(rows);
  unregister = tidyShow.register("scope/card", rows, 3, keep);
}

function mount(ready = true, aside = document.createElement("aside")) {
  const list = document.createElement("div");
  aside.append(list);
  document.body.append(aside);
  const listRef = createRef<HTMLElement | null>() as {
    current: HTMLElement | null;
  };
  listRef.current = list;
  return render(
    <SeenContext.Provider value={seen}>
      <ToursContext.Provider value={tours}>
        <SidebarTour listRef={listRef} ready={ready} />
      </ToursContext.Provider>
    </SeenContext.Provider>,
  );
}

test("sidebar tour waits for the layout, then shows its pages in order", async () => {
  const user = userEvent.setup();
  const view = mount(false);
  expect(screen.queryByText(firstTitle)).toBeNull();
  view.unmount();
  untidyCard();
  mount();
  for (const page of sidebarTourPages.slice(0, -1)) {
    expect(screen.getByText(page.title)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
  }
  expect(screen.getByText("Want a tidier sidebar?")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Tidy it up" }));
  expect(screen.queryByText("Want a tidier sidebar?")).toBeNull();
  expect(keep).not.toHaveBeenCalled();
  expect(marks.has(sidebarTourKey)).toBe(true);
});

test("sidebar tour ends on reordering, without the question, when no card would trim", async () => {
  const user = userEvent.setup();
  mount();
  // Every page before reordering, which is now the last.
  for (let page = 0; page < sidebarTourPages.length - 2; page++)
    await user.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("Reorder workspaces")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Stay messy" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Got it" }));
  expect(marks.has(sidebarTourKey)).toBe(true);
});

test("sidebar tour stays away once seen on this device", () => {
  marks.add(sidebarTourKey);
  mount();
  expect(screen.queryByText(firstTitle)).toBeNull();
});

test("closing the sidebar tour also counts as seen", async () => {
  const user = userEvent.setup();
  mount();
  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByText(firstTitle)).toBeNull();
  expect(marks.has(sidebarTourKey)).toBe(true);
});

test("closing early, with the question to come, keeps what shows", async () => {
  const user = userEvent.setup();
  untidyCard();
  mount();
  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(keep).toHaveBeenCalledOnce();
  expect(marks.has(sidebarTourKey)).toBe(true);
});

test("Stay messy keeps what shows", async () => {
  const user = userEvent.setup();
  untidyCard();
  mount();
  for (let page = 0; page < sidebarTourPages.length - 1; page++)
    await user.click(screen.getByRole("button", { name: "Next" }));
  await user.click(screen.getByRole("button", { name: "Stay messy" }));
  expect(keep).toHaveBeenCalledOnce();
  expect(marks.has(sidebarTourKey)).toBe(true);
});

test("decides on the question as the tour opens", async () => {
  const user = userEvent.setup();
  mount();
  // A card crossing the default mid-tour doesn't add the question, and stays
  // full, since it was never asked about.
  act(untidyCard);
  for (let page = 0; page < sidebarTourPages.length - 2; page++)
    await user.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByRole("button", { name: "Got it" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(keep).toHaveBeenCalled();
});

test("waits while the sidebar is hidden, so it doesn't take the day's turn", () => {
  const aside = document.createElement("aside");
  aside.hidden = true;
  mount(true, aside);
  expect(screen.queryByText(firstTitle)).toBeNull();
  act(() => {
    aside.hidden = false;
  });
  return screen.findByText(firstTitle);
});

test("hands focus to the question, not an answer, when Next gives way to it", async () => {
  const user = userEvent.setup();
  untidyCard();
  mount();
  screen.getByRole("button", { name: "Next" }).focus();
  for (let page = 0; page < sidebarTourPages.length - 1; page++)
    await user.keyboard("{Enter}");
  expect(
    screen.getByText("Want a tidier sidebar?").closest("[tabindex]"),
  ).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(keep).not.toHaveBeenCalled();
  expect(screen.getByText("Want a tidier sidebar?")).toBeInTheDocument();
});

test("hands focus to Next when Back leaves the first page", async () => {
  const user = userEvent.setup();
  mount();
  screen.getByRole("button", { name: "Next" }).focus();
  await user.keyboard("{Enter}");
  screen.getByRole("button", { name: "Back" }).focus();
  await user.keyboard("{Enter}");
  expect(screen.getByText(firstTitle)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Next" })).toHaveFocus();
});
