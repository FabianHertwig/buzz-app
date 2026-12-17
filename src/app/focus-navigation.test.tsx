// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installComposerClickFocus } from "./focus-navigation";

let uninstall: (() => void) | undefined;

beforeEach(() => {
  // jsdom has no layout: every pane is visible and in front of its content.
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
    {},
  ] as unknown as DOMRectList);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return new DOMRect(
        this.closest("[data-panel-workspace]") ? 200 : 0,
        0,
        100,
        100,
      );
    },
  );
  Object.defineProperty(document, "elementsFromPoint", {
    configurable: true,
    value: (x: number) => [
      document.querySelector(
        x < 200 ? "[data-main-workspace]" : "[data-panel-workspace]",
      ),
    ],
  });
  uninstall = installComposerClickFocus();
});

afterEach(() => {
  uninstall?.();
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "elementsFromPoint");
});

const settle = () =>
  act(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );

function Frame({ name }: { name: string }) {
  return (
    <form data-composer-surface="" aria-label={`Send a ${name} message`}>
      <textarea data-tab-focus="" aria-label={`${name} draft`} />
      <div>
        <button type="button">{`${name} attach`}</button>
        <span>{`${name} toolbar gap`}</span>
      </div>
    </form>
  );
}

function Shell(props: { modal?: boolean }) {
  return (
    <>
      <nav aria-label="Sidebar">
        <p>Channels</p>
      </nav>
      <main id="main-content">
        <div data-main-workspace="">
          <section data-message-scroller="">
            <div data-message-id="a" tabIndex={-1}>
              Main message
            </div>
          </section>
          <Frame name="Main" />
        </div>
        <div data-panel-workspace="">
          <section data-message-scroller="">
            <div data-message-id="b" tabIndex={-1}>
              Thread message
            </div>
          </section>
          <Frame name="Thread" />
        </div>
      </main>
      {props.modal && (
        <div role="dialog" aria-modal="true" aria-label="Confirm">
          Confirm
        </div>
      )}
    </>
  );
}

const draft = (name: string) =>
  screen.getByRole("textbox", { name: `${name} draft` });

it("a click on the message box's frame resumes typing in that pane's box", async () => {
  const user = userEvent.setup();
  render(<Shell />);
  await user.click(screen.getByText("Main toolbar gap"));
  await settle();
  expect(draft("Main")).toHaveFocus();
  await user.click(screen.getByText("Thread toolbar gap"));
  await settle();
  expect(draft("Thread")).toHaveFocus();
  await user.click(screen.getByRole("form", { name: "Send a Main message" }));
  await settle();
  expect(draft("Main")).toHaveFocus();
});

it("a click on a message keeps its reading focus", async () => {
  const user = userEvent.setup();
  render(<Shell />);
  for (const text of ["Main message", "Thread message"]) {
    const message = screen.getByText(text);
    await user.click(message);
    await settle();
    expect(message).toHaveFocus();
  }
});

it("history and shared chrome do not move focus to a message box", async () => {
  const user = userEvent.setup();
  render(<Shell />);
  await user.click(draft("Thread"));
  const scroller = screen
    .getByText("Main message")
    .closest<HTMLElement>("[data-message-scroller]");
  if (!scroller) throw new Error("no scroller");
  await user.click(scroller);
  await settle();
  expect(draft("Main")).not.toHaveFocus();
  await user.click(screen.getByText("Channels"));
  await settle();
  expect(draft("Main")).not.toHaveFocus();
  expect(draft("Thread")).not.toHaveFocus();
});

it("controls in the frame keep their own clicks", async () => {
  const user = userEvent.setup();
  render(<Shell />);
  const attach = screen.getByRole("button", { name: "Main attach" });
  await user.click(attach);
  await settle();
  expect(attach).toHaveFocus();
});

it("a text selection in the frame survives its release and click", async () => {
  const user = userEvent.setup();
  render(<Shell />);
  const gap = screen.getByText("Main toolbar gap");
  await user.pointer({ keys: "[MouseLeft>]", target: gap });
  const range = document.createRange();
  range.selectNodeContents(gap);
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
  await user.pointer({ keys: "[/MouseLeft]", target: gap });
  await settle();
  expect(draft("Main")).not.toHaveFocus();
  expect(document.getSelection()?.toString()).toBe("Main toolbar gap");
});

it("an IME composition survives a click on another pane's frame", async () => {
  const user = userEvent.setup();
  render(<Shell />);
  await user.click(draft("Thread"));
  fireEvent.compositionStart(draft("Thread"));
  await user.click(screen.getByText("Main toolbar gap"));
  await settle();
  expect(draft("Main")).not.toHaveFocus();
  fireEvent.compositionEnd(draft("Thread"));
  // Once the composition commits, the frame resumes typing again.
  await user.click(screen.getByText("Main toolbar gap"));
  await settle();
  expect(draft("Main")).toHaveFocus();
});

it("a press that ends a composition does not carry focus away", async () => {
  const user = userEvent.setup();
  render(<Shell />);
  await user.click(draft("Thread"));
  fireEvent.compositionStart(draft("Thread"));
  const gap = screen.getByText("Main toolbar gap");
  // The press blurs the editor, which commits its marked text.
  gap.addEventListener(
    "mousedown",
    () => fireEvent.compositionEnd(draft("Thread")),
    {
      once: true,
    },
  );
  await user.click(gap);
  await settle();
  expect(draft("Main")).not.toHaveFocus();
});

it("keyboard activation, touch and pen taps keep their focus", async () => {
  const user = userEvent.setup();
  render(<Shell />);
  const gap = screen.getByText("Main toolbar gap");
  fireEvent.click(gap, { detail: 0 });
  await settle();
  expect(draft("Main")).not.toHaveFocus();
  await user.pointer({
    keys: "[TouchA]",
    target: gap,
    pointerName: "touch",
  } as never);
  await settle();
  expect(draft("Main")).not.toHaveFocus();
  // user-event has no pen pointer; a pen tap is a pen pointerdown and a click.
  fireEvent.pointerDown(gap, { pointerType: "pen" });
  fireEvent.click(gap, { detail: 1 });
  await settle();
  expect(draft("Main")).not.toHaveFocus();
});

it("a click that dismisses a modal leaves focus to the modal's own return", async () => {
  const user = userEvent.setup();
  const { rerender } = render(<Shell modal />);
  document.addEventListener("click", () => rerender(<Shell />), {
    once: true,
  });
  await user.click(screen.getByText("Main toolbar gap"));
  await settle();
  expect(draft("Main")).not.toHaveFocus();
});

it("a click that opens a modal leaves focus to the modal", async () => {
  const user = userEvent.setup();
  const { rerender } = render(<Shell />);
  // Its focus effect has not run by the next frame.
  document.addEventListener("click", () => rerender(<Shell modal />), {
    once: true,
  });
  await user.click(screen.getByText("Main toolbar gap"));
  await settle();
  expect(draft("Main")).not.toHaveFocus();
});

it("a key pressed or focus moved before the click's frame supersedes it", async () => {
  render(<Shell />);
  const gap = screen.getByText("Main toolbar gap");
  const press = () => {
    fireEvent.pointerDown(gap, { pointerType: "mouse" });
    fireEvent.click(gap, { detail: 1 });
  };
  press();
  fireEvent.keyDown(document.body, { key: "Escape" });
  await settle();
  expect(draft("Main")).not.toHaveFocus();
  const attach = screen.getByRole("button", { name: "Main attach" });
  press();
  attach.focus();
  await settle();
  expect(attach).toHaveFocus();
});
