// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { type ReactNode, useRef, useState } from "react";
import { afterEach, expect, it } from "vitest";
import { useInstalledTools } from "./useInstalledTools";

afterEach(cleanup);

/** A folded toolbar with one installed tool; the rows beside it press its buttons. */
function Folded({
  children,
  left = () => {},
}: {
  children?: ReactNode;
  left?: () => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  const { out, rows, press } = useInstalledTools(row, !!children, left);
  return (
    <>
      <div ref={row}>
        {children && (
          <span
            data-installed-tool=""
            data-fold-slot="tool"
            data-testid="slot"
            hidden={!out.includes("tool")}
          >
            {children}
          </span>
        )}
      </div>
      <button type="button">More tools</button>
      <output>{out.length ? "In use" : "None in use"}</output>
      {rows.get("tool")?.map(({ element, name, disabled }) => (
        <button
          key={name}
          type="button"
          disabled={disabled}
          onClick={() => press("tool", element)}
        >
          {`Row ${name}`}
        </button>
      ))}
    </>
  );
}
function Toggle() {
  const [on, setOn] = useState(false);
  return (
    <button type="button" aria-pressed={on} onClick={() => setOn(!on)}>
      Tool
    </button>
  );
}
const row = () => screen.getByRole("button", { name: "Row Tool" });
const more = () => screen.getByRole("button", { name: "More tools" });
const slot = () => screen.getByTestId("slot");
const tool = () => screen.getByText("Tool");
const settle = () => act(() => new Promise((done) => setTimeout(done, 40)));

it("brings a tool back while it is on, then until focus leaves it", async () => {
  render(
    <Folded>
      <Toggle />
    </Folded>,
  );
  await settle();
  expect(slot().hidden).toBe(true);
  fireEvent.click(row());
  await settle();
  expect(tool().getAttribute("aria-pressed")).toBe("true");
  expect(slot().hidden).toBe(false);
  tool().focus();
  fireEvent.click(tool());
  await settle();
  expect(slot().hidden).toBe(false);
  // Not from under a held pointer, or the click it is about to make misses.
  fireEvent.pointerDown(row());
  row().focus();
  await settle();
  expect(slot().hidden).toBe(false);
  fireEvent.pointerUp(row());
  await settle();
  expect(slot().hidden).toBe(true);
});

/** Opens a popup once it has loaded, and leaves focus where it is. */
function Slow() {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={() => setTimeout(() => setOpen(true), 60)}
    >
      Tool
    </button>
  );
}

it("gives focus to a tool that opens late, unless the person has gone on", async () => {
  render(
    <>
      <Folded>
        <Slow />
      </Folded>
      <input aria-label="Draft" />
    </>,
  );
  await settle();
  fireEvent.click(row());
  await settle();
  expect(slot().hidden).toBe(true);
  await settle();
  expect(slot().hidden).toBe(false);
  expect(document.activeElement).toBe(tool());
  cleanup();

  render(
    <>
      <Folded>
        <Slow />
      </Folded>
      <input aria-label="Draft" />
    </>,
  );
  await settle();
  fireEvent.click(row());
  await settle();
  const draft = screen.getByRole("textbox", { name: "Draft" });
  draft.focus();
  await settle();
  expect(slot().hidden).toBe(false);
  expect(document.activeElement).toBe(draft);
});

it("lets go of a tool removed while it is on, and its focus", async () => {
  const left = () => more().focus();
  const { rerender } = render(
    <Folded left={left}>
      <Toggle />
    </Folded>,
  );
  await settle();
  fireEvent.click(row());
  await settle();
  expect(document.activeElement).toBe(tool());
  rerender(<Folded left={left} />);
  await settle();
  expect(screen.getByRole("status").textContent).toBe("None in use");
  expect(document.activeElement).toBe(more());
});

it("sends a tool that opens nothing back at once", async () => {
  const seen: unknown[] = [];
  render(
    <Folded>
      <button type="button" onClick={() => seen.push(slot().hidden)}>
        Tool
      </button>
    </Folded>,
  );
  await settle();
  fireEvent.click(row());
  await act(async () => {});
  // On the row as it was pressed, and gone before a frame could paint it.
  expect(seen).toEqual([false]);
  expect(slot().hidden).toBe(true);
});

it("gives each button a tool draws its own row, and follows them", async () => {
  const pressed: string[] = [];
  const rows = () =>
    screen
      .getAllByRole("button", { name: /^Row/ })
      .map(
        (item) => item.textContent + (item.matches(":disabled") ? " x" : ""),
      );
  const view = (first: string, last: boolean) => (
    <Folded>
      <button type="button" style={{ display: "none" }}>
        Not drawn
      </button>
      <button type="button" disabled>
        {first}
      </button>
      {last && (
        <button
          type="button"
          aria-label="More options"
          onClick={() => pressed.push("more")}
        >
          <span aria-hidden="true">v</span>
        </button>
      )}
      <div role="dialog">
        <button type="button">In its popup</button>
      </div>
    </Folded>
  );
  const { rerender } = render(view("Start", true));
  await settle();
  // The disabled first button doesn't hand its row to the second.
  expect(rows()).toEqual(["Row Start x", "Row More options"]);
  fireEvent.click(screen.getByRole("button", { name: "Row More options" }));
  expect(pressed).toEqual(["more"]);
  await settle();
  rerender(view("Stop", false));
  await settle();
  expect(rows()).toEqual(["Row Stop x"]);
});
