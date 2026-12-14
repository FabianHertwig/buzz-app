// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import { cleanup, render, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { BrowserService } from "./service";
import type { BrowserPlatform } from "./platform";

const contexts: Context[] = [];
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const context of contexts.splice(0)) await context.fiber.dispose();
});

function platform(available: boolean): BrowserPlatform {
  return {
    available,
    attach: vi.fn(),
    setBounds: vi.fn(),
    setMediaSuspended: vi.fn(),
    navigate: vi.fn(),
    action: vi.fn(),
    status: vi.fn(),
    detach: vi.fn(),
    openExternal: vi.fn(),
  };
}

it("exposes availability and a host View", () => {
  const context = new Context();
  contexts.push(context);
  new BrowserService(context, platform(true));
  expect(context.browser.available).toBe(true);
  expect(typeof context.browser.View).toBe("function");
});

it("exposes authorization primitives without host-owned UI or an opening workflow", () => {
  const context = new Context();
  contexts.push(context);
  const native = platform(true);
  native.control = {
    available: vi.fn(async () => true),
    execute: vi.fn(),
    grant: vi.fn(),
    revoke: vi.fn(),
  };
  new BrowserService(context, native);
  expect(Object.keys(context.browser.control ?? {})).toEqual([
    "available",
    "eligible",
    "forRecipient",
    "reaches",
    "execute",
  ]);
});

it("refuses agent control once the View's page stops being shown", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 400, 300),
  );
  const context = new Context();
  contexts.push(context);
  const recipient = {
    agent: "agent",
    scope: "community:owner",
    channel: "chat",
    root: "thread",
  };
  const session = {
    channels: {
      list: () => ({ channels: [{ id: "chat", members: ["agent-pubkey"] }] }),
    },
    agentChoices: {
      snapshot: () => ({ selectable: [{ pubkey: "agent-pubkey" }] }),
    },
  };
  context.provide("relay", {
    snapshot: () => ({
      status: "ready",
      scope: recipient.scope,
      viewer: "owner",
      session,
    }),
    subscribe: () => () => {},
  } as never);
  context.provide("agents", {
    snapshot: () => ({
      running: [
        {
          key: "agent",
          place: "here",
          owner: "owner",
          pubkey: "agent-pubkey",
        },
      ],
    }),
    relay: () => ({ snapshot: () => ({ scope: recipient.scope }) }),
    subscribe: () => () => {},
  } as never);
  const native = platform(true);
  vi.mocked(native.attach).mockResolvedValue("session-1");
  vi.mocked(native.setBounds).mockResolvedValue();
  vi.mocked(native.status).mockResolvedValue({
    url: "https://example.org/",
    title: "Example",
    loading: false,
    error: null,
    control_granted: false,
    control_revision: 2,
  });
  native.control = {
    available: vi.fn(async () => true),
    execute: vi.fn(async () => ({ text: "Page" })),
    grant: vi.fn(async () => ({ token: "internal-only", revision: 1 })),
    revoke: vi.fn(async () => {}),
  };
  new BrowserService(context, native);
  const control = context.browser.control;
  if (!control) throw new Error("Browser control is unavailable.");
  const agent = { key: "agent", threadsApart: () => true };
  const conversation = { channel: "chat", root: "thread" };
  await control.forRecipient(recipient).grant("session-1");
  await expect(
    control.execute(agent, conversation, { action: "observe" }),
  ).resolves.toEqual({ text: "Page" });

  render(createElement(context.browser.View, { url: "https://example.org" }));

  await waitFor(() =>
    expect(
      control.execute(agent, conversation, { action: "observe" }),
    ).rejects.toThrow("not_visible"),
  );
});
