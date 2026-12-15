// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { RelayData } from "../../features/relay/service";
import { openOnFirstJoin } from "./first-agent";

const VIEWER = "a".repeat(64);
const SCOPE = `wss://community.example:${VIEWER}`;

afterEach(() => localStorage.clear());

function provider(readiness: "ready" | "checking" | "attention") {
  const listeners = new Set<() => void>();
  let state = { readiness };
  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check: () => {},
    becomes(next: typeof readiness) {
      state = { readiness: next };
      for (const listener of listeners) listener();
    },
  };
}

/** A just-joined community whose saved Bestie reads as `saved` and whose
 * agent inventory lists `identities`. */
function joined({
  saved = undefined as string | null | undefined,
  identities = [] as readonly { pubkey: string }[],
  readiness = "ready" as "ready" | "checking" | "attention",
} = {}) {
  const hosted = provider(readiness);
  const types = [
    {
      key: "test/hosted",
      remote: { welcome: { claim: vi.fn(), enqueue: vi.fn() } },
      startingConfig: async () => ({}),
      provider: hosted,
    },
  ];
  const choices = {
    status: "ready",
    complete: true,
    pending: false,
    selectable: identities,
    identities,
    definitions: [],
    archives: { status: "ready", archived: [] },
  };
  const relayListeners = new Set<() => void>();
  const session = {
    viewer: VIEWER,
    mainAgent: { read: async () => saved, write: vi.fn() },
    agentChoices: {
      snapshot: () => choices,
      subscribe: () => () => {},
      retain: () => () => {},
      ensure: vi.fn(),
      refresh: vi.fn(),
    },
  };
  let snapshot = { status: "ready", scope: SCOPE, viewer: VIEWER, session };
  const relay = {
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      relayListeners.add(listener);
      return () => relayListeners.delete(listener);
    },
  } as unknown as RelayData;
  const navigation = { open: vi.fn(async () => ({ status: "opened" })) };
  const agents = {
    types: () => types,
    subscribe: () => () => {},
  };
  return {
    hosted,
    navigation,
    reconnect() {
      snapshot = { ...snapshot, session: { ...session } };
      for (const listener of relayListeners) listener();
    },
    start: async () => {
      const stop = openOnFirstJoin(relay, agents as never, navigation as never);
      await vi.waitFor(() => Promise.resolve());
      await new Promise((resolve) => setTimeout(resolve, 0));
      return stop;
    },
  };
}

const bestiePage = {
  version: 1,
  kind: "page",
  pluginId: "buzz.bestie",
  pageId: "bestie",
};

it("opens Bestie once on an eligible owner's first join, even after reconnecting", async () => {
  const community = joined();
  const stop = await community.start();
  expect(community.navigation.open).toHaveBeenCalledExactlyOnceWith(bestiePage);
  community.reconnect();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(community.navigation.open).toHaveBeenCalledTimes(1);
  stop();
});

it("waits for the hosted provider to be ready for this account", async () => {
  const community = joined({ readiness: "checking" });
  const stop = await community.start();
  expect(community.navigation.open).not.toHaveBeenCalled();
  community.hosted.becomes("ready");
  expect(community.navigation.open).toHaveBeenCalledExactlyOnceWith(bestiePage);
  stop();
});

it.each([
  { case: "has an agent", setup: { identities: [{ pubkey: "b".repeat(64) }] } },
  { case: "saved a Bestie", setup: { saved: "b".repeat(64) } },
  { case: "removed their Bestie", setup: { saved: null } },
  {
    case: "can't use hosted agents",
    setup: { readiness: "attention" as const },
  },
])("leaves an owner who $case where they are", async ({ setup }) => {
  const community = joined(setup);
  const stop = await community.start();
  expect(community.navigation.open).not.toHaveBeenCalled();
  stop();
});
