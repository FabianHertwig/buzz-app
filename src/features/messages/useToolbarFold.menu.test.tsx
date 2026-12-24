import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PluginDialogFocus } from "../plugin-ui/dialog-focus";
import { pluginUi } from "../plugin-ui/service";
import { useInstalledTools } from "./useInstalledTools";
import { type FoldSlot, useToolbarFold } from "./useToolbarFold";

// jsdom lays nothing out, so each box is as wide as its `data-width`, the row
// is as wide as `width`, and a resize is fired by hand.
let width = 0;
// What an ancestor's transform scales every box by, and how far it moves
// between two reads of the row.
let scale = 1;
let growth = 0;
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
      const right = widthOf(this) * scale;
      return {
        left: 0,
        right,
        width: right,
        height: right ? 20 : 0,
      } as DOMRect;
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      return widthOf(this);
    },
  );
});
afterEach(() => {
  cleanup();
  scale = 1;
  growth = 0;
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
function Toolbar({ empty, tool }: { empty?: string; tool?: ReactNode }) {
  const draft = useRef<HTMLInputElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const { rows, press, dialogFocus, focusToolbar } = useInstalledTools(
    row,
    !!tool,
    draft,
  );
  const action = rows.get("preview")?.[0];
  const { hidden } = useToolbarFold(
    row,
    tool ? [...slots, { kind: "control", id: "preview" }] : slots,
    false,
    (folded) => focusToolbar(folded.size > 0),
    menu,
  );
  return (
    <>
      {tool && <input ref={draft} aria-label="Draft" />}
      <div
        data-width={190}
        ref={(element) => {
          row.current = element;
          if (!element) return;
          Object.defineProperty(element, "clientWidth", {
            configurable: true,
            get: () => width,
          });
          Object.defineProperty(element, "scrollWidth", {
            configurable: true,
            get: () => {
              scale += growth;
              return [...element.querySelectorAll("[data-width]")]
                .filter((box) => !box.closest("[hidden]"))
                .reduce((sum, box) => sum + widthOf(box), 0);
            },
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
        {tool && (
          <span
            data-installed-tool=""
            data-fold-slot="preview"
            hidden={hidden.has("preview")}
          >
            <PluginDialogFocus value={() => dialogFocus("preview")}>
              {tool}
            </PluginDialogFocus>
          </span>
        )}
        {hidden.size > 0 && (
          <button type="button" data-tool-menu="" data-width={20}>
            More
          </button>
        )}
      </div>
      {hidden.size > 0 && (
        <Late>
          <div ref={setMenu} role="menu">
            {[...hidden].map((id) => (
              <div key={id} data-fold-row={id}>
                {id === "preview" && action ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => press(id, action)}
                  >
                    {action.name}
                  </button>
                ) : (
                  id !== empty && (
                    <div role="menuitem" tabIndex={-1}>
                      {id}
                    </div>
                  )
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

it("settles while an opening sheet's transform scales the row", async () => {
  scale = 0.95;
  growth = 0.001;
  width = 190;
  render(<Toolbar />);
  await act(async () => {});
  for (const id of ["voice", "schedule", "emoji"])
    expect(screen.getByRole("button", { name: id })).toBeTruthy();
  // The menu button is read the same way.
  resizeTo(175);
  expect(screen.queryByRole("button", { name: "schedule" })).toBeNull();
  expect(screen.getByRole("button", { name: "emoji" })).toBeTruthy();
});

it("recovers focus across two passes without taking over a modal dialog", async () => {
  width = 190;
  const { rerender } = render(
    <>
      <Toolbar />
      <div role="dialog" aria-modal="true">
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

// Keep the installed tool mounted when folded, as the composer does.
// The plugin can finish loading, change its button or move focus itself.
async function preview({ late = false, move = false, direct = false } = {}) {
  let loaded = () => {};
  function Preview({ change }: { change?: string }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button
          type="button"
          data-width={30}
          key={change === "replace" ? "replacement" : "original"}
          disabled={change === "disable"}
          onClick={() => {
            if (late) loaded = () => setOpen(true);
            else setOpen(true);
          }}
        >
          {change === "rename" || change === "replace" ? "Edit" : "Preview"}
        </button>
        <pluginUi.Dialog
          title="Preview draft"
          open={open}
          onOpenChange={setOpen}
        >
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              if (move) draft.focus();
            }}
          >
            Done
          </button>
        </pluginUi.Dialog>
      </>
    );
  }
  width = 120;
  const { rerender } = render(<Toolbar tool={<Preview />} />);
  const draft = screen.getByRole("textbox");
  const more = screen.getByRole("button", { name: "More" });
  if (direct) {
    resizeTo(240);
    fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
  } else {
    more.focus();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Preview" }));
  }
  if (late) {
    await act(async () => {});
    draft.focus();
    act(() => loaded());
  }
  const done = await screen.findByRole("button", { name: "Done" });
  await waitFor(() => expect(document.activeElement).toBe(done));
  return {
    draft,
    more,
    done,
    change: (change: string) =>
      rerender(<Toolbar tool={<Preview change={change} />} />),
  };
}

it.each([true, false])(
  "returns to the same button after a rename (direct: %s)",
  async (direct) => {
    const dialog = await preview({ direct });
    if (!direct) resizeTo(240);
    dialog.change("rename");
    fireEvent.click(dialog.done);
    const renamed = await screen.findByRole("button", { name: "Edit" });
    await waitFor(() => expect(document.activeElement).toBe(renamed));
  },
);

it.each(["disable", "replace"])(
  "falls back to the draft when the plugin changes the opener (%s)",
  async (change) => {
    const dialog = await preview();
    resizeTo(240);
    dialog.change(change);
    fireEvent.click(dialog.done);
    await waitFor(() => expect(document.activeElement).toBe(dialog.draft));
  },
);

it("follows the opener only when the dialog itself returned to More", async () => {
  for (const move of [false, true]) {
    const { draft, more, done } = await preview({ move });
    fireEvent.click(done);
    if (move) {
      // The plugin already focused the draft. Tabbing back to More is a new visit.
      await waitFor(() => expect(document.activeElement).toBe(draft));
      await userEvent.tab();
    }
    await waitFor(() => expect(document.activeElement).toBe(more));
    resizeTo(240);
    const target = move
      ? draft
      : screen.getByRole("button", { name: "Preview" });
    await waitFor(() => expect(document.activeElement).toBe(target));
    cleanup();
  }
});

it("forgets the press if focus moved on before the dialog opened", async () => {
  const { draft, done } = await preview({ late: true });
  resizeTo(240);
  fireEvent.click(done);
  await waitFor(() => expect(document.activeElement).toBe(draft));
});

it("keeps a parked installed tool whose button stops drawing on the row without looping", async () => {
  width = 110;
  render(
    <>
      <style>{"[data-installed-tool][hidden] button { display: none; }"}</style>
      <Toolbar
        tool={
          <button type="button" data-width={30}>
            Plugin
          </button>
        }
      />
    </>,
  );
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Plugin" })).toBeTruthy();
});
