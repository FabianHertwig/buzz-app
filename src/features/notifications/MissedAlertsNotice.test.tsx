// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { PluginRuntime } from "../../plugins/runtime";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { provideNavigation } from "../navigation/service";
import { MissedAlertsNotice } from "./MissedAlertsNotice";
import { NotificationsService } from "./service";

// The toast's swipe handling captures the pointer, which jsdom lacks.
HTMLElement.prototype.setPointerCapture ??= () => {};

const contexts: Context[] = [];
afterEach(async () => {
  cleanup();
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose();
  localStorage.clear();
});

async function deniedAlert({ system = true } = {}) {
  const ctx = new Context();
  contexts.push(ctx);
  const runtime = new PluginRuntime(ctx, async () => ({ apply() {} }));
  ctx.effect(() => () => runtime.dispose());
  const openSettings = vi.fn(async () => {});
  const service = new NotificationsService(
    ctx,
    provideNavigation(ctx).navigation,
    {
      label: "Test",
      permission: async () => "denied",
      requestPermission: async () => "denied",
      ...(system && { openSettings }),
      show: vi.fn(async () => {}),
      dispose() {},
    },
  );
  service.selectViewer("a".repeat(64));
  const onOpenSettings = vi.fn();
  render(
    <MissedAlertsNotice
      notifications={service}
      onOpenSettings={onOpenSettings}
    />,
    {
      wrapper: ToastProvider,
    },
  );
  await service.admit(
    "mention",
    "Mentions",
    { sourceKey: "missed", target: { version: 1, kind: "settings" } },
    () => true,
    () => true,
  );
  return { openSettings, onOpenSettings };
}

it("sends a denied alert's owner to System Settings", async () => {
  const { openSettings } = await deniedAlert();
  await userEvent
    .setup()
    .click(await screen.findByRole("button", { name: "Open System Settings" }));
  expect(openSettings).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(
      screen.queryByText("Notifications are off for Buzz"),
    ).not.toBeInTheDocument(),
  );
});

it("sends a browser owner to Buzz's notification settings", async () => {
  const { onOpenSettings } = await deniedAlert({ system: false });
  await userEvent
    .setup()
    .click(
      await screen.findByRole("button", { name: "Notification settings" }),
    );
  expect(onOpenSettings).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(
      screen.queryByText("Notifications are off for Buzz"),
    ).not.toBeInTheDocument(),
  );
});

it("stays closed for the week once closed", async () => {
  await deniedAlert();
  await userEvent
    .setup()
    .click(await screen.findByRole("button", { name: "Dismiss notification" }));
  await waitFor(() =>
    expect(
      screen.queryByText("Notifications are off for Buzz"),
    ).not.toBeInTheDocument(),
  );
  expect(
    Number(localStorage.getItem("buzz-notification-reminder.v1")),
  ).toBeGreaterThan(0);
});
