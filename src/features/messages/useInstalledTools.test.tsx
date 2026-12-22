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
function Folded({ children }: { children?: ReactNode | (() => ReactNode) }) {
  const row = useRef<HTMLDivElement>(null);
  const draft = useRef<HTMLInputElement>(null);
  const { out, rows, press } = useInstalledTools(row, !!children, draft);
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
            {typeof children === "function" ? children() : children}
          </span>
        )}
        <button type="button" data-tool-menu="">
          More tools
        </button>
      </div>
      <input ref={draft} aria-label="Message" />
      <output>{out.length ? "In use" : "None in use"}</output>
      {rows.get("tool")?.map((button) => (
        <button
          key={button.index}
          type="button"
          disabled={button.disabled}
          onClick={() => press("tool", button)}
        >
          {`Row ${button.name}`}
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

it.each(["parent", "visibility"])(
  "releases a tool once its popup finishes closing via %s",
  async (via) => {
    render(
      <>
        <Folded>
          <button type="button" aria-expanded="true" aria-controls="options">
            Tool
          </button>
        </Folded>
        <div>
          <div id="options" role="menu" />
        </div>
      </>,
    );
    await settle();
    const popup = screen.getByRole("menu");
    tool().setAttribute("aria-expanded", "false");
    await settle();
    // Keep the tool in place until the popup finishes its exit.
    expect(slot().hidden).toBe(false);
    if (via === "parent") popup.parentElement?.setAttribute("hidden", "");
    else popup.style.visibility = "hidden";
    await settle();
    expect(slot().hidden).toBe(true);
  },
);

it("gives focus to a tool that opens late, unless the person has gone on", async () => {
  for (const moved of [false, true]) {
    // Resolve after the press has settled, with no race between timers.
    let loaded = () => {};
    function Slow() {
      const [open, setOpen] = useState(false);
      return (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            loaded = () => setOpen(true);
          }}
        >
          Tool
        </button>
      );
    }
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
    const draft = screen.getByRole("textbox", { name: "Draft" });
    if (moved) draft.focus();
    await act(async () => loaded());
    expect(slot().hidden).toBe(false);
    expect(document.activeElement).toBe(moved ? draft : tool());
    cleanup();
  }
});

it("lets go of a tool removed while it is on, and its focus", async () => {
  const { rerender } = render(
    <Folded>
      <Toggle />
    </Folded>,
  );
  await settle();
  fireEvent.click(row());
  await settle();
  expect(document.activeElement).toBe(tool());
  rerender(<Folded />);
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
        <span hidden={first !== "Start"}>Start</span>
        <span hidden={first !== "Stop"}>Stop</span>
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
  rerender(view("Stop", true));
  await settle();
  expect(rows()).toEqual(["Row Stop x", "Row More options"]);
  rerender(view("Stop", false));
  await settle();
  expect(rows()).toEqual(["Row Stop x"]);
});

it("shows a tool only while its live alert has visible text", async () => {
  render(
    <Folded>
      <Toggle />
      <div role="alert">
        <span> </span>
      </div>
    </Folded>,
  );
  await settle();
  expect(slot().hidden).toBe(true);
  const alert = slot().querySelector('[role="alert"]') as HTMLElement;
  const text = alert.querySelector("span")?.firstChild as Text;
  text.data = "Upload failed";
  await settle();
  expect(slot().hidden).toBe(false);
  alert.style.display = "none";
  await settle();
  expect(slot().hidden).toBe(true);
  alert.style.display = "block";
  await settle();
  expect(slot().hidden).toBe(false);
  text.data = " ";
  await settle();
  expect(slot().hidden).toBe(true);
});

it("releases a tool when a press ends outside the window or opens a context menu", async () => {
  for (const end of ["blur", "contextmenu", "dragstart", "secondary"]) {
    render(
      <Folded>
        <Toggle />
      </Folded>,
    );
    await settle();
    fireEvent.click(row());
    await settle();
    fireEvent.pointerDown(tool(), { button: end === "secondary" ? 2 : 0 });
    if (end !== "secondary") fireEvent(window, new Event(end));
    row().focus();
    tool().setAttribute("aria-pressed", "false");
    await settle();
    expect(slot().hidden, end).toBe(true);
    cleanup();
  }
});

it("focuses the replacement of the picked button among several", async () => {
  function Actions() {
    const [on, setOn] = useState(false);
    return (
      <>
        <button type="button">Options</button>
        <button
          key={String(on)}
          type="button"
          aria-pressed={on}
          onClick={() => setOn(!on)}
        >
          {on ? "Stop" : "Start"}
        </button>
      </>
    );
  }
  render(
    <Folded>
      <Actions />
    </Folded>,
  );
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Row Start" }));
  await settle();
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Stop" }),
  );
});

it("settles when a tool replaces its button on every render and still presses the live button", async () => {
  let mounts = 0;
  const pressed: number[] = [];
  function Plugin() {
    const version = ++mounts;
    // Bound the repro if the toolbar keeps rendering in response.
    if (version > 12) return <span>Too many renders</span>;
    function Action() {
      return (
        <button type="button" onClick={() => pressed.push(version)}>
          Tool
        </button>
      );
    }
    return <Action />;
  }
  render(<Folded>{() => <Plugin />}</Folded>);
  await settle();
  expect(screen.queryByText("Too many renders")).toBeNull();
  fireEvent.click(row());
  expect(pressed).toEqual([mounts]);
  await settle();
  expect(slot().hidden).toBe(true);
});
