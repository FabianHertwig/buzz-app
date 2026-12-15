// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { RelayData } from "../../features/relay/service";
import {
  chooseDefaultAgent,
  clearDefaultAgent,
} from "../../features/solo/default-agent";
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
  newCustomer = true as boolean | (() => Promise<boolean>),
} = {}) {
  const hosted = provider(readiness);
  const firstJoin = vi.fn(async () =>
    typeof newCustomer === "function" ? newCustomer() : newCustomer,
  );
  const types = [
    {
      key: "test/hosted",
      remote: { welcome: { claim: vi.fn(), enqueue: vi.fn(), firstJoin } },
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
    mainAgent: { read: async () => saved, write: vi.fn(async () => {}) },
    agentChoices: {
      snapshot: () => choices,
      subscribe: () => () => {},
      retain: () => () => {},
      ensure: vi.fn(),
      refresh: vi.fn(),
    },
  };
  let snapshot = {
    status: "ready",
    scope: SCOPE,
    origin: "https://community.example",
    viewer: VIEWER,
    session,
  };
  const relay = {
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      relayListeners.add(listener);
      return () => relayListeners.delete(listener);
    },
  } as unknown as RelayData;
  let attempt = 0;
  const navigation = {
    open: vi.fn(async () => ({ status: "opened" })),
    snapshot: () => ({ attempt: { id: `visit-${attempt}` } }),
  };
  const agents = {
    types: () => types,
    subscribe: () => () => {},
  };
  return {
    hosted,
    firstJoin,
    navigation,
    session,
    leave() {
      snapshot = {
        ...snapshot,
        scope: `wss://elsewhere.example:${VIEWER}`,
        origin: "https://elsewhere.example",
      };
      for (const listener of relayListeners) listener();
    },
    /** The owner opens another page. */
    navigate() {
      attempt++;
    },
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
  expect(community.firstJoin).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ community: "wss://community.example" }),
  );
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
  await vi.waitFor(() =>
    expect(community.navigation.open).toHaveBeenCalledExactlyOnceWith(
      bestiePage,
    ),
  );
  stop();
});

it("opens Bestie for an eligible owner whose first agent another device already made", async () => {
  const community = joined({ identities: [{ pubkey: "b".repeat(64) }] });
  const stop = await community.start();
  expect(community.navigation.open).toHaveBeenCalledExactlyOnceWith(bestiePage);
  stop();
});

it.each([
  { case: "saved a Bestie", setup: { saved: "b".repeat(64) } },
  { case: "removed their Bestie", setup: { saved: null } },
  {
    case: "can't use hosted agents",
    setup: { readiness: "attention" as const },
  },
  {
    case: "is a returning customer, whatever screen they signed in through",
    setup: { newCustomer: false },
  },
  {
    case: "has a provider that can't say",
    setup: { newCustomer: () => Promise.reject(new Error("offline")) },
  },
])("leaves an owner who $case where they are", async ({ setup }) => {
  const community = joined(setup);
  const stop = await community.start();
  expect(community.navigation.open).not.toHaveBeenCalled();
  stop();
});

it("ignores a provider's answer once the owner has left that community", async () => {
  let answer!: (eligible: boolean) => void;
  const answers = [
    new Promise<boolean>((resolve) => {
      answer = resolve;
    }),
    Promise.resolve(false),
  ];
  const community = joined({
    newCustomer: () => answers.shift() ?? Promise.resolve(false),
  });
  const stop = await community.start();
  community.leave();
  answer(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(community.firstJoin).toHaveBeenLastCalledWith(
    expect.objectContaining({ community: "wss://elsewhere.example" }),
  );
  expect(community.navigation.open).not.toHaveBeenCalled();
  stop();
});

it.each([
  {
    case: "opened another page",
    act: (c: ReturnType<typeof joined>) => c.navigate(),
  },
  {
    case: "chose a Bestie",
    act: (c: ReturnType<typeof joined>) =>
      chooseDefaultAgent(c.session as never, SCOPE, "b".repeat(64)),
  },
  {
    case: "removed their Bestie",
    act: (c: ReturnType<typeof joined>) =>
      clearDefaultAgent(c.session as never, SCOPE),
  },
])("leaves an owner who $case while the provider answered", async ({ act }) => {
  let answer!: (eligible: boolean) => void;
  const community = joined({
    newCustomer: () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
  });
  const stop = await community.start();
  await act(community);
  answer(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(community.navigation.open).not.toHaveBeenCalled();
  stop();
});

it("opens Bestie on a late answer when the owner stayed where they joined", async () => {
  let answer!: (eligible: boolean) => void;
  const community = joined({
    newCustomer: () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
  });
  const stop = await community.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(community.navigation.open).not.toHaveBeenCalled();
  answer(true);
  await vi.waitFor(() =>
    expect(community.navigation.open).toHaveBeenCalledExactlyOnceWith(
      bestiePage,
    ),
  );
  stop();
});
