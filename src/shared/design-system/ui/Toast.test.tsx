// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { StrictMode, useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  type ComposerToastNotify,
  ToastNotice,
  ToastProvider,
  useComposerToast,
  useToastNotification,
  useToastDismiss,
} from "./Toast";
import { Button } from "./Button";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(["expiry", "Escape", "repeated Escape"])(
  "cancels pending toast removal on host unmount after %s",
  async (trigger) => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const view = render(
      <ToastProvider>
        <ToastNotice title="Saved" timeout={1000} />
      </ToastProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    const card = screen.getByRole("dialog", { name: "Saved" });
    const item = card.closest("[data-sonner-toast]");
    if (!item) throw new Error("Toast item missing");
    if (trigger === "expiry") {
      await act(() => vi.advanceTimersByTimeAsync(1000));
    } else {
      fireEvent.keyDown(card, { key: "Escape" });
      if (trigger === "repeated Escape")
        fireEvent.keyDown(item, { key: "Escape" });
    }
    expect(item).toHaveAttribute("data-removed", "true");
    view.unmount();
    // Flush queued dismissal notifications before emulating jsdom teardown,
    // but leave the 200ms exit-removal timer pending.
    await act(() => vi.advanceTimersByTimeAsync(20));
    vi.stubGlobal("window", undefined);
    try {
      await vi.runAllTimersAsync();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("finishes toast removal after the exit animation while the host stays mounted", async () => {
  vi.useFakeTimers();
  const view = render(
    <StrictMode>
      <ToastProvider>
        <ToastNotice title="Saved" onDismiss={() => {}} />
      </ToastProvider>
    </StrictMode>,
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  const card = screen.getByRole("dialog", { name: "Saved" });
  const item = card.closest("[data-sonner-toast]");
  fireEvent.keyDown(card, { key: "Escape" });
  expect(item).toHaveAttribute("data-removed", "true");
  await act(() => vi.advanceTimersByTimeAsync(199));
  expect(item).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(item).not.toBeInTheDocument();
  view.unmount();
});

it("keeps notice navigation separate from its explicit actions", async () => {
  const open = vi.fn();
  const update = vi.fn();
  const dismiss = vi.fn();
  render(
    <ToastProvider>
      <ToastNotice
        title="Update Notes"
        navigation={{ label: "Manage update checks", open }}
        onDismiss={dismiss}
      >
        <Button onClick={update}>Update</Button>
      </ToastNotice>
    </ToastProvider>,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Manage update checks" }),
  );
  expect(open).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Update" }));
  expect(update).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
  await waitFor(() => expect(dismiss).toHaveBeenCalledTimes(1));
  expect(open).toHaveBeenCalledTimes(1);
});

it("puts notice navigation first in the toast's Tab order and opens it with Enter or Space", async () => {
  const user = userEvent.setup();
  const open = vi.fn();
  render(
    <ToastProvider>
      <ToastNotice
        title="Update Notes"
        navigation={{ label: "Manage update checks", open }}
        onDismiss={() => {}}
      >
        <Button>Update</Button>
      </ToastNotice>
    </ToastProvider>,
  );
  const body = await screen.findByRole("button", {
    name: "Manage update checks",
  });
  // WebKit Tabs past a button without an explicit tabindex unless the OS
  // enables full keyboard access.
  expect(body).toHaveAttribute("tabindex", "0");
  // user-event has no F6 in its key map; Sonner matches the hotkey by code.
  fireEvent.keyDown(document.body, { key: "F6", code: "F6" });
  expect(body.closest("[data-sonner-toaster]")).toHaveFocus();
  await user.tab();
  expect(body.closest("[data-sonner-toast]")).toHaveFocus();
  await user.tab();
  expect(body).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(open).toHaveBeenCalledTimes(1);
  await user.keyboard(" ");
  expect(open).toHaveBeenCalledTimes(2);
  await user.tab();
  expect(
    screen.getByRole("button", { name: "Dismiss notification" }),
  ).toHaveFocus();
  await user.tab();
  expect(screen.getByRole("button", { name: "Update" })).toHaveFocus();
});

it("keeps startup notices inside the inert toast host", async () => {
  const host = document.createElement("div");
  host.id = "buzz-toast-root";
  host.setAttribute("inert", "");
  host.setAttribute("aria-hidden", "true");
  document.body.append(host);
  try {
    render(
      <ToastProvider portalContainer={host}>
        <ToastNotice title="Ready to update" onDismiss={() => {}}>
          <Button>Update now</Button>
        </ToastNotice>
      </ToastProvider>,
    );
    expect(host).toContainElement(
      await screen.findByRole("button", { name: "Update now", hidden: true }),
    );
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
  } finally {
    cleanup();
    host.remove();
  }
});

it("StrictMode and rerenders keep one notice and the latest action; cleanup is not dismissal", async () => {
  const oldRetry = vi.fn();
  const retry = vi.fn();
  const dismiss = vi.fn();
  const content = (visible: boolean, action = oldRetry) => (
    <StrictMode>
      <ToastProvider>
        {visible && (
          <ToastNotice title="Save failed" onDismiss={dismiss}>
            <Button onClick={action}>Retry</Button>
          </ToastNotice>
        )}
      </ToastProvider>
    </StrictMode>
  );
  const view = render(content(true));
  expect(
    await screen.findAllByRole("dialog", { name: "Save failed" }),
  ).toHaveLength(1);
  view.rerender(content(true, retry));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retry).toHaveBeenCalledOnce();
  expect(oldRetry).not.toHaveBeenCalled();
  view.rerender(content(false));
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(dismiss).not.toHaveBeenCalled();
});

it("keeps all unresolved recovery controls accessible, including after Escape and pointer swipes", async () => {
  render(
    <ToastProvider>
      {[0, 1, 2, 3, 4].map((i) => (
        <ToastNotice key={i} title={`Failure ${i}`}>
          <Button>Retry {i}</Button>
        </ToastNotice>
      ))}
    </ToastProvider>,
  );
  await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(5));
  expect(
    screen.queryByRole("button", { name: "Dismiss notification" }),
  ).not.toBeInTheDocument();
  const oldest = screen
    .getByRole("dialog", { name: "Failure 0" })
    .closest("[data-sonner-toast]") as HTMLElement;
  act(() => oldest.focus());
  fireEvent.keyDown(oldest, { key: "Escape" });
  fireEvent.pointerDown(oldest, { pointerId: 1, clientX: 1, clientY: 10 });
  fireEvent.pointerMove(oldest, { pointerId: 1, clientX: 400, clientY: 10 });
  fireEvent.pointerUp(oldest, { pointerId: 1, clientX: 400, clientY: 10 });
  expect(oldest).toHaveAttribute("data-dismissible", "false");
  expect(oldest).toHaveAttribute("data-removed", "false");
  expect(screen.getAllByRole("button", { name: /Retry/ })).toHaveLength(5);
});

it("explicit dismissal calls the source once, synchronously on button activation", async () => {
  const dismiss = vi.fn();
  render(
    <ToastProvider>
      <ToastNotice title="Agent stopped" onDismiss={dismiss} />
    </ToastProvider>,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Dismiss notification" }),
  );
  expect(dismiss).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(dismiss).toHaveBeenCalledOnce();
});

it("rerendering actions does not restart expiry", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const dismiss = vi.fn();
  const content = (description: string) => (
    <ToastProvider>
      <ToastNotice
        title="Saved"
        description={description}
        timeout={5000}
        onDismiss={dismiss}
      >
        <Button>Details</Button>
      </ToastNotice>
    </ToastProvider>
  );
  const view = render(content("First"));
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersByTimeAsync(4000));
  view.rerender(content("Updated"));
  await act(() => vi.advanceTimersByTimeAsync(999));
  expect(dismiss).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(dismiss).toHaveBeenCalledOnce();
});

it("changing timeout can make an existing notice persistent", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const content = (timeout: number) => (
    <ToastProvider>
      <ToastNotice title="Pending" timeout={timeout} />
    </ToastProvider>
  );
  const view = render(content(5000));
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersByTimeAsync(4000));
  view.rerender(content(0));
  await act(() => vi.advanceTimersByTimeAsync(10000));
  expect(screen.getByRole("dialog", { name: "Pending" })).not.toHaveAttribute(
    "data-ending-style",
  );
  view.rerender(content(5000));
  await act(() => vi.advanceTimersByTimeAsync(1));
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(
    screen.queryByRole("dialog", { name: "Pending" }),
  ).not.toBeInTheDocument();
});

it("keeps toast actions outside their source form's event tree", async () => {
  const sourceKey = vi.fn();
  const retry = vi.fn();
  render(
    <ToastProvider>
      <form onKeyDown={sourceKey}>
        <ToastNotice title="Upload failed">
          <Button onClick={retry}>Recover upload</Button>
        </ToastNotice>
      </form>
    </ToastProvider>,
  );
  const action = await screen.findByRole("button", { name: "Recover upload" });
  fireEvent.keyDown(action, { key: "Escape", code: "Escape" });
  expect(sourceKey).not.toHaveBeenCalled();
  fireEvent.click(action);
  expect(retry).toHaveBeenCalledOnce();
});

it("keeps completed feedback after its source leaves and dismisses by its returned id", async () => {
  let id = "";
  let dismiss!: ReturnType<typeof useToastDismiss>;
  function Source() {
    const notify = useToastNotification();
    const [visible, setVisible] = useState(true);
    dismiss = useToastDismiss();
    return (
      visible && (
        <Button
          onClick={() => {
            id = notify("Copied", "success");
            setVisible(false);
          }}
        >
          Copy
        </Button>
      )
    );
  }
  const view = render(
    <ToastProvider>
      <Source />
    </ToastProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  expect(await screen.findByText("Copied")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  act(() => {
    dismiss(id);
  });
  await waitFor(() => expect(screen.queryByText("Copied")).toBeNull());
  view.unmount();
});

it("runs a completed-feedback action once while its card exits", async () => {
  const undo = vi.fn();
  function Source() {
    const notify = useToastNotification();
    return (
      <Button
        onClick={() =>
          notify("Archived", "success", { label: "Undo", onClick: undo })
        }
      >
        Archive
      </Button>
    );
  }
  render(
    <ToastProvider>
      <Source />
    </ToastProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Archive" }));
  const action = await screen.findByRole("button", { name: "Undo" });
  fireEvent.click(action);
  fireEvent.click(action);
  expect(undo).toHaveBeenCalledOnce();
});

it("preserves a toast action's focus destination after the toast host leaves", async () => {
  function Host() {
    const [visible, setVisible] = useState(true);
    return (
      <>
        <Button>Previous page</Button>
        <Button id="toast-focus-destination">Channel row</Button>
        {visible && (
          <ToastProvider>
            <ToastNotice title="Mute failed">
              <Button
                onClick={() => {
                  document.getElementById("toast-focus-destination")?.focus();
                  setVisible(false);
                }}
              >
                Retry mute
              </Button>
            </ToastNotice>
          </ToastProvider>
        )}
      </>
    );
  }
  render(<Host />);
  const retry = await screen.findByRole("button", { name: "Retry mute" });
  act(() => screen.getByRole("button", { name: "Previous page" }).focus());
  act(() => retry.focus());
  expect(retry).toHaveFocus();
  fireEvent.click(retry);
  expect(screen.getByRole("button", { name: "Channel row" })).toHaveFocus();
  expect(
    screen.queryByRole("region", { name: "App notifications" }),
  ).toBeNull();
});

it("cancels a dismissed toast's pending removal when its host unmounts", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const view = render(
    <ToastProvider>
      <ToastNotice title="Update ready" onDismiss={() => {}} />
    </ToastProvider>,
  );
  await act(() => vi.advanceTimersByTimeAsync(1));
  const notice = screen.getByRole("dialog", { name: "Update ready" });
  fireEvent.keyDown(notice, { key: "Escape", code: "Escape" });
  // Escape begins Sonner's delayed removal; tear down the host before it fires.
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("leaves no toast behind when a notice's source goes before the toast mounts", async () => {
  // Sonner adds a toast from a timer and applies a dismissal two frames later.
  // On a busy page the frames can come first.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const view = render(
    <ToastProvider>
      <ToastNotice title="Checking deletion" />
    </ToastProvider>,
  );
  view.rerender(<ToastProvider>{null}</ToastProvider>);
  await act(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
      ),
  );
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.queryByText("Checking deletion")).toBeNull();
});

it("tells an action's source when its feedback closes without the action", async () => {
  const retry = vi.fn();
  const gaveUp = vi.fn();
  function Source() {
    const notify = useToastNotification();
    return (
      <Button
        onClick={() =>
          notify("Couldn't restore", "error", {
            label: "Retry",
            onClick: retry,
            timeout: Infinity,
            onDismiss: gaveUp,
          })
        }
      >
        Fail
      </Button>
    );
  }
  render(
    <ToastProvider>
      <Source />
    </ToastProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Fail" }));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() =>
    expect(screen.queryByText("Couldn't restore")).toBeNull(),
  );
  expect(retry).toHaveBeenCalledOnce();
  expect(gaveUp).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Fail" }));
  const card = await screen.findByRole("dialog", { name: "Couldn't restore" });
  fireEvent.keyDown(card, { key: "Escape" });
  await waitFor(() => expect(gaveUp).toHaveBeenCalledOnce());
  expect(retry).toHaveBeenCalledOnce();
  // The closed card stays through its exit, so the next lookup could find it.
  await waitFor(() =>
    expect(screen.queryByText("Couldn't restore")).toBeNull(),
  );

  fireEvent.click(screen.getByRole("button", { name: "Fail" }));
  const last = await screen.findByRole("dialog", { name: "Couldn't restore" });
  fireEvent.click(
    within(last).getByRole("button", { name: "Dismiss notification" }),
  );
  await waitFor(() => expect(gaveUp).toHaveBeenCalledTimes(2));
  expect(retry).toHaveBeenCalledOnce();
});

let composerShow: ComposerToastNotify = () => {};
function ComposerToasts({
  hosted = true,
  presented = true,
}: {
  hosted?: boolean;
  presented?: boolean;
}) {
  const composer = useComposerToast({ presented });
  composerShow = composer.show;
  return hosted ? composer.element : null;
}
function ComposerHarness(props: { hosted?: boolean; presented?: boolean }) {
  return (
    <ToastProvider>
      <ComposerToasts {...props} />
    </ToastProvider>
  );
}
const appToasts = () =>
  screen.getByRole("region", { name: "App notifications" });
const boxUpdates = () =>
  screen.getByRole("region", { name: "Message box updates" });
const spoken = () => screen.getByRole("status").textContent;
const inBox = async (text: string) =>
  within(
    await screen.findByRole("region", { name: "Message box updates" }),
  ).findByText(text);
function pendingScout() {
  let refuse: (reason: unknown) => void = () => {};
  let settle = () => {};
  addedScout(
    () =>
      new Promise<void>((resolve, reject) => {
        settle = resolve;
        refuse = reject;
      }),
  );
  return {
    refuse: (reason: unknown) => refuse(reason),
    settle: () => settle(),
  };
}
function composerItem(text: string) {
  const item = within(boxUpdates())
    .getByText(text)
    .closest("[data-sonner-toast]");
  if (!item) throw new Error("Composer toast missing");
  return item;
}
function addedScout(onClick: () => unknown, timeout?: number) {
  act(() =>
    composerShow("Added Scout to #design", "success", {
      label: "Remove",
      done: "Removed Scout from #design",
      onClick,
      failed: (error) => `Couldn't remove Scout. ${String(error)}`,
      ...(timeout ? { timeout } : {}),
    }),
  );
}

it("a composer toast holds while its action runs, says it worked in its words without the button, then leaves 3 seconds on", async () => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "Date",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ],
  });
  render(<ComposerHarness />);
  let settle = () => {};
  addedScout(
    () =>
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    1000,
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(spoken()).toBe("Added Scout to #designRemove");
  const remove = screen.getByRole("button", { name: "Remove" });
  remove.focus();
  fireEvent.click(remove);
  // Still running long past its own timeout: it stays, and says it's busy.
  await act(() => vi.advanceTimersByTimeAsync(5000));
  const item = composerItem("Added Scout to #design");
  expect(item).not.toHaveAttribute("data-removed", "true");
  expect(screen.getByRole("button", { name: "Remove" })).toHaveAttribute(
    "aria-busy",
    "true",
  );
  await act(async () => settle());
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(
    within(item as HTMLElement).getByText("Removed Scout from #design"),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  // The button that held focus has gone, so focus moves to the X.
  expect(
    screen.getByRole("button", { name: "Dismiss notification" }),
  ).toHaveFocus();
  await act(() => vi.advanceTimersByTimeAsync(2999));
  expect(item).not.toHaveAttribute("data-removed", "true");
  // Sonner applies a dismissal over two animation frames.
  await act(() => vi.advanceTimersByTimeAsync(1 + 2 * 16));
  expect(item).toHaveAttribute("data-removed", "true");
});

it("a composer toast's failure replaces its words, announced, without the action", async () => {
  render(<ComposerHarness />);
  addedScout(() => Promise.reject("Offline."));
  const remove = await screen.findByRole("button", { name: "Remove" });
  remove.focus();
  fireEvent.click(remove);
  expect(await inBox("Couldn't remove Scout. Offline.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Dismiss notification" }),
    ).toHaveFocus(),
  );
  expect(spoken()).toBe("Couldn't remove Scout. Offline.");
});

it("a composer toast is spoken once, from a status there before its words", async () => {
  render(<ComposerHarness />);
  const status = screen.getByRole("status");
  expect(status).toBeEmptyDOMElement();
  addedScout(() => undefined);
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  // The same status, with the toast's own region silent.
  expect(screen.getByRole("status")).toBe(status);
  expect(boxUpdates()).toHaveAttribute("aria-live", "off");
  await inBox("Removed Scout from #design");
  expect(spoken()).toBe("Removed Scout from #design");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
  expect(status).toBeEmptyDOMElement();
});

it.each(["Escape", "its X", "time"])(
  "a composer toast closed by %s gives focus back, unless it has moved on",
  async (how) => {
    vi.useFakeTimers();
    render(
      <>
        <button type="button">Before</button>
        <ComposerHarness />
        <input />
      </>,
    );
    const before = screen.getByRole("button", { name: "Before" });
    const close = async (item: HTMLElement) => {
      if (how === "Escape") fireEvent.keyDown(item, { key: "Escape" });
      else if (how === "its X")
        fireEvent.click(
          within(item).getByRole("button", { name: "Dismiss notification" }),
        );
      else {
        fireEvent.click(within(item).getByRole("button", { name: "Remove" }));
        await act(() => vi.advanceTimersByTimeAsync(3000));
      }
      await act(() => vi.advanceTimersByTimeAsync(1500));
    };
    for (const movedOn of [false, true]) {
      before.focus();
      addedScout(() => undefined);
      await act(() => vi.advanceTimersByTimeAsync(0));
      const item = composerItem("Added Scout to #design") as HTMLElement;
      // Tabbing forward lands on the toast itself, then its buttons.
      act(() => item.focus());
      act(() => within(item).getByRole("button", { name: "Remove" }).focus());
      if (movedOn) act(() => screen.getByRole("textbox").focus());
      await close(item);
      expect(movedOn ? screen.getByRole("textbox") : before).toHaveFocus();
    }
  },
);

it("a composer toast leaves on Escape or its X", async () => {
  render(<ComposerHarness />);
  addedScout(() => undefined);
  const title = await inBox("Added Scout to #design");
  const item = composerItem("Added Scout to #design");
  fireEvent.keyDown(title, { key: "Escape" });
  await waitFor(() => expect(item).toHaveAttribute("data-removed", "true"));
  act(() => composerShow("Added Ivy to #design", "success"));
  const next = composerItem(
    (await inBox("Added Ivy to #design")).textContent ?? "",
  );
  fireEvent.click(
    within(next as HTMLElement).getByRole("button", {
      name: "Dismiss notification",
    }),
  );
  await waitFor(() => expect(next).toHaveAttribute("data-removed", "true"));
});

it("a failure after its composer toast has gone comes as an app toast", async () => {
  render(<ComposerHarness />);
  const removal = pendingScout();
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  await act(async () => {});
  fireEvent.keyDown(within(boxUpdates()).getByText("Added Scout to #design"), {
    key: "Escape",
  });
  await act(async () => removal.refuse("Offline."));
  expect(
    await within(appToasts()).findByText("Couldn't remove Scout. Offline."),
  ).toBeInTheDocument();
});

it("leaving the composer while Remove runs sends its failure to the app toast", async () => {
  const view = render(<ComposerHarness />);
  const removal = pendingScout();
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  await act(async () => {});
  view.rerender(<ComposerHarness hosted={false} />);
  await act(async () => removal.refuse("Offline."));
  expect(
    await within(appToasts()).findByText("Couldn't remove Scout. Offline."),
  ).toBeInTheDocument();
  // A success for a composer that has gone is dropped, not republished.
  view.rerender(<ComposerHarness />);
  const second = pendingScout();
  fireEvent.click(
    await within(boxUpdates()).findByRole("button", { name: "Remove" }),
  );
  await act(async () => {});
  view.rerender(<ComposerHarness hosted={false} />);
  await act(async () => second.settle());
  view.rerender(<ComposerHarness />);
  await act(async () => {});
  expect(screen.queryByText("Added Scout to #design")).toBeNull();
  expect(screen.queryByText("Removed Scout from #design")).toBeNull();
});

it("a retained composer keeps a pending Remove while another conversation is shown", async () => {
  const view = render(<ComposerHarness />);
  const removal = pendingScout();
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  await act(async () => {});
  view.rerender(<ComposerHarness presented={false} />);
  view.rerender(<ComposerHarness />);
  const item = composerItem("Added Scout to #design");
  await act(async () => removal.settle());
  expect(
    await within(item as HTMLElement).findByText("Removed Scout from #design"),
  ).toBeInTheDocument();
});

it("a failure while its composer is hidden comes as an app toast", async () => {
  const view = render(<ComposerHarness />);
  const removal = pendingScout();
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  await act(async () => {});
  view.rerender(<ComposerHarness presented={false} />);
  await act(async () => removal.refuse("Offline."));
  expect(
    await within(appToasts()).findByText("Couldn't remove Scout. Offline."),
  ).toBeInTheDocument();
  expect(
    within(boxUpdates()).queryByText("Couldn't remove Scout. Offline."),
  ).toBeNull();
});

it("the composer edge holds one toast: a newer one replaces it, and a failure it replaces moves to the app toast", async () => {
  render(<ComposerHarness />);
  addedScout(() => Promise.reject("Offline."));
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  await within(boxUpdates()).findByText("Couldn't remove Scout. Offline.");
  act(() =>
    composerShow("Added Ivy to #design", "success", {
      label: "Remove",
      done: "Removed Ivy from #design",
      onClick: () => Promise.resolve(),
      failed: String,
    }),
  );
  expect(
    await within(appToasts()).findByText("Couldn't remove Scout. Offline."),
  ).toBeInTheDocument();
  const ivy = composerItem(
    (await inBox("Added Ivy to #design")).textContent ?? "",
  );
  fireEvent.click(
    within(ivy as HTMLElement).getByRole("button", { name: "Remove" }),
  );
  expect(
    await within(ivy as HTMLElement).findByText("Removed Ivy from #design"),
  ).toBeInTheDocument();
  // Only Ivy's toast is left on the edge.
  await waitFor(() =>
    expect(
      within(boxUpdates()).queryByText("Couldn't remove Scout. Offline."),
    ).toBeNull(),
  );
});
