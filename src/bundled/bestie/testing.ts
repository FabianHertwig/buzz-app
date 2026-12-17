import { Context } from "@deepseek-ai/cordis";
import type { EventTemplate } from "nostr-tools";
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
import type { Navigation } from "../../features/navigation/controller";
import { PagesService } from "../../features/pages/service";
import { PanelsService } from "../../features/panels/service";
import { relayPartition } from "../../features/relay/partition";
import type { RelayEvent } from "../../features/relay/events";
import type { RelaySnapshot } from "../../features/relay/service";
import { createRelaySession } from "../../features/relay/session";
import { keypair, signed } from "../../features/relay/testing";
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
    discovery?: (context: {
      viewer: string;
      authority: ReturnType<typeof keypair>;
      agent: string;
    }) => readonly RelayEvent[] | Promise<readonly RelayEvent[]>;
    openDirectMessage?: (
      pubkeys: readonly string[],
      signal: AbortSignal,
    ) => Promise<string>;
    navigation?: Navigation;
  } = {},
) {
  const identity = keypair();
  const authority = keypair();
  const remote = keypair();
  invoke.mockImplementation(async (command: string) => {
    if (command === "identity_restore") return identity.pubkey;
    if (command === "nsec_backup_session" || command === "nsec_backup_retry")
      return;
    throw new Error(`Unexpected command ${command}`);
  });
  // An FI build: Builderlab signs in with the native NIP-FI session.
  vi.stubEnv("VITE_BUZZ_FEDERATED_IDENTITY", "1");
  vi.stubEnv("VITE_BUZZ_LIVE", "0");
  const federated = federatedFixture("owner", "owner@example.com");
  federated.request.mockImplementation(async ({ path: route }) => {
    const url = `https://builderlab.example${route}`;
    const path = route.split("/").at(-1) ?? "";
    let result: unknown;
    if (path === "me")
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
  const owner = createRelaySession(
    {
      viewer: identity.pubkey,
      relayAuthor: authority.pubkey,
      channelIdentity: true,
      scope: COMMUNITY,
      media: () => undefined,
      query: vi.fn(async (filters: readonly { kinds?: readonly number[] }[]) =>
        options.discovery &&
        filters.some((filter) =>
          filter.kinds?.some((kind) => kind === 39000 || kind === 39002),
        )
          ? [
              ...(await options.discovery({
                viewer: identity.pubkey,
                authority,
                agent: remote.pubkey,
              })),
            ]
          : [],
      ),
      ...(options.openDirectMessage
        ? { openDirectMessage: options.openDirectMessage }
        : {}),
      writer: {
        kinds: [9, 9000, 9007, 30177, 46020, 5],
        sign: vi.fn(async (event: EventTemplate) => signed(identity, event)),
        publish: vi.fn(async () => {}),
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
  const open = vi.fn(async () => ({ status: "opened" }));
  const navigation = options.navigation ?? ({ open } as unknown as Navigation);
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
  const plugin = (manifest: { id: string; name: string }): PluginInfo => ({
    manifest: { ...manifest, apiVersion: 1 },
    source: "bundled",
    revision: "bundled",
    enabled: true,
    previous: null,
    reloadable: false,
    error: null,
  });
  runtime.reconcile([plugin(builderlabManifest), plugin(bestieManifest)]);
  await vi.waitFor(() => {
    if (!root.get("builderlab")) throw new Error("Builderlab not provided");
    if (agents.snapshot().status !== "ready")
      throw new Error("Agents not ready");
    if (!pages.snapshot().length) throw new Error("Bestie page missing");
  });
  cleanups.push(async () => {
    await runtime.dispose();
    await root.fiber.dispose();
    owner.dispose();
    await closed.promise;
    listeners.clear();
  });
  return {
    agents,
    pages,
    viewer: identity.pubkey,
    agent: remote.pubkey,
    session: () => owner.session,
  };
}
