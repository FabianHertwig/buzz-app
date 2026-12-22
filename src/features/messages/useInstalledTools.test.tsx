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

/** A folded toolbar with one installed tool; the row beside it presses it. */
function Folded({
  children,
  left = () => {},
}: {
  children?: ReactNode;
  left?: () => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  const { out, off, press } = useInstalledTools(row, !!children, left);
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
      <output>{out.length ? "In use" : "None in use"}</output>
      <button
        type="button"
        disabled={off.includes("tool")}
        onClick={() => press("tool")}
      >
        Row
      </button>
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
const row = () => screen.getByRole("button", { name: "Row" });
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
  const left = () => row().focus();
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
  expect(document.activeElement).toBe(row());
});

it("presses the first button that can be, sends a tool that opens nothing back at once, and has nothing to press without one", async () => {
  const pressed: string[] = [];
  const seen: unknown[] = [];
  const press = (name: string) => () => {
    pressed.push(name);
    seen.push(slot().hidden);
  };
  const view = (disabled: boolean) => (
    <Folded>
      <button
        type="button"
        style={{ display: "none" }}
        onClick={press("not drawn")}
      />
      <button type="button" disabled onClick={press("disabled")} />
      <button type="button" disabled={disabled} onClick={press("tool")}>
        Tool
      </button>
    </Folded>
  );
  const { rerender } = render(view(false));
  await settle();
  fireEvent.click(row());
  await act(async () => {});
  // On the row as it was pressed, and gone before a frame could paint it.
  expect(pressed).toEqual(["tool"]);
  expect(seen).toEqual([false]);
  expect(slot().hidden).toBe(true);
  rerender(view(true));
  await settle();
  expect((row() as HTMLButtonElement).disabled).toBe(true);
});
