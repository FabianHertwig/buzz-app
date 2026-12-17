// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { composerDOMFixture } from "../../features/messages/composer-testing";
import { deferred } from "../builderlab/test-helpers";
import type { Agent } from "../../features/agents/service";
import { createNavigationController } from "../../features/navigation/controller";
import { createMemoryHistory } from "../../features/navigation/history";
import {
  provideNavigation,
  type PageNavigation,
} from "../../features/navigation/service";
import type { RelayEvent } from "../../features/relay/events";
import { metadata, roster } from "../../features/relay/testing";
import {
  chooseDefaultAgent,
  clearDefaultAgent,
} from "../../features/solo/default-agent";
import { writeView } from "../../shared/view-state";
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
  window.history.replaceState(null, "", "/");
  native.invoke.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const renderPage = (h: Awaited<ReturnType<typeof bestieFixture>>) => {
  const Page = h.pages.snapshot()[0]?.component;
  if (!Page) throw new Error("Missing Bestie page");
  return render(<Page />);
};

function pageNavigationFor(
  controller: ReturnType<typeof createNavigationController>,
): PageNavigation {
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
  return navigation;
}

it("registers the Bestie compatibility page with explicit navigation ownership", async () => {
  const h = await bestieFixture(native.invoke);
  expect(h.pages.snapshot()[0]?.handlesNavigation).toBe(true);
});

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

it("preserves Back through a visible chooser after leaving for Agents", async () => {
  const alpha = {
    version: 1,
    kind: "conversation",
    scope: { viewer: "a".repeat(64), communityOrigin: COMMUNITY },
    channelId: "alpha",
  } as const;
  const bestie = {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
  } as const;
  const agentsPage = {
    version: 1,
    kind: "page",
    pluginId: "buzz.agents",
    pageId: "agents",
  } as const;
  const controller = createNavigationController(createMemoryHistory(alpha));
  cleanups.push(controller.dispose);
  const h = await bestieFixture(native.invoke, {
    navigation: controller.navigation,
  });
  const Page = h.pages.snapshot()[0]?.component;
  if (!Page) throw new Error("Missing Bestie compatibility page");
  void controller.navigation.open(bestie);
  render(<Page navigation={pageNavigationFor(controller)} />);
  expect(
    await screen.findByRole("heading", { name: "Create your first agent" }),
  ).toBeVisible();
  await waitFor(() =>
    expect(controller.navigation.snapshot().status).toBe("opened"),
  );
  act(() => {
    void controller.navigation.open(agentsPage);
  });
  expect(controller.navigation.snapshot().entry.target).toEqual(agentsPage);
  act(() => {
    controller.navigation.back();
  });
  expect(controller.navigation.snapshot().entry.target).toEqual(bestie);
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
  "opens a saved Bestie content address in its verified original ordinary DM: %j",
  async (params) => {
    const open = vi.fn(async () => "original-dm");
    const h = await bestieFixture(native.invoke, {
      discovery: ({ viewer, authority, agent }) => [
        metadata(authority, "original-dm", "Pollen", undefined, [["t", "dm"]]),
        roster(authority, "original-dm", [viewer, agent]),
      ],
      openDirectMessage: open,
    });
    // Panels point to a former Bestie. The other saved addresses use the current choice.
    if ("detail" in params)
      writeView(h.session().scope, "bestie:former", [h.agent]);
    else await chooseDefaultAgent(h.session(), h.session().scope, h.agent);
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
    render(<Page navigation={pageNavigationFor(controller)} />);
    const expected =
      "detail" in params
        ? { detail: { target: params.detail, rootId: params.rootId } }
        : "inline" in params
          ? { inline: params.inline, inlineMessage: params.inlineMessage }
          : {
              messageId: params.messageId,
              threadRootId: params.threadRootId,
              messageLink: true,
            };
    await waitFor(() =>
      expect(controller.navigation.snapshot().entry.target).toEqual({
        version: 1,
        kind: "conversation",
        scope: { viewer: h.viewer, communityOrigin: COMMUNITY },
        channelId: "original-dm",
        ...expected,
      }),
    );
    expect(open).not.toHaveBeenCalled();
  },
);

it("unhides a locally hidden DM before resolving a saved Bestie content address", async () => {
  const open = vi.fn(async () => "original-dm");
  const h = await bestieFixture(native.invoke, {
    discovery: ({ viewer, authority, agent }) => [
      metadata(authority, "original-dm", "Pollen", undefined, [["t", "dm"]]),
      roster(authority, "original-dm", [viewer, agent]),
    ],
    openDirectMessage: open,
  });
  await chooseDefaultAgent(h.session(), h.session().scope, h.agent);
  writeView(h.session().scope, "hidden-dms", [{ id: "original-dm" }]);
  const opened: string[] = [];
  cleanups.push(
    h.session().directMessages.subscribeOpened((id) => opened.push(id)),
  );
  const Page = h.pages.snapshot()[0]?.component;
  if (!Page) throw new Error("Missing Bestie compatibility page");
  const controller = createNavigationController(
    createMemoryHistory({
      version: 1,
      kind: "page",
      pluginId: "buzz.bestie",
      pageId: "bestie",
      route: {
        version: 1,
        params: {
          channelId: "original-dm",
          inline: "b".repeat(64),
        },
      },
    }),
  );
  cleanups.push(controller.dispose);
  render(<Page navigation={pageNavigationFor(controller)} />);
  await waitFor(() =>
    expect(controller.navigation.snapshot().entry.target).toEqual({
      version: 1,
      kind: "conversation",
      scope: { viewer: h.viewer, communityOrigin: COMMUNITY },
      channelId: "original-dm",
      inline: "b".repeat(64),
    }),
  );
  expect(open).toHaveBeenCalledWith(
    [h.agent],
    expect.any(AbortSignal),
    undefined,
  );
  expect(opened).toEqual(["original-dm"]);
});

it("rejects saved Bestie routes targeting a non-DM or unknown channel", async () => {
  const h = await bestieFixture(native.invoke, {
    discovery: ({ viewer, authority }) => [
      metadata(authority, "general", "General", undefined, [["t", "stream"]]),
      roster(authority, "general", [viewer]),
    ],
  });
  await chooseDefaultAgent(h.session(), h.session().scope, h.agent);
  const Page = h.pages.snapshot()[0]?.component;
  if (!Page) throw new Error("Missing Bestie compatibility page");
  const target = {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
    route: {
      version: 1,
      params: {
        channelId: "general",
        detail: "profile://example",
      },
    },
  } as const;
  const controller = createNavigationController(createMemoryHistory(target));
  cleanups.push(controller.dispose);
  render(<Page navigation={pageNavigationFor(controller)} />);
  await waitFor(() =>
    expect(controller.navigation.snapshot()).toMatchObject({
      status: "failed",
      reason: "invalid-target",
      entry: { target },
    }),
  );
  expect(
    screen.getByRole("heading", { name: "This conversation isn’t available" }),
  ).toBeVisible();
});

it("fails malformed saved detail addresses visibly instead of rendering a blank page", async () => {
  const h = await bestieFixture(native.invoke);
  await chooseDefaultAgent(h.session(), h.session().scope, h.agent);
  const Page = h.pages.snapshot()[0]?.component;
  if (!Page) throw new Error("Missing Bestie compatibility page");
  const target = {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
    route: {
      version: 1,
      params: {
        channelId: "original-dm",
        detail: "profile://with space",
      },
    },
  } as const;
  const controller = createNavigationController(createMemoryHistory(target));
  cleanups.push(controller.dispose);
  render(<Page navigation={pageNavigationFor(controller)} />);
  await waitFor(() =>
    expect(controller.navigation.snapshot()).toMatchObject({
      status: "failed",
      reason: "invalid-target",
    }),
  );
  expect(
    screen.getByRole("heading", { name: "This link isn’t available" }),
  ).toBeVisible();
});

it("preserves Settings over delayed routed resolution and resumes when Settings closes", async () => {
  const ctx = new Context();
  cleanups.push(() => ctx.fiber.dispose());
  const host = provideNavigation(ctx);
  host.attach();
  const rosterReady = deferred<readonly RelayEvent[]>();
  let seeded: readonly RelayEvent[] = [];
  const h = await bestieFixture(native.invoke, {
    navigation: host.navigation,
    discovery: ({ viewer, authority, agent }) => {
      seeded = [
        metadata(authority, "original-dm", "Pollen", undefined, [["t", "dm"]]),
        roster(authority, "original-dm", [viewer, agent]),
      ];
      return rosterReady.promise;
    },
  });
  await chooseDefaultAgent(h.session(), h.session().scope, h.agent);
  const Page = h.pages.snapshot()[0]?.component;
  if (!Page) throw new Error("Missing Bestie compatibility page");
  const routedTarget = {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
    route: {
      version: 1,
      params: {
        channelId: "original-dm",
        inline: "b".repeat(64),
      },
    },
  } as const;
  void host.navigation.open(routedTarget);
  const attempt = host.navigation.snapshot().attempt;
  const presentation = host.request(
    attempt,
    { valid: () => true, subscribe: () => () => {} },
    true,
  );
  render(<Page navigation={presentation.request} />);
  const settings = {
    version: 1,
    kind: "settings",
    section: "appearance",
  } as const;
  act(() => {
    void host.navigation.open(settings);
  });
  expect(host.navigation.snapshot().entry.target).toEqual(settings);
  await act(async () => rosterReady.resolve(seeded));
  await waitFor(() => expect(h.session().channels.list().status).toBe("ready"));
  // Settings stays open instead of being dismissed by a fallback navigator.open().
  expect(host.navigation.snapshot().entry.target).toEqual(settings);
  act(() => {
    host.navigation.back();
  });
  await waitFor(() =>
    expect(host.navigation.snapshot().entry.id).toBe(attempt.entry.id),
  );
  act(() => {
    expect(presentation.resume(host.navigation.snapshot().attempt)).toBe(true);
  });
  expect(host.navigation.snapshot().entry.target).toEqual({
    version: 1,
    kind: "conversation",
    scope: { viewer: h.viewer, communityOrigin: COMMUNITY },
    channelId: "original-dm",
    inline: "b".repeat(64),
  });
});

it("keeps an unverified content address in the chooser for a new account", async () => {
  const h = await bestieFixture(native.invoke);
  const Page = h.pages.snapshot()[0]?.component;
  if (!Page) throw new Error("Missing Bestie compatibility page");
  const target = {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
    route: {
      version: 1,
      params: { channelId: "original-dm", inline: "b".repeat(64) },
    },
  } as const;
  const controller = createNavigationController(createMemoryHistory(target));
  cleanups.push(controller.dispose);
  render(<Page navigation={pageNavigationFor(controller)} />);
  expect(
    await screen.findByRole("button", { name: "Create an agent" }),
  ).toBeVisible();
  expect(controller.navigation.snapshot().entry.target).toEqual(target);
});
