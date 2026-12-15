// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composerDOMFixture } from "../../features/messages/composer-testing";
import { deferred } from "../builderlab/test-helpers";
import type { Agent } from "../../features/agents/service";
import {
  chooseDefaultAgent,
  clearDefaultAgent,
} from "../../features/solo/default-agent";
import { relayPartition } from "../../features/relay/partition";
import { readView } from "../../shared/view-state";
import * as stable from "../../../tests/fixtures/stable-v1.0.14-unfinished/unfinished";
import * as stableRegistration from "../../../tests/fixtures/stable-v1.0.14-registration/registration";
import { localStore, UNFINISHED_KEY } from "../../features/agents/store";
import { providerNamed } from "../../features/agents/provider-name";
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
          : path === "update-agent" || path === "get-owner-welcome"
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
  expect(providerNamed(scope)).toEqual([replacement]);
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
      if (path === "get-owner-welcome") return {};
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
  /** A signed-in Builderlab account that joined with no agent and no saved
   * Bestie, whose provider answers `claim` for the owner's welcome. */
  const joined = async (
    claim: Record<string, unknown> = {},
    { signedIn = false, newCustomer = true } = {},
  ) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const sent: { path: string; body: Record<string, unknown> }[] = [];
    const h = await bestieFixture(native.invoke, {
      signedIn,
      mainAgent: { read: async () => undefined, write: async () => {} },
      builderlab: (path, body) => {
        sent.push({ path, body: body as Record<string, unknown> });
        if (path === "register-agent")
          return { status: 1, agent_id: `id-${made}`, agent_pubkey: made };
        if (path === "attest-agent") return { status: 1 };
        if (path === "update-agent") return {};
        if (path === "get-owner-welcome") return claim;
        if (path === "claim-first-join")
          return newCustomer ? { eligible: true } : {};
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
    if (!signedIn) await h.signIn();
    return { h, sent: (path: string) => sent.filter((s) => s.path === path) };
  };
  const bestiePage = {
    version: 1,
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
  };

  it("opens Bestie and creates their first hosted agent with no clicks", async () => {
    const { h, sent } = await joined();
    // Joining lands elsewhere; nothing is rendered or clicked.
    await vi.waitFor(() =>
      expect(h.navigation).toHaveBeenCalledExactlyOnceWith(bestiePage),
    );
    renderPage(h);
    await vi.waitFor(() => expect(sent("update-agent")).not.toHaveLength(0), {
      timeout: 5_000,
    });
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
    expect(JSON.stringify(sent("update-agent"))).toContain(
      "buzz:bestie/onboarding",
    );
    expect(JSON.stringify(sent("update-agent"))).toContain("model-a");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  }, 10_000);

  it("creates nothing when the provider already holds the owner's first agent", async () => {
    const { h, sent } = await joined({
      agent_pubkey: welcomed,
      channel_id: "dm-1",
      state: "pending",
    });
    await vi.waitFor(() =>
      expect(h.navigation).toHaveBeenCalledExactlyOnceWith(bestiePage),
    );
    renderPage(h);
    await vi.waitFor(() =>
      expect(sent("get-owner-welcome")).not.toHaveLength(0),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(sent("register-agent")).toEqual([]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
  it("opens Bestie for an owner already signed in when the plugins start", async () => {
    const { h } = await joined({}, { signedIn: true });
    await vi.waitFor(() =>
      expect(h.navigation).toHaveBeenCalledExactlyOnceWith(bestiePage),
    );
  });
  it("leaves a returning customer where they joined, and their own creation still works", async () => {
    const { h, sent } = await joined({}, { newCustomer: false });
    await vi.waitFor(() => expect(sent("claim-first-join")).toHaveLength(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(h.navigation).not.toHaveBeenCalled();
    renderPage(h);
    const create = await screen.findByRole("button", {
      name: "Create an agent",
    });
    expect(sent("register-agent")).toEqual([]);
    await userEvent.setup().click(create);
    expect(screen.getByRole("dialog", { name: "Create agent" })).toBeVisible();
  });
});
