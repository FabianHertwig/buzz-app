// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { behindActiveOverlay } from "../overlayLayer";
import { Tour, type TourPage } from "./Tour";

afterEach(cleanup);

const pages: TourPage[] = [
  { id: "one", title: "First idea", description: "One.", visual: <i /> },
  { id: "two", title: "Second idea", description: "Two.", visual: <i /> },
];

function setup() {
  const anchor = document.createElement("aside");
  document.body.append(anchor);
  const dismiss = vi.fn();
  const outside = document.createElement("button");
  outside.textContent = "Elsewhere";
  document.body.append(outside);
  render(
    <Tour
      open
      label="What’s new"
      pages={pages}
      anchor={anchor}
      onDismiss={dismiss}
    />,
  );
  return { dismiss, outside };
}

test("tour pages forward and back, then finishes on its last page", async () => {
  const user = userEvent.setup();
  const { dismiss } = setup();
  expect(screen.getByText("First idea")).toBeInTheDocument();
  expect(screen.getByText("Step 1 of 2")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("Second idea")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Back" }));
  expect(screen.getByText("First idea")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Next" }));
  await user.click(screen.getByRole("button", { name: "Got it" }));
  expect(dismiss).toHaveBeenCalledWith("finished");
});

test("tour leaves focus alone, survives outside clicks and closes on demand", async () => {
  const user = userEvent.setup();
  const { dismiss, outside } = setup();
  expect(
    screen.getByRole("dialog", { name: "What’s new" }),
  ).not.toContainElement(document.activeElement as HTMLElement);
  await user.click(outside);
  expect(dismiss).not.toHaveBeenCalled();
  expect(screen.getByText("First idea")).toBeInTheDocument();
  // Escape meant for something else stays with it.
  const heard = vi.fn();
  window.addEventListener("keydown", heard);
  outside.focus();
  await user.keyboard("{Escape}");
  window.removeEventListener("keydown", heard);
  expect(dismiss).not.toHaveBeenCalled();
  expect(heard).toHaveBeenCalled();
  screen.getByRole("button", { name: "Next" }).focus();
  await user.keyboard("{Escape}");
  expect(dismiss).toHaveBeenCalledWith("dismissed");
  dismiss.mockClear();
  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(dismiss).toHaveBeenCalledWith("dismissed");
});

test("tour covers nothing, so work around it keeps its hover actions and tips", () => {
  const { outside } = setup();
  expect(
    screen.getByRole("dialog", { name: "What’s new" }),
  ).toBeInTheDocument();
  expect(behindActiveOverlay(outside)).toBe(false);
});

test("arrow keys page while focus is inside the tour", async () => {
  const user = userEvent.setup();
  setup();
  screen.getByRole("button", { name: "Next" }).focus();
  await user.keyboard("{ArrowRight}");
  expect(screen.getByText("Second idea")).toBeInTheDocument();
  await user.keyboard("{ArrowLeft}");
  expect(screen.getByText("First idea")).toBeInTheDocument();
});

test("a one-page choice offers only its two answers, with or without a picture", async () => {
  const user = userEvent.setup();
  const anchor = document.createElement("aside");
  document.body.append(anchor);
  const dismiss = vi.fn();
  render(
    <Tour
      open
      label="What’s new"
      pages={[{ id: "only", title: "A change", description: "Why." }]}
      anchor={anchor}
      finishLabel="Keep it"
      declineLabel="Use the old way"
      onDismiss={dismiss}
    />,
  );
  expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Use the old way" }));
  expect(dismiss).toHaveBeenCalledWith("declined");
  await user.click(screen.getByRole("button", { name: "Keep it" }));
  expect(dismiss).toHaveBeenLastCalledWith("finished");
});

test("a one-page choice is announced once it opens, without taking focus", async () => {
  vi.useFakeTimers();
  try {
    const anchor = document.createElement("aside");
    document.body.append(anchor);
    const only = { id: "only", title: "A change", description: "Why." };
    const tour = (page: TourPage) => (
      <Tour
        open
        label="What’s new"
        pages={[page]}
        anchor={anchor}
        declineLabel="Use the old way"
        onDismiss={() => {}}
      />
    );
    const view = render(tour(only));
    const region = screen.getByRole("status");
    // There first, empty: a region that arrives with its words may go unheard.
    expect(region).toBeEmptyDOMElement();
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent("A changeWhy.");
    expect(document.body).toHaveFocus();
    // Losing its picture, as in a narrow window, says nothing new.
    const said = [...region.childNodes];
    view.rerender(tour({ ...only, visual: <i /> }));
    expect(screen.getByRole("status")).toBe(region);
    expect([...region.childNodes]).toEqual(said);
  } finally {
    vi.useRealTimers();
  }
});

test("a choice reached by paging is read through focus, not announced", async () => {
  const user = userEvent.setup();
  const anchor = document.createElement("aside");
  document.body.append(anchor);
  render(
    <Tour
      open
      label="What’s new"
      pages={pages}
      anchor={anchor}
      declineLabel="Use the old way"
      onDismiss={() => {}}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("Second idea").parentElement).toHaveFocus();
  expect(screen.queryByRole("status")).toBeNull();
});
