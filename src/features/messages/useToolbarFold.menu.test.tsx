import { act, cleanup, render, screen } from "@testing-library/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type FoldSlot, useToolbarFold } from "./useToolbarFold";

// jsdom lays nothing out, so each box is as wide as its `data-width`, the row
// is as wide as `width`, and a resize is fired by hand.
let width = 0;
const resizes = new Set<() => void>();
const widthOf = (element: Element) =>
  Number(element.getAttribute("data-width") ?? 0);

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly check: () => void) {}
      observe() {
        resizes.add(this.check);
      }
      disconnect() {
        resizes.delete(this.check);
      }
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const right = widthOf(this);
      return {
        left: 0,
        right,
        width: right,
        height: right ? 20 : 0,
      } as DOMRect;
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resizes.clear();
});

const slots: FoldSlot[] = ["voice", "schedule", "emoji"].map((id) => ({
  id,
  kind: "control",
}));

/** Mounts after the row has settled and read, as a portaled menu can. */
function Late({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true));
    return () => clearTimeout(timer);
  }, []);
  return shown ? children : null;
}

/** A row that never folds (100), three 30-wide controls and a 20-wide menu
 * button; the menu lists what's hidden, and the `empty` control's menu row
 * draws nothing. Focus that leaves with a control goes to the menu button. */
function Toolbar({ empty }: { empty?: string }) {
  const row = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const { hidden } = useToolbarFold(
    row,
    slots,
    false,
    () => row.current?.querySelector<HTMLElement>("[data-tool-menu]")?.focus(),
    menu,
  );
  return (
    <>
      <div
        ref={(element) => {
          row.current = element;
          if (!element) return;
          Object.defineProperty(element, "clientWidth", {
            configurable: true,
            get: () => width,
          });
          Object.defineProperty(element, "scrollWidth", {
            configurable: true,
            get: () =>
              [...element.querySelectorAll("[data-width]")]
                .filter((box) => !box.closest("[hidden]"))
                .reduce((sum, box) => sum + widthOf(box), 0),
          });
        }}
      >
        <span data-width={100} />
        {slots.map(
          ({ id }) =>
            !hidden.has(id) && (
              <span
                key={id}
                data-fold-slot={id}
                style={{ display: "contents" }}
              >
                <button type="button" data-width={30}>
                  {id}
                </button>
              </span>
            ),
        )}
        <button
          type="button"
          data-tool-menu=""
          data-width={20}
          hidden={!hidden.size}
        >
          More
        </button>
      </div>
      {hidden.size > 0 && (
        <Late>
          <div ref={setMenu} role="menu">
            {[...hidden].map((id) => (
              <div key={id} data-fold-row={id}>
                {id !== empty && (
                  <div role="menuitem" tabIndex={-1}>
                    {id}
                  </div>
                )}
              </div>
            ))}
          </div>
        </Late>
      )}
    </>
  );
}

const resizeTo = (next: number) =>
  act(() => {
    width = next;
    for (const check of resizes) check();
  });

it("keeps a control whose menu row draws nothing on the row when the menu comes back", async () => {
  width = 190;
  render(<Toolbar empty="voice" />);
  await act(async () => {});
  expect(screen.getByRole("button", { name: "voice" })).toBeTruthy();
  for (const next of [175, 190, 175]) {
    resizeTo(next);
    await act(() => new Promise((done) => setTimeout(done, 5)));
  }
  // Voice has nothing to offer in the menu, so it stays where it can be used.
  expect(screen.getByRole("button", { name: "voice" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "voice" })).toBeNull();
});

it("recovers focus across two passes only when the toolbar had it", async () => {
  width = 190;
  const { rerender } = render(
    <>
      <Toolbar />
      <div role="dialog">
        <input />
      </div>
    </>,
  );
  await act(async () => {});
  const frames = () => act(() => new Promise((done) => setTimeout(done, 50)));
  screen.getByRole("button", { name: "voice" }).focus();
  // Voice and schedule leave first; the menu button they bring in doesn't fit
  // until emoji leaves too.
  resizeTo(130);
  expect(screen.queryByRole("button", { name: "emoji" })).toBeNull();
  await frames();
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "More" }),
  );
  // Focus the person drops later stays dropped.
  (document.activeElement as HTMLElement).blur();
  await frames();
  resizeTo(190);
  await frames();
  expect(document.activeElement).toBe(document.body);

  // A dialog that closes during a fold owns its own focus return.
  screen.getByRole("textbox").focus();
  resizeTo(130);
  rerender(<Toolbar />);
  await frames();
  expect(document.activeElement).toBe(document.body);
});
