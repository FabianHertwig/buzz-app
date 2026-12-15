import { Context } from "@deepseek-ai/cordis";
import type { EventTemplate, VerifiedEvent as NostrEvent } from "nostr-tools";
import type { ReadFilter } from "../../features/relay/events";
import { vi, type Mock } from "vitest";
import {
  AgentsService,
  type AgentCommunities,
} from "../../features/agents/service";
import type { BrowserPlatform } from "../../features/browser/platform";
import { BrowserService } from "../../features/browser/service";
import type {
  ClientSnapshot,
  KnownCommunities,
} from "../../features/communities/service";
import { ConversationService } from "../../features/conversation/service";
import { DecisionsService } from "../../features/decisions/service";
import { federatedFixture } from "../../features/federated-identity/testing";
import { HostService } from "../../features/host/service";
import {
  createNavigationController,
  type Navigation,
} from "../../features/navigation/controller";
import {
  createMemoryHistory,
  homeTarget,
} from "../../features/navigation/history";
import type { OpenTarget } from "../../features/navigation/targets";
import { PagesService } from "../../features/pages/service";
import { PanelsService } from "../../features/panels/service";
import { relayPartition } from "../../features/relay/partition";
import type { RelaySnapshot } from "../../features/relay/service";
import { createRelaySession } from "../../features/relay/session";
import { createLocalAgents } from "../../features/agents/local";
import {
  bounds,
  keypair,
  metadata,
  roster,
  signed,
} from "../../features/relay/testing";
import { SettingsCardsService } from "../../features/settings/service";
import { SpeechService } from "../../features/speech/service";
import { PluginRuntime } from "../../plugins/runtime";
import type { PluginInfo } from "../../plugins/types";
import * as builderlab from "../builderlab/index";
import builderlabManifest from "../builderlab/manifest.json";
import { deferred } from "../builderlab/test-helpers";
import * as bestiePlugin from "./index";
import bestieManifest from "./manifest.json";

export const COMMUNITY = "https://community.example";
export const cleanups: (() => Promise<void> | void)[] = [];

/** Real Builderlab and Bestie plugins, Agents service, and relay session.
 * Only the native bridge and relay wire are simulated. `invoke` is the test
 * file's mocked Tauri invoke. */
export async function bestieFixture(
  invoke: Mock,
  options: {
    mainAgent?: {
      read(signal: AbortSignal): Promise<string | undefined>;
      write(agent: string | null, signal: AbortSignal): Promise<void>;
    };
    /** Answers Builderlab agent endpoints, such as `register-agent`, by name,
     * given the request's JSON body. */
    /** The provider's answer for `path`, or undefined for the default. */
    builderlab?: (path: string, body: unknown) => unknown;
    /** The owner's key, kept across a restart. */
    identity?: ReturnType<typeof keypair>;
    /** Signed in to Builderlab before the plugins start, as after signup. */
    signedIn?: boolean;
    /** Lists this device's agents in the relay session's inventory, as the
     * app does, so an agent made here becomes selectable. */
    localInventory?: boolean;
    /** What the community already holds, as another device published it. */
    seed?: (
      owner: ReturnType<typeof keypair>,
      relay: ReturnType<typeof keypair>,
    ) => NostrEvent[];
  } = {},
) {
  const identity = options.identity ?? keypair();
  const remote = keypair();
  invoke.mockImplementation(async (command: string) => {
    if (command === "identity_restore") return identity.pubkey;
    if (command === "nsec_backup_session" || command === "nsec_backup_retry")
      return;
    if (command === "identity_prepare_remote_agent_authorization")
      return ["auth", identity.pubkey, "", "f".repeat(128)];
    throw new Error(`Unexpected command ${command}`);
  });
  // An FI build: Builderlab signs in with the native NIP-FI session.
  vi.stubEnv("VITE_BUZZ_FEDERATED_IDENTITY", "1");
  vi.stubEnv("VITE_BUZZ_LIVE", "0");
  const federated = federatedFixture("owner", "owner@example.com");
  federated.request.mockImplementation(async ({ path: route, body }) => {
    const url = `https://builderlab.example${route}`;
    const path = route.split("/").at(-1) ?? "";
    const answered = await options.builderlab?.(
      path,
      typeof body === "string" ? JSON.parse(body) : body,
    );
    let result: unknown;
    if (answered !== undefined) result = answered;
    else if (path === "me")
      result = {
        subject: "owner",
        email: "owner@example.com",
        capabilities: { can_use_remote_agents: true },
      };
    else if (path === "current")
      result = { identity: { pubkey_hex: identity.pubkey } };
    else if (path === "list-agents") result = { status: 1, agents: [] };
    else if (path === "get-model-catalog")
      result = {
        models: [
          {
            id: "model-a",
            display_name: "Model A",
            supported_reasoning_efforts: ["low", "high"],
          },
        ],
      };
    else if (url.endsWith("/known-communities/list"))
      result = { communities: [] };
    else throw new Error(`Unexpected Builderlab endpoint: ${path}`);
    return { status: 200, headers: {}, body: JSON.stringify(result) };
  });

  const closed = deferred<void>();
  const authority = keypair();
  const inventory = createLocalAgents();
  // With the local inventory on, the relay keeps what Buzz publishes and
  // answers reads with it, as a community does.
  const stored: NostrEvent[] = [];
  const published: NostrEvent[] = [];
  for (const event of options.seed?.(identity, authority) ?? []) {
    stored.push(event);
    if (event.kind === 9007) stored.push(...createdChannel(authority, event));
  }
  const owner = createRelaySession(
    {
      viewer: identity.pubkey,
      relayAuthor: authority.pubkey,
      channelIdentity: true,
      scope: COMMUNITY,
      media: () => undefined,
      query: vi.fn(async (filters: readonly ReadFilter[]) => {
        if (!options.localInventory) return [];
        // A channel's history window: what it holds, then its bounds.
        const history = filters.find((filter) => filter.top_level);
        const channel = history?.["#h"]?.[0];
        if (history && channel)
          return [
            ...answer(stored, [{ kinds: [9], "#h": [channel], limit: 50 }]),
            bounds(authority, channel, "head", {
              has_more: false,
              next_cursor: null,
            }),
          ];
        return answer(stored, filters);
      }),
      writer: {
        kinds: [9, 9000, 9007, 30177, 46020, 5],
        sign: vi.fn(async (event: EventTemplate) => signed(identity, event)),
        publish: vi.fn(async (event: NostrEvent) => {
          if (!options.localInventory) return;
          published.push(event);
          stored.push(event);
          // The relay answers a channel it created with its state.
          if (event.kind === 9007)
            stored.push(...createdChannel(authority, event));
        }),
      },
      workflows: { runs: async () => ({ runs: [], next: null }) },
      ...(options.mainAgent
        ? {
            readMainAgent: options.mainAgent.read,
            writeMainAgent: options.mainAgent.write,
          }
        : {}),
    },
    {
      ...(options.localInventory ? { agentChoices: inventory.agents } : {}),
      outboxStorage: {
        load: () => [],
        save: async () => {},
        close: () => closed.resolve(),
      },
    },
  );
  const snapshot: RelaySnapshot = {
    status: "ready",
    generation: 1,
    viewer: identity.pubkey,
    origin: COMMUNITY,
    scope: relayPartition(COMMUNITY, identity.pubkey),
    session: owner.session,
  };
  const community: ClientSnapshot = {
    status: "ready",
    relayAvailable: true,
    viewer: identity.pubkey,
    selected: COMMUNITY,
    memberships: [],
    profile: { name: "", picture: "", about: "" },
    sync: { known: [], outbox: [] },
  };
  const listeners = new Set<() => void>();
  const relay = {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    retry() {},
    tryAgain() {},
    disconnect() {},
    async clearCache() {},
  };
  const reader = { snapshot: () => community, subscribe: relay.subscribe };

  const root = new Context();
  // The build adds the native session to `inject`; this module loaded
  // without it.
  const runtime = new PluginRuntime(root, async (plugin) =>
    plugin.manifest.id === builderlabManifest.id
      ? { ...builderlab, inject: [...builderlab.inject, "federatedIdentity"] }
      : bestiePlugin,
  );
  new HostService(root);
  new SettingsCardsService(root);
  new ConversationService(root);
  new PanelsService(root);
  // Builderlab's Apps panel; no native browser here.
  new BrowserService(root, { available: false } as BrowserPlatform);
  new DecisionsService(root, localStorage);
  new SpeechService(root, localStorage);
  root.provide("knownCommunities", {
    ...reader,
    pending: () => [],
    apply: async () => {},
  } satisfies KnownCommunities);
  root.provide("communityJoin", { open: () => true });
  const pages = new PagesService(root);
  // The app's navigation controller over an in-memory history; `open` is
  // the same controller's, recorded.
  const host = createNavigationController(createMemoryHistory(homeTarget));
  const open = vi.fn(host.navigation.open);
  const navigation: Navigation = { ...host.navigation, open };
  root.provide("relay", relay);
  root.provide("federatedIdentity", federated.service);
  root.provide("navigation", navigation);
  const agents = new AgentsService(
    root,
    { ...reader, open: () => relay } as unknown as AgentCommunities,
    {
      list: async () => [],
      create: vi.fn(),
      portable: vi.fn(),
      port: vi.fn(),
      rename: vi.fn(),
      setType: vi.fn(),
      setPicture: vi.fn(),
      remove: vi.fn(),
      beginDelete: vi.fn(),
      forget: vi.fn(),
      publish: vi.fn(),
      publishProfile: vi.fn(),
      query: vi.fn(),
      effectiveEdit: vi.fn(),
      searchProfiles: vi.fn(),
      upload: vi.fn(),
      media: vi.fn(),
      remember: vi.fn(),
      gitAuth: vi.fn(),
      claim: async () => true,
      release: vi.fn(),
      join: vi.fn(),
      beginLeave: vi.fn(),
      holdRemoval: vi.fn(),
      releaseRemoval: vi.fn(),
      keepAwake: vi.fn(async () => {}),
    },
  );
  const unbindInventory = options.localInventory
    ? inventory.bind({
        snapshot: agents.local,
        subscribe: agents.subscribe,
        refresh: (refresh) => agents.refresh(refresh),
      })
    : () => {};
  const plugin = (manifest: { id: string; name: string }): PluginInfo => ({
    manifest: { ...manifest, apiVersion: 1 },
    source: "bundled",
    revision: "bundled",
    enabled: true,
    previous: null,
    reloadable: false,
    error: null,
  });
  if (options.signedIn) await federated.service.signIn();
  runtime.reconcile([plugin(builderlabManifest), plugin(bestieManifest)]);
  await vi.waitFor(() => {
    if (!root.get("builderlab")) throw new Error("Builderlab not provided");
    if (agents.snapshot().status !== "ready")
      throw new Error("Agents not ready");
    if (!pages.snapshot().length) throw new Error("Bestie page missing");
  });
  cleanups.push(async () => {
    host.dispose();
    unbindInventory();
    await runtime.dispose();
    await root.fiber.dispose();
    owner.dispose();
    await closed.promise;
    listeners.clear();
  });
  return {
    agents,
    pages,
    navigation: open,
    /** The page the navigation shows now, as the app's shell would render it,
     * completing the visit to it. */
    /** Opens `target` as the shell does, outside the plugins' navigation. */
    navigate: (target: OpenTarget) => host.navigation.open(target),
    /** Resolves the shown visit to `target` within its attempt, as a page
     * settling on its default does. */
    resolveShown: (target: OpenTarget) =>
      host.resolve(host.navigation.snapshot().attempt, target),
    /** What the navigation shows now. */
    shownTarget: () => host.navigation.snapshot().entry.target,
    shownPage: () => {
      const { attempt, entry } = host.navigation.snapshot();
      const target = entry.target;
      if (target.kind !== "page") return undefined;
      const page = pages
        .snapshot()
        .find((page) => page.key === `${target.pluginId}/${target.pageId}`);
      if (page) host.complete(attempt, { status: "opened" });
      return page;
    },
    /** What Buzz published to the community, with the local inventory on. */
    published: () => published,
    /** Signs the owner in to Builderlab, as signup leaves them. */
    signIn: () => federated.service.signIn(),
    identity,
    viewer: identity.pubkey,
    agent: remote.pubkey,
    session: () => owner.session,
  };
}

/** The stored events a relay answers `filters` with: the newest of each
 * replaceable address, matching kind, author, id and tag filters. */
function answer(stored: readonly NostrEvent[], filters: readonly ReadFilter[]) {
  const replaceable = (kind: number) => kind >= 30000 && kind < 40000;
  const address = (event: NostrEvent) =>
    `${event.kind}:${event.pubkey}:${event.tags.find(([tag]) => tag === "d")?.[1] ?? ""}`;
  const current = new Map<string, NostrEvent>();
  for (const event of stored) {
    const key = replaceable(event.kind) ? address(event) : event.id;
    const held = current.get(key);
    if (!held || held.created_at <= event.created_at) current.set(key, event);
  }
  const matches = (filter: ReadFilter, event: NostrEvent) =>
    (!filter.kinds || filter.kinds.includes(event.kind)) &&
    (!filter.authors || filter.authors.includes(event.pubkey)) &&
    (!filter.ids || filter.ids.includes(event.id)) &&
    (filter.since === undefined || event.created_at >= filter.since) &&
    (filter.until === undefined || event.created_at <= filter.until) &&
    Object.entries(filter).every(
      ([key, values]) =>
        !key.startsWith("#") ||
        !Array.isArray(values) ||
        event.tags.some(
          ([tag, value]) => tag === key.slice(1) && values.includes(value),
        ),
    );
  return [...current.values()].filter((event) =>
    filters.some((filter) => matches(filter, event)),
  );
}

/** The metadata and roster a relay publishes for the channel `create`
 * makes: its creator and the members it names. */
function createdChannel(
  relay: ReturnType<typeof keypair>,
  create: NostrEvent,
): NostrEvent[] {
  const tag = (name: string) =>
    create.tags.find(([key]) => key === name)?.[1] ?? "";
  const id = tag("h");
  const labels = create.tags.filter(([key]) => key === "t");
  const members = create.tags.flatMap(([key, value]) =>
    key === "p" && value ? [value] : [],
  );
  return [
    metadata(relay, id, tag("name"), create.created_at, [
      ["t", tag("channel_type") || "stream"],
      ...labels,
      ...(tag("visibility") === "private" ? [["private"]] : []),
    ]),
    roster(relay, id, [create.pubkey, ...members], create.created_at),
  ];
}
