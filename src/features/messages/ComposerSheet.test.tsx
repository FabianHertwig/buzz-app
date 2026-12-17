// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createPortal } from "react-dom";
import { afterEach, expect, it, vi } from "vitest";
import { ComposerSheet } from "./ComposerSheet";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("leaves Escape to a modal opened over it", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const pane = document.body.appendChild(document.createElement("div"));
  const dock = pane.appendChild(document.createElement("div"));
  const composer = pane.appendChild(document.createElement("div"));
  const onOpenChange = vi.fn();
  const heard = vi.fn();
  const listen = (event: KeyboardEvent) => heard(event.key);
  document.addEventListener("keydown", listen);
  // Media opened from the sheet renders in its tree, portalled to the body.
  render(
    <ComposerSheet
      open
      onOpenChange={onOpenChange}
      host={{ dock, composer }}
      title="Thread"
    >
      {createPortal(
        <section role="dialog" aria-modal="true" aria-label="Image viewer" />,
        document.body,
      )}
    </ComposerSheet>,
  );
  fireEvent.keyDown(screen.getByRole("dialog", { name: "Image viewer" }), {
    key: "Escape",
  });
  expect(heard).toHaveBeenCalledWith("Escape");
  expect(onOpenChange).not.toHaveBeenCalled();
  document.removeEventListener("keydown", listen);
  pane.remove();
});
