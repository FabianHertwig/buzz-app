// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { EventTemplate } from "nostr-tools";
import { App } from "./App";
import { createServices, type AppServices } from "./services";
import type { ReadFilter, RelayEvent } from "../features/relay/events";
import { deferred } from "../bundled/builderlab/test-helpers";
import {
  answer,
  bounds,
  createdChannel,
  keypair,
  nativeSignatureChecks,
  profile,
  signed,
} from "../features/relay/testing";

// The app as it ships: an owner signed in to Builderlab joins a community,
// the shell opens Messages, and the hosted provider confirms the join as a
// new customer's first.
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
  Channel: class {
    id = 1;
    onmessage = () => {};
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
}));
vi.mock("../bundled", async () => ({
  bundledPlugins: [
    {
      manifest: { id: "buzz.channels", name: "Channels", apiVersion: 1 },
      module: await import("../bundled/channels"),
    },
    {
      manifest: (await import("../bundled/builderlab/manifest.json")).default,
      module: await import("../bundled/builderlab"),
    },
    {
      manifest: (await import("../bundled/bestie/manifest.json")).default,
      module: await import("../bundled/bestie"),
    },
  ],
}));
// jsdom has no IndexedDB.
vi.mock("../features/relay/outbox-storage", () => ({
  browserOutboxStorage: () => ({ load: () => [], save: () => {} }),
}));

const member = keypair();
const relayA = "https://relay-a.example";
const relayB = "https://relay-b.example";
const selves: Record<string, ReturnType<typeof keypair>> = {
  [relayA]: keypair(),
  [relayB]: keypair(),
};
/** What each community holds. */
let stored: Record<string, RelayEvent[]>;
/** Every provider call, in order. */
let provider: Array<{ path: string; body: unknown }>;
/** The provider's first-join answer. */
let eligible: Promise<boolean>;
let services: AppServices | undefined;
const made = "a1".repeat(32);
const solo = "55555555-5555-4555-8555-555555555555";
let queued: Record<string, unknown> | undefined;

const signedIn = {
  status: "signed-in",
  authority: {
    id: "builderlab",
    identityOrigin: "https://builderlab.example",
    apiBasePath: "/api/goose/",
    signIn: "on-demand",
    organization: null,
    communityHosts: ["relay-a.example", "relay-b.example"],
  },
  revision: "owner:1",
  email: "owner@example.com",
  failure: null,
  expiresAt: null,
  expiring: false,
  cleanup: false,
};

const catalogPlugin = (id: string, name: string) => ({
  manifest: { id, name, apiVersion: 1 },
  source: "bundled",
  revision: "bundled",
  enabled: true,
  previous: null,
  reloadable: false,
  error: null,
});

beforeEach(() => {
  stored = { [relayA]: [], [relayB]: [] };
  provider = [];
  queued = undefined;
  eligible = Promise.resolve(true);
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.stubEnv("VITE_BUZZ_LIVE", "0");
  vi.stubEnv("VITE_BUZZ_FEDERATED_IDENTITY", "1");
  vi.stubEnv("VITE_BUZZ_OPEN_RELAY", "");
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  vi.mocked(isTauri).mockReturnValue(true);
  localStorage.setItem(
    "buzzodz.plugins.v1",
    JSON.stringify({
      version: 3,
      enabled: { "buzz.bestie": true, "block.builderlab": true },
    }),
  );
  localStorage.setItem(
    `buzz-client.v1:${member.pubkey}`,
    JSON.stringify({
      profile: { name: "Ada", picture: "", about: "" },
      memberships: [{ id: relayA, name: "relay-a.example" }],
      selected: relayA,
    }),
  );
  stored[relayA]?.push(profile(member, { name: "Ada", picture: "" }));
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "identity_restore") return member.pubkey;
    if (command === "identity_legacy_available") return false;
    if (command === "get_os_idle_seconds") return 0;
    if (command === "deep_link_take") return [];
    if (command === "deep_link_watch") return null;
    if (command === "relay_sign")
      return signed(member, (args as { event: EventTemplate }).event);
    if (command === "relay_http") return relayAnswer(args);
    if (command === "relay_verify_signatures")
      return nativeSignatureChecks(args);
    if (
      command === "federated_identity_snapshot" ||
      command === "federated_identity_servers"
    )
      return command === "federated_identity_servers" ? [signedIn] : signedIn;
    if (
      command === "federated_identity_register" ||
      command === "federated_identity_unregister"
    )
      return;
    if (command === "federated_identity_request")
      return providerAnswer(
        (args as { request: { path: string; body?: string } }).request,
      );
    if (command === "app_agent_list") return [];
    // Sidebar records, such as the saved main agent, in plain JSON.
    if (command === "relay_sign_sidebar") {
      const { coordinate, payload, createdAt } = args as {
        coordinate: string;
        payload: unknown;
        createdAt: number;
      };
      return signed(member, {
        kind: 30078,
        created_at: createdAt,
        tags: [
          ["d", coordinate],
          ["t", coordinate],
        ],
        content: JSON.stringify(payload),
      });
    }
    if (command === "relay_decode_sidebar")
      return Object.fromEntries(
        (args as { events: RelayEvent[] }).events.map((event) => [
          event.tags.find(([tag]) => tag === "d")?.[1],
          JSON.parse(event.content),
        ]),
      );
    if (command === "relay_agent_library")
      return { definitions: [], identities: [] };
    if (command === "identity_prepare_remote_agent_authorization")
      return ["auth", member.pubkey, "", "f".repeat(128)];
    if (command === "keep_awake_set" || command === "legacy_communities")
      return command === "legacy_communities" ? [] : undefined;
    if (command === "plugin_catalog")
      return {
        status: "ready",
        externalPluginsPaused: false,
        catalog: {
          profile: "fixture",
          location: "fixture",
          plugins: [
            catalogPlugin("buzz.channels", "Channels"),
            catalogPlugin("block.builderlab", "Builderlab"),
            catalogPlugin("buzz.bestie", "Bestie"),
          ],
        },
      };
    throw new Error(`Fixture native capability unavailable: ${command}`);
  });
});
afterEach(async () => {
  cleanup();
  await services?.dispose();
  services = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const http = (status: number, value?: unknown) => ({
  status,
  headers: {},
  body: value === undefined ? "" : JSON.stringify(value),
});

function relayAnswer(args: unknown) {
  const request = args as {
    community: string;
    path: string;
    body: string | null;
  };
  const body: unknown = request.body === null ? null : JSON.parse(request.body);
  const events = stored[request.community];
  const self = selves[request.community];
  if (!events || !self) return http(404);
  if (request.path === "/")
    return http(200, {
      name: "Buzz Relay",
      self: self.pubkey,
      supported_nips: [29],
      supported_extensions: ["nip-cl"],
    });
  if (request.path === "/api/join-policy") return http(404);
  if (request.path === "/api/invites/accept-policy")
    return http(200, { receipt: "policy-receipt" });
  if (request.path === "/api/invites/claim")
    return http(200, { status: "joined" });
  if (request.path === "/query") {
    const filters = body as ReadFilter[];
    const history = filters.find((filter) => filter.top_level);
    const channel = history?.["#h"]?.[0];
    if (history && channel)
      return http(200, [
        ...answer(events, [{ kinds: [9], "#h": [channel], limit: 50 }]),
        bounds(self, channel, "head", { has_more: false, next_cursor: null }),
      ]);
    return http(200, answer(events, filters));
  }
  if (request.path === "/events") {
    const event = body as RelayEvent;
    events.push(event);
    if (event.kind === 9007) events.push(...createdChannel(self, event));
    return http(200, { accepted: true, event_id: event.id });
  }
  return http(404);
}

async function providerAnswer(request: { path: string; body?: string }) {
  const body = request.body ? JSON.parse(request.body) : null;
  const path = request.path.split("/").at(-1) ?? "";
  provider.push({ path, body });
  if (path === "me")
    return http(200, {
      subject: "owner",
      email: "owner@example.com",
      capabilities: { can_use_remote_agents: true },
    });
  if (path === "current")
    return http(200, { identity: { pubkey_hex: member.pubkey } });
  const registered = provider.some((p) => p.path === "register-agent");
  if (path === "list-agents")
    return http(200, {
      status: 1,
      agents: registered
        ? [
            {
              agent_id: `id-${made}`,
              agent_name: "Your agent",
              agent_pubkey: made,
              status: 2,
            },
          ]
        : [],
    });
  // Only the community this customer joined first is theirs to be set up in.
  if (path === "claim-first-join")
    return http(
      200,
      body?.community_url === "wss://relay-b.example" && (await eligible)
        ? { eligible: true }
        : {},
    );
  if (path === "register-agent")
    return http(200, { status: 1, agent_id: `id-${made}`, agent_pubkey: made });
  if (path === "attest-agent") return http(200, { status: 1 });
  if (path === "update-agent") return http(200, {});
  if (path === "reserve-owner-solo")
    return http(200, { agent_pubkey: body?.agent_pubkey, solo_id: solo });
  if (path === "enqueue-owner-welcome") {
    queued = {
      state: "PENDING",
      agent_pubkey: body?.agent_pubkey,
      channel_id: body?.solo_id,
      solo_id: body?.solo_id,
    };
    return http(200, queued);
  }
  if (path === "get-owner-welcome") return http(200, queued ?? {});
  if (path === "get-model-catalog")
    return http(200, {
      models: [
        {
          id: "model-a",
          display_name: "Model A",
          supported_reasoning_efforts: ["low", "high"],
        },
      ],
      recommended_selection: { model_id: "model-a", reasoning_effort: "high" },
    });
  if (path === "list") return http(200, { communities: [] });
  return http(404);
}

const shown = (current: AppServices) =>
  current.navigation.snapshot().entry.target;
const messagesOnB = {
  kind: "page",
  pluginId: "buzz.channels",
  pageId: "channels",
  scope: { communityOrigin: relayB },
};
const asked = (path: string) => provider.filter((p) => p.path === path);
const published = (kind: number) =>
  (stored[relayB] ?? []).filter(
    (event) => event.kind === kind && event.pubkey === member.pubkey,
  );
const timelines = () =>
  [...document.querySelectorAll("[data-channel-timeline]")].map((element) =>
    element.getAttribute("data-channel-timeline"),
  );
const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });

/** Starts the app on relay-a, then joins relay-b through its dialog, which
 * lands on Messages there. */
async function joinB() {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  services = createServices();
  const current = services;
  render(<App services={current} />);
  await settle();
  act(() =>
    current.invites.open(
      { community: relayB, code: "", submitted: true },
      member.pubkey,
    ),
  );
  const joining = await screen.findByRole("dialog", {
    name: "Join a community",
  });
  await user.click(
    await within(joining).findByRole("button", {
      name: "Publish profile & open",
    }),
  );
  await waitFor(() => expect(shown(current)).toMatchObject(messagesOnB));
  // The provider is asked about relay-b only once it is the community in view.
  await waitFor(() =>
    expect(asked("claim-first-join").map((p) => p.body)).toContainEqual({
      community_url: "wss://relay-b.example",
    }),
  );
  return current;
}

it("replaces Messages with the first agent's reserved Solo when the late answer finds the join untouched", async () => {
  const answer = deferred<boolean>();
  eligible = answer.promise;
  const current = await joinB();
  await settle();
  expect(shown(current)).toMatchObject(messagesOnB);
  expect(asked("register-agent")).toEqual([]);
  await act(async () => answer.resolve(true));
  await waitFor(
    () =>
      expect(
        screen.getByRole("textbox", { name: "Message your agent" }),
      ).toBeVisible(),
    { timeout: 10_000 },
  );
  expect(shown(current)).toMatchObject({
    kind: "page",
    pluginId: "buzz.bestie",
    pageId: "bestie",
  });
  // The conversation on screen is the Solo the provider reserved and greets.
  expect(timelines()).toEqual([solo]);
  expect(asked("reserve-owner-solo").map((p) => p.body)).toEqual([
    { agent_pubkey: made, community_url: "wss://relay-b.example" },
  ]);
  expect(asked("enqueue-owner-welcome").map((p) => p.body)).toEqual([
    expect.objectContaining({ agent_pubkey: made, solo_id: solo }),
  ]);
  expect(
    published(9007).map((event) => event.tags.find(([t]) => t === "h")?.[1]),
  ).toEqual([solo]);
  expect(
    published(30078)
      .filter((event) => event.tags.some(([, v]) => v === "main-agent"))
      .map((event) => JSON.parse(event.content).agent),
  ).toEqual([made]);
  expect(asked("register-agent")).toHaveLength(1);
  expect(screen.queryByText("Select a channel to read it.")).toBeNull();
}, 20_000);

it("keeps the page the owner opened while the answer was late, and sets nothing up", async () => {
  const answer = deferred<boolean>();
  eligible = answer.promise;
  const current = await joinB();
  const appearance = {
    version: 1,
    kind: "settings",
    section: "appearance",
  } as const;
  await act(async () => {
    void current.navigation.open(appearance);
  });
  await act(async () => answer.resolve(true));
  await settle();
  expect(shown(current)).toMatchObject(appearance);
  expect(asked("register-agent")).toEqual([]);
  expect(published(9007)).toEqual([]);
  expect(timelines()).toEqual([]);
}, 20_000);

it("leaves a returning customer on Messages", async () => {
  eligible = Promise.resolve(false);
  const current = await joinB();
  await settle();
  expect(shown(current)).toMatchObject(messagesOnB);
  expect(asked("register-agent")).toEqual([]);
  expect(published(9007)).toEqual([]);
}, 20_000);
