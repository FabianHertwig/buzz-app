// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { Context } from "@deepseek-ai/cordis";
import { afterEach, expect, it, test, vi } from "vitest";
import { bundledOwner } from "../../plugins/provenance";
import { PanelDock } from "../../features/panels/PanelDock";
import { PanelCard } from "../../features/panels/PanelCard";
import {
  PanelsService,
  type Panels,
  type RegisteredPanel,
} from "../../features/panels/service";
import { usePanelLauncher } from "./usePanelLauncher";

afterEach(cleanup);

test("a fresh opening retires a closed plugin draft even before its exit finishes", async () => {
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const original = HTMLElement.prototype.getAnimations;
  Object.defineProperty(HTMLElement.prototype, "getAnimations", {
    configurable: true,
    writable: true,
    value: () => [{ finished }],
  });
  const closeHandlers: (() => void)[] = [];
  const panel: RegisteredPanel = {
    id: "notes",
    key: "fixture:notes",
    pluginId: "fixture",
    revision: "1",
    title: "Notes",
    matches: () => true,
    launcher: { icon: "note", target: "notes:" },
    component: ({ close }) => {
      closeHandlers.push(close);
      return <input aria-label="Note" />;
    },
  };
  const available = [panel];
  const panels: Panels = {
    ui: { Workspace: () => null, useSplit: vi.fn() },
    register: vi.fn(),
    resolve: () => panel,
    snapshot: () => available,
    subscribe: () => () => {},
    requestOpen: () => false,
    handleOpenRequests: () => () => {},
  };
  function Host() {
    const launcher = usePanelLauncher(panels, true);
    return (
      <>
        <button
          type="button"
          onClick={(event) => launcher.launch(panel, event.currentTarget)}
        >
          Notes
        </button>
        <PanelDock open={!!launcher.selected} className="">
          {launcher.selected && (
            <PanelCard
              key={launcher.openingId}
              panel={launcher.selected}
              target="notes:"
              close={launcher.close}
            />
          )}
        </PanelDock>
      </>
    );
  }
  try {
    render(<Host />);
    const trigger = screen.getByRole("button", { name: "Notes" });
    fireEvent.click(trigger);
    const first = screen.getByRole("textbox", { name: "Note" });
    fireEvent.change(first, { target: { value: "Closed draft" } });
    const oldClose = closeHandlers.at(-1);
    if (!oldClose) throw new Error("Panel did not mount");
    fireEvent.click(screen.getByRole("button", { name: "Close Notes panel" }));
    expect(first).toBeInTheDocument(); // Exit is held, not raced against a timer.
    expect(first.closest("[inert]")).not.toBeNull();
    fireEvent.click(trigger);
    const next = screen.getByRole("textbox", { name: "Note" });
    expect(next).not.toBe(first);
    expect(next).toHaveValue("");
    fireEvent.change(next, { target: { value: "Current draft" } });
    await act(async () => {
      oldClose();
      finish();
    });
    expect(screen.getByRole("textbox", { name: "Note" })).toBe(next);
    expect(next).toHaveValue("Current draft");
  } finally {
    finish();
    if (original) HTMLElement.prototype.getAnimations = original;
    else Reflect.deleteProperty(HTMLElement.prototype, "getAnimations");
  }
});

it("opens a companion panel on shell-level requestOpen calls and ignores channel-scoped ones", () => {
  const ctx = new Context();
  ctx.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  const panels = new PanelsService(ctx);
  const plugin = ctx.extend({
    pluginOwner: bundledOwner({ id: "buzz.profiles", revision: "bundled" }),
  });
  plugin.panels.register({
    id: "profile",
    title: "Profile",
    matches: (target) => target.startsWith("profile:"),
    component: ({ target }) => <div data-testid="profile-body">{target}</div>,
  });

  function Host() {
    const launcher = usePanelLauncher(panels, true);
    return (
      <>
        <button
          type="button"
          onClick={(event) =>
            panels.requestOpen({
              target: "profile:abc",
              channelId: "",
              trigger: event.currentTarget,
            })
          }
        >
          View profile
        </button>
        <PanelDock open={!!launcher.selected} className="">
          {launcher.selected && launcher.target && (
            <PanelCard
              key={launcher.openingId}
              ref={launcher.panelRef}
              panel={launcher.selected}
              target={launcher.target}
              close={launcher.close}
            />
          )}
        </PanelDock>
      </>
    );
  }

  render(<Host />);
  // Channel-scoped requests are ignored by the shell companion handler.
  act(() => {
    expect(
      panels.requestOpen({ target: "profile:abc", channelId: "chan-1" }),
    ).toBe(false);
  });
  expect(screen.queryByTestId("profile-body")).toBeNull();

  // Shell-level requests (channelId === "") open in the companion slot and
  // return focus to the opener when closed with Escape.
  const trigger = screen.getByRole("button", { name: "View profile" });
  fireEvent.click(trigger);
  const body = screen.getByTestId("profile-body");
  expect(body).toHaveTextContent("profile:abc");
  const panel = screen.getByRole("complementary", { name: "Profile" });
  expect(panel).toHaveFocus();
  fireEvent.keyDown(panel, { key: "Escape" });
  expect(screen.queryByTestId("profile-body")).toBeNull();
  expect(trigger).toHaveFocus();

  // Closing a trigger-less companion succeeds cleanly.
  act(() => {
    expect(panels.requestOpen({ target: "profile:abc", channelId: "" })).toBe(
      true,
    );
  });
  fireEvent.click(screen.getByRole("button", { name: "Close Profile panel" }));
  expect(screen.queryByTestId("profile-body")).toBeNull();
});
