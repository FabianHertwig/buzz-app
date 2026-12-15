// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerDOMFixture } from "../../features/messages/composer-testing";
import { communityDestination } from "../../features/communities/destination";
import { deferred } from "../builderlab/test-helpers";
import type { Agent } from "../../features/agents/service";
import {
  chooseDefaultAgent,
  clearDefaultAgent,
} from "../../features/solo/default-agent";
import { relayPartition } from "../../features/relay/partition";
import { signed } from "../../features/relay/testing";
import { welcomedChat } from "./chat";
import { readView } from "../../shared/view-state";
import * as stable from "../../../tests/fixtures/stable-v1.0.14-unfinished/unfinished";
import * as stableRegistration from "../../../tests/fixtures/stable-v1.0.14-registration/registration";
import { localStore, UNFINISHED_KEY } from "../../features/agents/store";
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

it("lets a first agent finished in Agents under a replacement key ask for its greeting and follow its provider's name", async () => {
  const lost = "a1".repeat(32);
  const replacement = "b2".repeat(32);
  let made = lost;
  let attests = 0;
  const h = await bestieFixture(native.invoke, {
    builderlab: (path) =>
      path === "register-agent"
        ? { status: 1, agent_id: `id-${made}`, agent_pubkey: made }
        : path === "attest-agent"
          ? { status: attests++ ? 1 : 99 }
          : path === "update-agent"
            ? {}
            : undefined,
  });
  // The desktop app authorizes the agent with the owner's native key.
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const type = h.agents.types().find((item) => item.remote);
  if (!type) throw new Error("Missing Builderlab type");
  await expect(
    h.agents.create({
      type: type.key,
      name: "My agent",
      firstAgent: true,
      config: {
        instructions: "",
        modelId: "model-a",
        reasoningEffort: "low",
        subject: "owner",
      },
    }),
  ).rejects.toThrow("not confirmed");
  const scope = relayPartition(COMMUNITY, h.viewer);
  const receipt = (agent: string) =>
    readView(scope, `bestie-first-agent.v1:${agent}`, null);
  expect(receipt(lost)).toBeNull();
  made = replacement;
  expect((await h.agents.finish(lost)).pubkey).toBe(replacement);
  expect(receipt(replacement)).toEqual({ channel: null });
});

describe("a first agent's creation retried after Stable rewrote its setup", () => {
  const firstKey = "a1".repeat(32);
  const ordinaryKey = "c3".repeat(32);
  const registered: { key: string; first: boolean }[] = [];
  const provider =
    (attested: () => boolean, configured = () => true) =>
    (path: string, body: unknown) => {
      const request = body as {
        idempotency_key?: string;
        first_agent?: boolean;
      };
      if (path === "register-agent") {
        registered.push({
          key: request.idempotency_key ?? "",
          first: !!request.first_agent,
        });
        const made = request.first_agent ? firstKey : ordinaryKey;
        return { status: 1, agent_id: `id-${made}`, agent_pubkey: made };
      }
      if (path === "attest-agent") return { status: attested() ? 1 : 99 };
      if (path === "update-agent") return configured() ? {} : undefined;
      return undefined;
    };
  const create = (
    h: Awaited<ReturnType<typeof bestieFixture>>,
    firstAgent: boolean,
  ) => {
    const type = h.agents.types().find((item) => item.remote);
    if (!type) throw new Error("Missing Builderlab type");
    return h.agents.create({
      type: type.key,
      name: "My agent",
      ...(firstAgent ? { firstAgent: true as const } : {}),
      config: {
        instructions: "",
        modelId: "model-a",
        reasoningEffort: "low",
        subject: "owner",
      },
    });
  };
  /** Leaves an ordinary and a first agent's setup of one name unfinished,
   * then restarts after Stable rewrote them. */
  const restartAfterStable = async () => {
    registered.length = 0;
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const before = await bestieFixture(native.invoke, {
      builderlab: provider(() => false),
    });
    await expect(create(before, false)).rejects.toThrow("not confirmed");
    await expect(create(before, true)).rejects.toThrow("not confirmed");
    for (const dispose of cleanups.splice(0).reverse()) await dispose();
    const store = localStore();
    await stable.writeUnfinished(store, stable.readUnfinished(store));
    expect(stable.readUnfinished(store)).toEqual([
      expect.objectContaining({ pubkey: ordinaryKey }),
      expect.objectContaining({ pubkey: firstKey }),
    ]);
    expect(store.get(UNFINISHED_KEY)).not.toContain("firstAgent");
    const firstRequest = registered.find((entry) => entry.first)?.key;
    registered.length = 0;
    const after = await bestieFixture(native.invoke, {
      builderlab: provider(() => true),
      identity: before.identity,
    });
    return { after, store, firstRequest };
  };

  it("replays the original request and resumes the original agent, keeping the ordinary setup", async () => {
    const { after, store, firstRequest } = await restartAfterStable();
    expect((await create(after, true)).pubkey).toBe(firstKey);
    expect(registered).toEqual([{ key: firstRequest, first: true }]);
    const scope = relayPartition(COMMUNITY, after.viewer);
    expect(readView(scope, `bestie-first-agent.v1:${firstKey}`, null)).toEqual({
      channel: null,
    });
    expect(stable.readUnfinished(store)).toEqual([
      expect.objectContaining({ pubkey: ordinaryKey }),
    ]);
  });

  it("saves the greeting of a first agent attested before Stable rewrote its setup", async () => {
    registered.length = 0;
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const before = await bestieFixture(native.invoke, {
      builderlab: provider(
        () => true,
        () => false,
      ),
    });
    await expect(create(before, true)).rejects.toThrow();
    for (const dispose of cleanups.splice(0).reverse()) await dispose();
    const store = localStore();
    await stable.writeUnfinished(store, stable.readUnfinished(store));
    expect(store.get(UNFINISHED_KEY)).not.toContain("firstAgent");
    registered.length = 0;
    const after = await bestieFixture(native.invoke, {
      builderlab: provider(() => true),
      identity: before.identity,
    });
    expect((await after.agents.finish(firstKey)).pubkey).toBe(firstKey);
    expect(registered).toEqual([]);
    const scope = relayPartition(COMMUNITY, after.viewer);
    expect(readView(scope, `bestie-first-agent.v1:${firstKey}`, null)).toEqual({
      channel: null,
    });
  });

  it("saves the greeting of a first agent Stable recovered, past the replay window, without registering", async () => {
    registered.length = 0;
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    let lost = true;
    const answer = provider(() => false);
    const before = await bestieFixture(native.invoke, {
      builderlab: (path, body) => {
        // The provider makes the agent, but its answer is lost.
        const made = answer(path, body);
        const first = (body as { first_agent?: boolean } | undefined)
          ?.first_agent;
        return path === "register-agent" && first && lost ? undefined : made;
      },
    });
    await expect(create(before, false)).rejects.toThrow("not confirmed");
    await expect(create(before, true)).rejects.toThrow();
    lost = false;
    const firstRequest = registered.find((entry) => entry.first)?.key;
    const type = before.agents.types().find((item) => item.remote)?.key;
    for (const dispose of cleanups.splice(0).reverse()) await dispose();
    // Stable replays the copy Beta mirrored for it, and records its agent and
    // setup as an ordinary one's.
    const slot = Object.keys(localStorage).find(
      (key) =>
        key.startsWith("buzz.builderlab.registration.v1:") &&
        !key.includes("first-agent"),
    );
    if (!slot) throw new Error("Missing mirrored request");
    const [target, subject] = JSON.parse(
      slot.slice("buzz.builderlab.registration.v1:".length),
    );
    const intent = stableRegistration.registrationIntent(
      target,
      subject,
      "My agent",
    );
    expect(intent.key).toBe(firstRequest);
    localStorage.setItem(
      `buzz.builderlab.adapter-identity.v1:${firstKey}`,
      JSON.stringify({
        target,
        subject,
        id: `id-${firstKey}`,
        registration: intent,
      }),
    );
    const store = localStore();
    await stable.writeUnfinished(store, [
      ...stable.readUnfinished(store),
      {
        pubkey: firstKey,
        type: type ?? "",
        name: "My agent",
        relay: COMMUNITY,
        owner: before.viewer,
      },
    ]);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7 * 86_400_000);
    registered.length = 0;
    const after = await bestieFixture(native.invoke, {
      builderlab: provider(() => true),
      identity: before.identity,
    });
    expect((await after.agents.finish(firstKey)).pubkey).toBe(firstKey);
    expect(registered).toEqual([]);
    const scope = relayPartition(COMMUNITY, after.viewer);
    expect(readView(scope, `bestie-first-agent.v1:${firstKey}`, null)).toEqual({
      channel: null,
    });
    expect(stable.readUnfinished(store)).toEqual([
      expect.objectContaining({ pubkey: ordinaryKey, name: "My agent" }),
    ]);
    expect(after.agents.find(ordinaryKey)?.unfinished).toBe(true);
  });

  it("sends no fresh registration once the original request is too old to replay, and Finish setup attests the original agent", async () => {
    const { after, store } = await restartAfterStable();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7 * 86_400_000);
    await expect(create(after, true)).rejects.toThrow(
      "cannot be retried safely",
    );
    expect((await after.agents.finish(firstKey)).pubkey).toBe(firstKey);
    expect(registered).toEqual([]);
    const scope = relayPartition(COMMUNITY, after.viewer);
    expect(readView(scope, `bestie-first-agent.v1:${firstKey}`, null)).toEqual({
      channel: null,
    });
    expect(stable.readUnfinished(store)).toEqual([
      expect.objectContaining({ pubkey: ordinaryKey }),
    ]);
  });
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

describe("an eligible owner's first join", () => {
  const made = "a1".repeat(32);
  const welcomed = "d4".repeat(32);
  const solo = "55555555-5555-4555-8555-555555555555";
  const bestiePage = {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
  };
  const messagesPage = {
    version: 1,
    kind: "page",
    pluginId: "buzz.channels",
    pageId: "channels",
  } as const;
  const shown = (h: Awaited<ReturnType<typeof bestieFixture>>) =>
    h.shownTarget();
  /** A signed-in Builderlab account that just joined a community with no
   * agent and no saved Bestie. The provider keeps the owner's first agent,
   * `greeted` when another device already set it up and greeted in its Solo,
   * and records the first Solo its greeting starts in. */
  const joined = async ({
    signedIn = false,
    newCustomer = true,
    greeted,
    seed,
  }: {
    signedIn?: boolean;
    /** The provider's first-join answer, which a promise delays. */
    newCustomer?: boolean | Promise<boolean>;
    greeted?: { agent: string; solo: string };
    seed?: NonNullable<Parameters<typeof bestieFixture>[1]>["seed"];
  } = {}) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    const written: (string | null)[] = [];
    let first = greeted?.agent;
    let greetedIn = greeted?.solo;
    const h = await bestieFixture(native.invoke, {
      signedIn,
      localInventory: true,
      ...(seed ? { seed } : {}),
      mainAgent: {
        read: async () => undefined,
        write: async (agent) => void written.push(agent),
      },
      builderlab: (path, body) => {
        const request = body as Record<string, unknown>;
        sent.push({ path, body: request });
        const registered = sent.some((s) => s.path === "register-agent");
        if (path === "register-agent") {
          if (first && first !== made)
            return { status: 7, agent_pubkey: first };
          first = made;
          return { status: 1, agent_id: `id-${made}`, agent_pubkey: made };
        }
        if (path === "attest-agent") return { status: 1 };
        if (path === "update-agent") return {};
        if (path === "claim-first-join")
          return Promise.resolve(newCustomer).then((eligible) =>
            eligible ? { eligible: true } : {},
          );
        if (path === "start-first-greeting") {
          if (request.agent_pubkey !== first)
            return { status: 3, agent_pubkey: first };
          if (!greetedIn && typeof request.solo_id === "string")
            greetedIn = request.solo_id;
          return greetedIn
            ? { status: 1, agent_pubkey: first, solo_id: greetedIn }
            : { status: 4, agent_pubkey: first };
        }
        if (path === "list-agents")
          return {
            status: 1,
            agents: [
              ...(registered && first === made
                ? [
                    {
                      agent_id: `id-${made}`,
                      agent_name: "Your agent",
                      agent_pubkey: made,
                      status: 2,
                    },
                  ]
                : []),
              ...(greeted
                ? [
                    {
                      agent_id: "id-welcomed",
                      agent_name: "Your agent",
                      agent_pubkey: welcomed,
                      status: 2,
                    },
                  ]
                : []),
            ],
          };
        if (path === "get-model-catalog")
          return {
            models: [
              {
                id: "model-a",
                display_name: "Model A",
                supported_reasoning_efforts: ["low", "high"],
              },
            ],
            recommended_selection: {
              model_id: "model-a",
              reasoning_effort: "high",
            },
          };
        return undefined;
      },
    });
    // The shell opens Messages on the joined community before any plugin
    // hears of it.
    void h.navigate(messagesPage);
    if (!signedIn) await h.signIn();
    return {
      h,
      written,
      sent: (path: string) => sent.filter((s) => s.path === path),
      /** The Solo the provider greeted the owner in. */
      greetedIn: () => greetedIn,
      /** The Solos this device asked the relay to create. */
      created: () =>
        h
          .published()
          .filter((event) => event.kind === 9007)
          .map((event) => event.tags.find(([tag]) => tag === "h")?.[1]),
    };
  };
  /** Renders the page the navigation shows, as the app's shell does. */
  const renderShown = (h: Awaited<ReturnType<typeof bestieFixture>>) => {
    const Page = h.shownPage()?.component;
    if (!Page) throw new Error("No page is shown");
    return render(<Page />);
  };

  it("opens their first hosted agent's Solo with no clicks, greeted there once", async () => {
    const { h, sent, written, created, greetedIn } = await joined();
    // Joining lands elsewhere; the navigation alone opens Bestie.
    await vi.waitFor(() =>
      expect(h.navigation).toHaveBeenCalledExactlyOnceWith(bestiePage),
    );
    renderShown(h);
    expect(
      await screen.findByRole(
        "textbox",
        { name: "Message your agent" },
        {
          timeout: 8_000,
        },
      ),
    ).toBeVisible();
    expect(sent("register-agent")).toEqual([
      {
        path: "register-agent",
        body: expect.objectContaining({
          agent_name: "Your agent",
          first_agent: true,
          community_url: "wss://community.example",
        }),
      },
    ]);
    // Its onboarding comes from the provider's greeting, not its instructions.
    expect(JSON.stringify(sent("update-agent"))).not.toContain("onboarding");
    expect(JSON.stringify(sent("update-agent"))).toContain("model-a");
    // The saved agent, the Solo on screen and the Solo the provider greets
    // in are one and the same.
    expect(written).toEqual([made]);
    const greeted = greetedIn();
    expect(created()).toEqual([greeted]);
    expect(sent("start-first-greeting").map((s) => s.body)).toEqual([
      { agent_pubkey: made, community_url: "wss://community.example" },
      {
        agent_pubkey: made,
        community_url: "wss://community.example",
        solo_id: greeted,
      },
    ]);
    expect(welcomedChat(relayPartition(COMMUNITY, h.viewer), made)).toBe(
      greeted,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  }, 15_000);

  it("opens the first agent another device set up, in the Solo it greeted in, making no other", async () => {
    const { h, sent, written, created } = await joined({
      greeted: { agent: welcomed, solo },
      // The other device listed its agent and made the Solo.
      seed: (owner) => [
        signed(owner, {
          kind: 30177,
          content: JSON.stringify({ name: "Your agent" }),
          tags: [
            ["d", welcomed],
            ["runtime", "block.builderlab/builderlab"],
          ],
        }),
        signed(owner, {
          kind: 9007,
          content: "",
          tags: [
            ["h", solo],
            ["name", "Getting started"],
            ["visibility", "private"],
            ["channel_type", "stream"],
            ["t", "buzz.solo"],
            ["p", welcomed],
          ],
        }),
      ],
    });
    await vi.waitFor(() =>
      expect(h.navigation).toHaveBeenCalledExactlyOnceWith(bestiePage),
    );
    renderShown(h);
    expect(
      await screen.findByRole(
        "textbox",
        { name: "Message your agent" },
        {
          timeout: 8_000,
        },
      ),
    ).toBeVisible();
    expect(written).toEqual([welcomed]);
    expect(welcomedChat(relayPartition(COMMUNITY, h.viewer), welcomed)).toBe(
      solo,
    );
    // The provider names the agent it holds as their first, which opens in
    // the Solo it greeted in.
    expect(sent("register-agent")).toEqual([]);
    expect(
      sent("start-first-greeting").every(
        (s) => s.body.agent_pubkey === welcomed,
      ),
    ).toBe(true);
    expect(created()).toEqual([]);
  }, 15_000);

  it("replaces Messages with the agent's Solo when a late answer finds the join untouched", async () => {
    const answer = deferred<boolean>();
    const { h, sent, written, created, greetedIn } = await joined({
      newCustomer: answer.promise,
    });
    await vi.waitFor(() => expect(sent("claim-first-join")).toHaveLength(1));
    // Messages settles on its default conversation within the same visit.
    const general = {
      version: 1,
      kind: "conversation",
      scope: {
        viewer: h.viewer,
        communityOrigin: communityDestination(COMMUNITY).url,
      },
      channelId: "66666666-6666-4666-8666-666666666666",
    } as const;
    expect(h.resolveShown(general)).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(shown(h)).toMatchObject(general);
    await act(async () => answer.resolve(true));
    await vi.waitFor(() => expect(shown(h)).toMatchObject(bestiePage));
    renderShown(h);
    expect(
      await screen.findByRole(
        "textbox",
        { name: "Message your agent" },
        { timeout: 8_000 },
      ),
    ).toBeVisible();
    expect(written).toEqual([made]);
    expect(created()).toEqual([greetedIn()]);
    expect(welcomedChat(relayPartition(COMMUNITY, h.viewer), made)).toBe(
      greetedIn(),
    );
  }, 15_000);

  it("keeps the page the owner opened while the answer was late, and sets nothing up", async () => {
    const answer = deferred<boolean>();
    const { h, sent, written } = await joined({ newCustomer: answer.promise });
    await vi.waitFor(() => expect(sent("claim-first-join")).toHaveLength(1));
    const chosen = {
      version: 1,
      kind: "settings",
      section: "appearance",
    } as const;
    void h.navigate(chosen);
    await act(async () => answer.resolve(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(shown(h)).toMatchObject(chosen);
    expect(h.navigation).not.toHaveBeenCalled();
    expect(sent("register-agent")).toEqual([]);
    expect(written).toEqual([]);
  });

  it("opens Bestie for an owner already signed in when the plugins start", async () => {
    const { h } = await joined({ signedIn: true });
    await vi.waitFor(() =>
      expect(h.navigation).toHaveBeenCalledExactlyOnceWith(bestiePage),
    );
  });

  it("leaves a returning customer where they joined, and their own creation still works", async () => {
    const { h, sent } = await joined({ newCustomer: false });
    await vi.waitFor(() => expect(sent("claim-first-join")).toHaveLength(1));
    renderPage(h);
    // The chooser asks the provider too, and its no leaves first setup manual.
    const create = await screen.findByRole("button", {
      name: "Create an agent",
    });
    expect(sent("claim-first-join")).toHaveLength(2);
    expect(h.navigation).not.toHaveBeenCalled();
    expect(sent("register-agent")).toEqual([]);
    await userEvent.setup().click(create);
    expect(screen.getByRole("dialog", { name: "Create agent" })).toBeVisible();
  });
});
