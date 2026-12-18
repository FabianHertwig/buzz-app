// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { NavigationToolbarService } from "../../features/navigation/toolbar";
import { PluginRuntime } from "../../plugins/runtime";
import type { PluginInfo } from "../../plugins/types";
import {
  createToolbarRoom,
  PluginNavigationControls,
} from "./NavigationControls";

const plugin = (id: string, name: string): PluginInfo => ({
  manifest: { id, name, apiVersion: 1 },
  enabled: true,
  source: "external",
  revision: "1",
  previous: null,
  reloadable: true,
  error: null,
});

it("opens plugin panels inline or from overflow and retires disabled contributions", async () => {
  const root = new Context();
  const runtime = new PluginRuntime(root, async ({ manifest }) => ({
    inject: ["navigationToolbar"],
    apply(ctx) {
      ctx.navigationToolbar?.register({
        id: "panel",
        title: manifest.name,
        icon: <svg />,
        content({ close }) {
          if (manifest.id === "tool-2") throw new Error("Panel failed");
          return (
            <button type="button" onClick={close}>
              Done
            </button>
          );
        },
      });
    },
  }));
  const controls = new NavigationToolbarService(root);
  const recent = plugin("tool-10", "Recently viewed");
  const broken = plugin("tool-2", "Broken plugin");
  const user = userEvent.setup();
  const room = createToolbarRoom();
  room.measure(64, 32);
  const { unmount } = render(
    <PluginNavigationControls controls={controls} room={room} />,
    { onCaughtError: () => {} },
  );
  try {
    runtime.reconcile([recent, broken]);
    await screen.findByRole("button", { name: broken.manifest.name });
    const trigger = await screen.findByRole("button", {
      name: recent.manifest.name,
    });
    const toolbar = screen.getByRole("group", { name: "Plugin controls" });
    expect(within(toolbar).getAllByRole("button")).toEqual([
      screen.getByRole("button", { name: broken.manifest.name }),
      trigger,
    ]);
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    await user.click(trigger);
    const panel = screen.getByRole("dialog", { name: recent.manifest.name });
    const done = within(panel).getByRole("button", { name: "Done" });
    done.focus();
    act(() => room.measure(32, 32));
    expect(document.activeElement).toBe(done);
    expect(screen.getByRole("button", { name: recent.manifest.name })).toBe(
      trigger,
    );
    await user.click(done);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const overflow = screen.getByRole("button", {
      name: "More plugin controls",
    });
    overflow.focus();
    await user.keyboard("{ArrowDown}");
    await user.click(
      await screen.findByRole("menuitem", { name: broken.manifest.name }),
    );
    const failed = await screen.findByRole("dialog", {
      name: broken.manifest.name,
    });
    expect(within(failed).getByRole("status").textContent).toMatch(
      /could not open/,
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await act(async () => runtime.reconcile([broken]));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "More plugin controls" }),
      ).toBeNull(),
    );
    expect(
      screen.queryByRole("button", { name: recent.manifest.name }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: broken.manifest.name }),
    ).toBeTruthy();
  } finally {
    unmount();
    await runtime.dispose();
    await root.fiber.dispose();
  }
});

it("keeps a panel closed when its control moves inline and then back to overflow", async () => {
  const root = new Context();
  const runtime = new PluginRuntime(root, async ({ manifest }) => ({
    inject: ["navigationToolbar"],
    apply(ctx) {
      ctx.navigationToolbar?.register({
        id: "panel",
        title: manifest.name,
        icon: <svg />,
        content: () => <p>{manifest.name} panel</p>,
      });
    },
  }));
  const controls = new NavigationToolbarService(root);
  const plugins = ["A", "B", "C", "D", "E"].map((name) =>
    plugin(`tool-${name.toLowerCase()}`, name),
  );
  const room = createToolbarRoom();
  room.measure(96, 32);
  const user = userEvent.setup();
  const { unmount } = render(
    <PluginNavigationControls controls={controls} room={room} />,
  );
  try {
    await act(async () => runtime.reconcile(plugins));
    await user.click(
      await screen.findByRole("button", { name: "More plugin controls" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "C" }));
    await screen.findByRole("dialog", { name: "C" });

    await act(async () => runtime.reconcile(plugins.slice(1)));
    await screen.findByRole("button", { name: "C" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "C" })).toBeNull(),
    );

    await act(async () => runtime.reconcile(plugins));
    await screen.findByRole("button", { name: "A" });
    expect(screen.queryByRole("button", { name: "C" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "C" })).toBeNull();
  } finally {
    unmount();
    await runtime.dispose();
    await root.fiber.dispose();
  }
});
