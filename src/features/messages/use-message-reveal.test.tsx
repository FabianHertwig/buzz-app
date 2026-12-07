// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import styles from "./Messages.module.css";
import { HIGHLIGHT_MAX_WAIT_MS, HIGHLIGHT_QUIET_MS } from "./message-highlight";
import {
  useMessageReveal,
  watchArrival,
  type RevealArrival,
} from "./use-message-reveal";
import { useArrivalAnnouncement } from "./ArrivalAnnouncement";

// Control frame/mutation ordering; browser journeys own real layout and inert focus.
const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    top: 0,
    left: 0,
    bottom: 100,
    right: 100,
    width: 100,
    height: 100,
    x: 0,
    y: 0,
    toJSON() {},
  });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});
afterEach(() => {
  cleanup();
  frames.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
});
// Each frame is a whole settle window, so a still row is marked on the
// frame after the one that first measures it.
let clock = 0;
async function frame() {
  clock += HIGHLIGHT_QUIET_MS;
  await act(async () => {
    for (const [id, callback] of [...frames]) {
      if (!frames.delete(id)) continue;
      callback(clock);
    }
  });
}
/** Run frames until nothing is pending, such as an arrival cue's settle wait. */
async function idle() {
  for (let i = 0; frames.size && i < 20; i++) await frame();
}
function mount(
  hold?: () => boolean,
  {
    focus,
    mark,
    arrived,
  }: {
    focus?: boolean;
    mark?: boolean;
    arrived?: (row: HTMLElement) => void;
  } = {},
) {
  const request = new AbortController();
  const complete = vi.fn();
  function Surface({
    signal = request.signal,
    prepare = undefined,
    rowKey = 0,
    messageId = "target",
    arrival = undefined,
  }: {
    signal?: AbortSignal;
    prepare?: () => void;
    rowKey?: number;
    messageId?: string;
    arrival?: RevealArrival;
  }) {
    const scroller = useRef<HTMLDivElement>(null);
    const settled = useRef(false);
    useMessageReveal({
      scroller,
      settled,
      messageId,
      signal,
      ready: true,
      complete,
      ...(focus === undefined ? {} : { focus }),
      ...(mark === undefined ? {} : { mark }),
      ...(arrived ? { arrived } : {}),
      ...(prepare ? { prepare } : {}),
      ...(hold ? { hold } : {}),
      ...(arrival ? { arrival } : {}),
    });
    return (
      <>
        <div ref={scroller}>
          <div key={rowKey} data-message-id="target">
            Target
            <div data-highlight-surface="" />
          </div>
          <div data-message-id="other">
            Other
            <div data-highlight-surface="" />
          </div>
        </div>
        <button type="button">Elsewhere</button>
        <textarea aria-label="Composer" />
      </>
    );
  }
  const result = render(<Surface />);
  const row = screen.getByText("Target");
  const outside = screen.getByRole("button", { name: "Elsewhere" });
  const composer = screen.getByRole("textbox", { name: "Composer" });
  return {
    ...result,
    request,
    complete,
    row,
    outside,
    composer,
    restart: () => result.rerender(<Surface prepare={() => {}} />),
    remountRow: () => result.rerender(<Surface rowKey={1} />),
    next: (arrival?: RevealArrival) =>
      result.rerender(
        <Surface
          signal={new AbortController().signal}
          {...(arrival ? { arrival } : {})}
        />,
      ),
    other: () =>
      result.rerender(
        <Surface signal={new AbortController().signal} messageId="other" />,
      ),
  };
}
async function mutate(row: HTMLElement) {
  await act(async () => {
    row.style.paddingBottom = "1px";
  });
}

it("notifies reading after the revealed row is verified", async () => {
  const { row, complete } = mount();
  const positioned = vi.fn();
  row.parentElement?.addEventListener("reading-positioned", positioned);
  await frame(); // Attach observers.
  await frame(); // Reveal, but do not verify yet.
  expect(positioned).not.toHaveBeenCalled();
  await frame();
  expect(positioned).toHaveBeenCalledOnce();
  expect(complete).toHaveBeenCalledOnce();
});

function highlighted(row: HTMLElement) {
  return !!row
    .querySelector(":scope > [data-highlight-surface]")
    ?.classList.contains(styles.messageHighlight ?? "");
}

it("marks the arrival once the revealed row is verified", async () => {
  const { row, request, unmount } = mount();
  await frame(); // Attach observers.
  await frame(); // Reveal, but do not verify yet.
  expect(highlighted(row)).toBe(false);
  await frame(); // Verify; the cue waits for the row to hold still.
  await frame(); // First measure.
  expect(highlighted(row)).toBe(false);
  await frame(); // Unmoved for a whole quiet window.
  expect(highlighted(row)).toBe(true);
  request.abort();
  expect(highlighted(row)).toBe(true);
  unmount();
  expect(highlighted(row)).toBe(false);
});

it("moves the arrival mark to the next revealed message", async () => {
  const { row, other } = mount();
  await idle();
  expect(highlighted(row)).toBe(true);
  other();
  await idle();
  expect(highlighted(row)).toBe(false);
  expect(highlighted(screen.getByText("Other"))).toBe(true);
});

it("does not mark a row that fails verification", async () => {
  const { row, complete } = mount();
  await frame();
  await frame();
  vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
    ...row.getBoundingClientRect(),
    height: 0,
  });
  await frame();
  expect(complete).not.toHaveBeenCalled();
  expect(highlighted(row)).toBe(false);
});

it("does not mark a reveal behind a covering panel", async () => {
  const { row, complete } = mount(undefined, { focus: false });
  await frame();
  await frame();
  await frame();
  expect(complete).toHaveBeenCalledOnce();
  expect(highlighted(row)).toBe(false);
});

it("reports the arrival once to a reader whose focus is elsewhere", async () => {
  const arrived = vi.fn();
  const { row, outside, restart } = mount(undefined, {
    focus: false,
    mark: true,
    arrived,
  });
  outside.focus();
  await idle();
  restart();
  await idle();
  expect(arrived).toHaveBeenCalledOnce();
  expect(arrived).toHaveBeenCalledWith(row.closest("[data-message-id]"));
  expect(document.activeElement).toBe(outside);
});

it("does not report an arrival behind a covering panel", async () => {
  const arrived = vi.fn();
  mount(undefined, { focus: false, arrived });
  await idle();
  expect(arrived).not.toHaveBeenCalled();
});

it("reads an arrival out as its author and alert text, never the row's chrome", () => {
  function Surface() {
    const [announce, region] = useArrivalAnnouncement((id) =>
      id === "target" ? "Look: ||the ending||" : undefined,
    );
    const row = useRef<HTMLDivElement>(null);
    return (
      <>
        <div ref={row} data-message-id="target">
          <span>Today</span>
          <strong data-row-author="">Ada</strong>
          <time>9:57 PM</time>
          <span aria-hidden="true">the ending</span>
        </div>
        <button
          type="button"
          onClick={() => row.current && announce(row.current)}
        >
          Arrive
        </button>
        {region}
      </>
    );
  }
  render(<Surface />);
  expect(screen.getByRole("status").textContent).toBe("");
  act(() => screen.getByRole("button", { name: "Arrive" }).click());
  expect(screen.getByRole("status").textContent).toBe("Ada: Look: [Spoiler]");
});

it("marks a reveal beside the reader only once its row is uncovered", async () => {
  const { row, outside, complete } = mount(undefined, {
    focus: false,
    mark: true,
  });
  outside.focus();
  await frame(); // Attach observers.
  await frame(); // Reveal, but do not verify yet.
  row.setAttribute("inert", "");
  await idle();
  expect(complete).not.toHaveBeenCalled();
  expect(highlighted(row)).toBe(false);
  row.removeAttribute("inert");
  await mutate(row);
  await idle();
  expect(complete).toHaveBeenCalledOnce();
  expect(highlighted(row)).toBe(true);
  expect(document.activeElement).toBe(outside);
});

it("focuses the revealed row when nothing claimed focus since the request", async () => {
  const { row, complete } = mount();
  await frame(); // Attach observers.
  await frame(); // Reveal.
  expect(document.activeElement).toBe(row);
  await frame();
  expect(complete).toHaveBeenCalledOnce();
});

// The browser's own focus move for each press, which jsdom does not make.
const moves = {
  click(composer: HTMLElement) {
    fireEvent.pointerDown(composer);
    composer.focus();
    fireEvent.pointerUp(composer);
    fireEvent.click(composer);
  },
  tap(composer: HTMLElement) {
    fireEvent.pointerDown(composer);
    fireEvent.pointerUp(composer);
    composer.focus();
    fireEvent.click(composer);
  },
  Tab(composer: HTMLElement) {
    fireEvent.keyDown(document.body, { key: "Tab" });
    composer.focus();
    fireEvent.keyUp(composer, { key: "Tab" });
  },
  "Shift+Tab"(composer: HTMLElement) {
    fireEvent.keyDown(document.body, { key: "Shift", shiftKey: true });
    fireEvent.keyDown(document.body, { key: "Tab", shiftKey: true });
    composer.focus();
    fireEvent.keyUp(composer, { key: "Tab", shiftKey: true });
    fireEvent.keyUp(composer, { key: "Shift" });
  },
};

it.each(Object.keys(moves) as (keyof typeof moves)[])(
  "leaves focus with a composer the person moved to before the reveal lands (%s)",
  async (input) => {
    const { row, composer, complete } = mount();
    const focus = vi.spyOn(row, "focus");
    await frame(); // Attach observers; the target is still loading.
    moves[input](composer);
    await frame(); // Reveal.
    expect(row.scrollIntoView).toHaveBeenCalled();
    expect(document.activeElement).toBe(composer);
    await mutate(row); // Another reveal attempt still leaves the composer.
    await frame();
    await frame();
    expect(document.activeElement).toBe(composer);
    expect(focus).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledOnce();
    await idle();
    expect(highlighted(row)).toBe(true);
  },
);

it("takes focus the app handed to another control without the person's input", async () => {
  const { row, composer, complete } = mount();
  await frame();
  composer.focus(); // Such as a closing dialog's focus return.
  await frame();
  expect(document.activeElement).toBe(row);
  await frame();
  expect(complete).toHaveBeenCalledOnce();
});

it.each(["Shift", "ArrowDown", "Escape"])(
  "takes focus the app handed off when a key moved nothing (%s)",
  async (key) => {
    const { row, composer, complete } = mount();
    await frame();
    composer.focus();
    fireEvent.keyDown(composer, { key });
    fireEvent.keyUp(composer, { key });
    await frame();
    expect(document.activeElement).toBe(row);
    await frame();
    expect(complete).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  "takes focus an app handler moved in answer to a key other than Tab (later: %s)",
  async (later) => {
    const { row, outside, composer, complete } = mount();
    await frame();
    outside.focus(); // Such as a dialog's close button.
    // A dialog closing on Escape returns focus at once or, as Base UI does,
    // in a later task.
    outside.addEventListener("keydown", () =>
      later ? setTimeout(() => composer.focus()) : composer.focus(),
    );
    fireEvent.keyDown(outside, { key: "Escape" });
    fireEvent.keyUp(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await act(() => new Promise((resolve) => setTimeout(resolve)));
    expect(document.activeElement).toBe(composer);
    await frame();
    expect(document.activeElement).toBe(row);
    await frame();
    expect(complete).toHaveBeenCalledOnce();
  },
);

it("takes focus an app handler moved in answer to a press on another control", async () => {
  const { row, outside, composer, complete } = mount();
  await frame();
  outside.addEventListener("pointerdown", () => composer.focus());
  fireEvent.pointerDown(outside);
  fireEvent.pointerUp(outside);
  fireEvent.click(outside);
  expect(document.activeElement).toBe(composer);
  await frame();
  expect(document.activeElement).toBe(row);
  await frame();
  expect(complete).toHaveBeenCalledOnce();
});

it("takes focus the app handed off after a key that moved nothing", async () => {
  const { row, composer, complete } = mount();
  await frame();
  fireEvent.keyDown(document.body, { key: "Shift" });
  fireEvent.keyUp(document.body, { key: "Shift" });
  composer.focus();
  await frame();
  expect(document.activeElement).toBe(row);
  await frame();
  expect(complete).toHaveBeenCalledOnce();
});

// A click inside a composer that already has focus moves nothing, and the
// reveal takes focus as it would without the click unless the person types.
it("takes focus from a composer the app focused when the person only clicks in it", async () => {
  const { row, composer, complete } = mount();
  await frame();
  composer.focus();
  fireEvent.pointerDown(composer);
  fireEvent.pointerUp(composer);
  fireEvent.click(composer);
  await frame();
  expect(document.activeElement).toBe(row);
  await frame();
  expect(complete).toHaveBeenCalledOnce();
});

it.each([
  [
    "click",
    (composer: HTMLElement) => {
      composer.focus();
      fireEvent.pointerDown(composer);
      fireEvent.pointerUp(composer);
      fireEvent.click(composer);
      composer.blur();
    },
  ],
  [
    "Tab",
    () => {
      fireEvent.keyDown(document.body, { key: "Tab" });
      fireEvent.keyUp(document.body, { key: "Tab" });
    },
  ],
] as const)(
  "does not count a %s that ended without moving focus as a later claim",
  async (_, press) => {
    const { row, composer, complete } = mount();
    await frame();
    press(composer);
    composer.focus(); // A later hand-off by the app.
    await frame();
    expect(document.activeElement).toBe(row);
    await frame();
    expect(complete).toHaveBeenCalledOnce();
  },
);

// A press with another button ends without a click, so focus the app later
// returns to the pressed control, such as a context menu closing, is not the
// person's.
it.each([
  [
    "contextmenu",
    (composer: HTMLElement) => {
      fireEvent.pointerDown(composer, { button: 2 });
      fireEvent.pointerUp(composer, { button: 2 });
      fireEvent.contextMenu(composer, { button: 2 });
    },
  ],
  [
    "auxclick",
    (composer: HTMLElement) => {
      fireEvent.pointerDown(composer, { button: 1 });
      fireEvent.pointerUp(composer, { button: 1 });
      fireEvent(
        composer,
        new MouseEvent("auxclick", { bubbles: true, button: 1 }),
      );
    },
  ],
] as const)(
  "does not count a press that ended at its %s as a later claim",
  async (_, press) => {
    const { row, outside, composer, complete } = mount();
    await frame();
    press(composer);
    outside.focus(); // Such as the menu taking focus.
    composer.focus(); // Its focus return as it closes.
    await frame();
    expect(document.activeElement).toBe(row);
    await frame();
    expect(complete).toHaveBeenCalledOnce();
  },
);

it.each(["Escape", "pointer"])(
  "takes focus moved to the surface around the scroller (%s)",
  async (input) => {
    const { row, container, complete } = mount();
    container.tabIndex = -1;
    await frame();
    if (input === "pointer") {
      // The browser focuses the surface for a press on a row's text.
      fireEvent.pointerDown(row);
      container.focus();
      fireEvent.pointerUp(row);
      fireEvent.click(row);
    } else {
      fireEvent.keyDown(document.body, { key: input });
      container.focus();
      fireEvent.keyUp(container, { key: input });
    }
    expect(document.activeElement).toBe(container);
    await frame();
    expect(document.activeElement).toBe(row);
    await frame();
    expect(complete).toHaveBeenCalledOnce();
  },
);

it("leaves focus with a composer the app focused once the person types into it", async () => {
  const { row, composer, complete } = mount();
  const focus = vi.spyOn(row, "focus");
  await frame();
  composer.focus();
  fireEvent.keyDown(composer, { key: "a" });
  fireEvent(
    composer,
    new InputEvent("beforeinput", {
      bubbles: true,
      cancelable: true,
      inputType: "insertText",
      data: "a",
    }),
  );
  await frame();
  expect(row.scrollIntoView).toHaveBeenCalled();
  expect(document.activeElement).toBe(composer);
  expect(focus).not.toHaveBeenCalled();
  await frame();
  expect(complete).toHaveBeenCalledOnce();
});

// The editor the person was already writing in when a link retargeted the
// open thread had focus as the request arrived. Their typing still claims it.
it("leaves focus with the control focused as the request arrived once the person types into it", async () => {
  const { row, composer, complete, next } = mount();
  await idle();
  expect(document.activeElement).toBe(row);
  composer.focus();
  next();
  vi.mocked(row.scrollIntoView).mockClear();
  const focus = vi.spyOn(row, "focus");
  fireEvent.keyDown(composer, { key: "a" });
  fireEvent(
    composer,
    new InputEvent("beforeinput", {
      bubbles: true,
      cancelable: true,
      inputType: "insertText",
      data: "a",
    }),
  );
  await idle();
  expect(row.scrollIntoView).toHaveBeenCalled();
  expect(document.activeElement).toBe(composer);
  expect(focus).not.toHaveBeenCalled();
  expect(complete).toHaveBeenCalledTimes(2);
  expect(highlighted(row)).toBe(true);
});

// Without input, the control focused as the request arrived is an opener the
// person clicked and then waited on, and the row takes focus from it.
it("takes focus from the control focused as the request arrived when the person does nothing", async () => {
  const { row, composer, complete, next } = mount();
  await idle();
  expect(document.activeElement).toBe(row);
  composer.focus();
  next();
  await idle();
  expect(document.activeElement).toBe(row);
  expect(complete).toHaveBeenCalledTimes(2);
});

// A thread retargeting in place records the arrival before the read and hands
// it to the reveal that follows; the next request records its own.
it("adopts an arrival recorded before the signal, for that request only", async () => {
  const { row, composer, complete, next } = mount();
  await idle();
  expect(document.activeElement).toBe(row);
  const arrival = { input: false };
  const stop = watchArrival(arrival);
  try {
    moves.click(composer);
    next(arrival);
    await idle();
    expect(document.activeElement).toBe(composer);
    expect(complete).toHaveBeenCalledTimes(2);
    next(arrival);
    await idle();
    expect(document.activeElement).toBe(row);
    expect(complete).toHaveBeenCalledTimes(3);
  } finally {
    stop();
  }
});

it.each([false, true])(
  "preserves moved focus before verification (mutation: %s)",
  async (mutation) => {
    const { row, outside, complete } = mount();
    await frame(); // Attach observers.
    await frame(); // Reveal, but do not verify yet.
    expect(document.activeElement).toBe(row);
    outside.focus();
    if (mutation) await mutate(row); // Cancel verification and schedule another reveal.
    await frame();
    await frame();
    expect(document.activeElement).toBe(outside);
    expect(complete).toHaveBeenCalledOnce();
    await idle();
    await mutate(row);
    expect(frames.size).toBe(0);
  },
);

it("preserves focus ownership through an effect restart, but a new request can focus", async () => {
  const { row, outside, complete, restart, next } = mount();
  await frame();
  await frame();
  expect(document.activeElement).toBe(row);
  outside.focus();
  restart();
  await frame();
  await frame();
  await frame();
  expect(document.activeElement).toBe(outside);
  expect(complete).toHaveBeenCalledOnce();
  next();
  await frame();
  await frame();
  await frame();
  expect(document.activeElement).toBe(row);
  expect(complete).toHaveBeenCalledTimes(2);
});

it("retries a focus attempt that did not acquire ownership", async () => {
  const { row, complete } = mount();
  const blocked = vi.spyOn(row, "focus").mockImplementation(() => {});
  await frame();
  await frame();
  await frame();
  expect(complete).not.toHaveBeenCalled();
  blocked.mockRestore();
  await mutate(row);
  await frame();
  await frame();
  expect(document.activeElement).toBe(row);
  expect(complete).toHaveBeenCalledOnce();
});

it.each(["inert", "hidden"])(
  "still requires visibility and admission after acquiring focus: %s",
  async (mode) => {
    const { row, outside, complete } = mount();
    await frame();
    await frame();
    outside.focus();
    const bounds = row.getBoundingClientRect();
    if (mode === "inert") row.setAttribute("inert", "");
    else
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
        ...bounds,
        height: 0,
      });
    await frame();
    expect(complete).not.toHaveBeenCalled();
    row.removeAttribute("inert");
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(bounds);
    await mutate(row);
    await frame();
    await frame();
    expect(document.activeElement).toBe(outside);
    expect(complete).toHaveBeenCalledOnce();
  },
);

it("cancels pending verification when the request is aborted", async () => {
  const { request, complete } = mount();
  await frame();
  await frame();
  request.abort();
  await frame();
  expect(frames.size).toBe(0);
  expect(complete).not.toHaveBeenCalled();
});

it.each([false, true])(
  "replaces the row without stealing moved focus (moved: %s)",
  async (moved) => {
    const { row, outside, complete, remountRow } = mount();
    await frame();
    await frame();
    expect(document.activeElement).toBe(row);
    if (moved) outside.focus();
    await act(async () => remountRow());
    const replacement = screen.getByText("Target");
    expect(replacement).not.toBe(row);
    expect(document.activeElement).toBe(moved ? outside : document.body);
    const focus = vi.spyOn(replacement, "focus");
    await frame();
    await frame();
    expect(document.activeElement).toBe(moved ? outside : replacement);
    expect(focus).toHaveBeenCalledTimes(moved ? 0 : 1);
    expect(complete).toHaveBeenCalledOnce();
    await idle();
    await mutate(replacement);
    expect(frames.size).toBe(0);
  },
);

it("completes after focus leaves another control between replacement reveal and verification", async () => {
  const { outside, complete, remountRow } = mount();
  await frame();
  await frame();
  outside.focus();
  await act(async () => remountRow());
  const replacement = screen.getByText("Target");
  const focus = vi.spyOn(replacement, "focus");
  await frame();
  expect(document.activeElement).toBe(outside);
  outside.blur();
  await frame();
  expect(document.activeElement).toBe(document.body);
  expect(focus).not.toHaveBeenCalled();
  expect(complete).toHaveBeenCalledOnce();
  await idle();
  expect(frames.size).toBe(0);
});

it("retries failed focus recovery on a replacement before completing", async () => {
  const { complete, remountRow } = mount();
  await frame();
  await frame();
  await act(async () => remountRow());
  const replacement = screen.getByText("Target");
  const blocked = vi.spyOn(replacement, "focus").mockImplementation(() => {});
  await frame();
  await frame();
  expect(document.activeElement).toBe(document.body);
  expect(complete).not.toHaveBeenCalled();
  blocked.mockRestore();
  await mutate(replacement);
  await frame();
  await frame();
  expect(document.activeElement).toBe(replacement);
  expect(complete).toHaveBeenCalledOnce();
});

it.each([
  ["before verification", 59, false],
  ["before verification", 159, false],
  ["before verification", 59, true],
  ["after verification", 59, false],
])(
  "holds the revealed row through late layout %s by %spx until released (resized: %s)",
  async (phase, drift, resized) => {
    let holding = true;
    const { row, complete } = mount(() => holding);
    const container = row.parentElement as HTMLElement;
    let scrollTop = 0;
    Object.defineProperty(container, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    let rowTop = 0;
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(
      function (this: HTMLElement) {
        const top = this === row ? rowTop - scrollTop : 0;
        return {
          top,
          left: 0,
          bottom: top + 100,
          right: 100,
          width: 100,
          height: 100,
          x: 0,
          y: top,
          toJSON() {},
        };
      },
    );
    await frame(); // Attach observers.
    await frame(); // Reveal.
    // Geometry can change before verification without another DOM mutation.
    if (phase === "before verification") rowTop = drift;
    if (resized)
      Object.defineProperty(container, "clientWidth", { value: 200 });
    await frame(); // Verify and start holding.
    expect(complete).toHaveBeenCalledOnce();
    if (phase === "after verification") {
      rowTop = drift;
      await mutate(row);
      await frame();
    }
    expect(scrollTop).toBe(resized ? 0 : drift);
    expect(row.getBoundingClientRect().top).toBe(resized ? drift : 0);
    // Newer reader intent ends the hold; later drift belongs to the reader.
    holding = false;
    rowTop = drift + 100;
    await mutate(row);
    await frame();
    expect(scrollTop).toBe(resized ? 0 : drift);
    await idle();
    await mutate(row);
    expect(frames.size).toBe(0);
  },
);

it("waits to mark the arrival until the row holds still, but not forever", async () => {
  const { row } = mount();
  let top = 0;
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(
    function (this: HTMLElement) {
      const at = this.dataset.highlightSurface === "" ? top : 0;
      return {
        top: at,
        left: 0,
        bottom: at + 100,
        right: 100,
        width: 100,
        height: 100,
        x: 0,
        y: at,
        toJSON() {},
      };
    },
  );
  await frame(); // Attach observers.
  await frame(); // Reveal.
  await frame(); // Verify and start waiting.
  await frame(); // First measure.
  // Still loading: the row moves every frame, so the cue holds off.
  for (
    let waited = 0;
    waited < HIGHLIGHT_MAX_WAIT_MS;
    waited += HIGHLIGHT_QUIET_MS
  ) {
    expect(highlighted(row)).toBe(false);
    top += 1;
    await frame();
  }
  // It never settled, so it is marked once the wait runs out.
  expect(highlighted(row)).toBe(true);
});

it("marks the arrival as soon as the row holds still", async () => {
  const { row } = mount();
  let top = 0;
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(
    function (this: HTMLElement) {
      const at = this.dataset.highlightSurface === "" ? top : 0;
      return {
        top: at,
        left: 0,
        bottom: at + 100,
        right: 100,
        width: 100,
        height: 100,
        x: 0,
        y: at,
        toJSON() {},
      };
    },
  );
  await frame();
  await frame();
  await frame();
  top = 40; // A row above finishes loading.
  await frame();
  expect(highlighted(row)).toBe(false);
  await frame(); // Held still for a whole quiet window.
  expect(highlighted(row)).toBe(true);
});
