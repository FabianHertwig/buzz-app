// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { composerDOMFixture } from "../../features/messages/composer-testing";
import { deferred } from "../builderlab/test-helpers";
import type { Agent } from "../../features/agents/service";
import { createNavigationController } from "../../features/navigation/controller";
import { createMemoryHistory } from "../../features/navigation/history";
import type { PageNavigation } from "../../features/navigation/service";
import {
  chooseDefaultAgent,
  clearDefaultAgent,
} from "../../features/solo/default-agent";
import { bestieFixture, cleanups, COMMUNITY } from "./testing";

const native = vi.hoisted(() => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => native);
composerDOMFixture();
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);

beforeEach(() => {
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
});
afterEach(async () => {
  cleanup();
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
  localStorage.clear();
  native.invoke.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const renderPage = (h: Awaited<ReturnType<typeof bestieFixture>>) => {
  const Page = h.pages.snapshot()[0]?.component;
  if (!Page) throw new Error("Missing Bestie page");
  return render(<Page />);
};

it("waits for the account choice before showing the chooser", async () => {
  const choice = deferred<string | undefined>();
  const h = await bestieFixture(native.invoke, {
    mainAgent: {
      read: () => choice.promise,
      write: async () => {},
    },
  });
  renderPage(h);
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Reading your saved choice.",
  );
  expect(
    screen.queryByRole("button", { name: "Create an agent" }),
  ).not.toBeInTheDocument();
  await act(async () => choice.resolve(undefined));
  expect(
    await screen.findByRole("button", { name: "Create an agent" }),
  ).toBeVisible();
});

it("offers first-agent creation without automatically opening its dialog", async () => {
  const h = await bestieFixture(native.invoke);
  renderPage(h);
  expect(
    await screen.findByRole("heading", {
      name: "Create your first agent",
    }),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Buzz is better with your agents. Create one to get started.",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Set up Bestie" }),
  ).not.toBeInTheDocument();
});

it("keeps the registered Bestie tab in sync with the account choice", async () => {
  const h = await bestieFixture(native.invoke, {
    mainAgent: { read: async () => undefined, write: async () => {} },
  });
  const tab = h.agents.addedTabs().find((item) => item.id === "bestie");
  expect(tab).toBeDefined();
  const agent = {
    pubkey: h.agent,
    relay: COMMUNITY,
    owner: h.viewer,
    place: "here",
  } as Agent;
  expect(tab?.when?.(agent)).toBe(false);
  await chooseDefaultAgent(h.session(), h.session().scope, h.agent);
  expect(tab?.when?.(agent)).toBe(true);
  await clearDefaultAgent(h.session(), h.session().scope);
  expect(tab?.when?.(agent)).toBe(false);
});

it("opens the existing new-agent dialog from the chooser", async () => {
  const h = await bestieFixture(native.invoke);
  renderPage(h);
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole("button", { name: "Create an agent" }),
  );
  expect(screen.getByRole("dialog", { name: "Create agent" })).toBeVisible();
});

it.each([
  {
    channelId: "original-dm",
    messageId: "a".repeat(64),
    threadRootId: "b".repeat(64),
  },
  {
    channelId: "original-dm",
    inline: "b".repeat(64),
    inlineMessage: "a".repeat(64),
  },
  {
    channelId: "original-dm",
    detail: "profile://example",
    rootId: "b".repeat(64),
  },
])(
  "opens a saved Bestie content address in its original ordinary DM: %j",
  async (params) => {
    const h = await bestieFixture(native.invoke);
    const Page = h.pages.snapshot()[0]?.component;
    if (!Page) throw new Error("Missing Bestie compatibility page");
    const controller = createNavigationController(
      createMemoryHistory({
        version: 1,
        kind: "page",
        pluginId: "buzz.bestie",
        pageId: "bestie",
        route: { version: 1, params },
      }),
    );
    cleanups.push(controller.dispose);
    const { entry, attempt } = controller.navigation.snapshot();
    const navigation: PageNavigation = {
      entryId: entry.id,
      openingId: attempt.id,
      target: entry.target,
      signal: attempt.signal,
      resolve: (target) => controller.resolve(attempt, target),
      passThrough: (passes) => controller.passThrough(entry.id, passes),
      position: () => undefined,
      savePosition: () => {},
      forSession: () => navigation,
      complete: (result) => controller.complete(attempt, result),
    };
    render(<Page navigation={navigation} />);
    const expected =
      "detail" in params
        ? { detail: { target: params.detail, rootId: params.rootId } }
        : "inline" in params
          ? { inline: params.inline, inlineMessage: params.inlineMessage }
          : { inline: params.threadRootId, inlineMessage: params.messageId };
    await waitFor(() =>
      expect(controller.navigation.snapshot().entry.target).toEqual({
        version: 1,
        kind: "conversation",
        scope: { viewer: h.viewer, communityOrigin: COMMUNITY },
        channelId: "original-dm",
        ...expected,
      }),
    );
  },
);
