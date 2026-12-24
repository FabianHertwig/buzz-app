// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type {
  Agent,
  Agents,
  AgentsSnapshot,
  RegisteredAgentType,
  SessionUsage,
} from "../../features/agents/service";
import { relayOrigin } from "../../features/communities/destination";
import {
  purgeUsageCache,
  reportUsage,
} from "../../features/agents/session-usage";
import { relayPartition } from "../../features/relay/partition";
import { dayStart } from "./stats";
import { FRESH_MS, SETTLE_MS, TURN_GAP_MS, todayStore } from "./today";

const agent = (name: string, place = "here"): Agent =>
  ({
    key: name.padEnd(64, "0"),
    pubkey: name.padEnd(64, "0"),
    name,
    type: "buzz.claude-code/claude",
    owner: "f".repeat(64),
    relay: "wss://relay.example.com",
    place,
    config: {},
  }) as unknown as Agent;
/** A session with one request the harness priced itself: its cost needs no
 * price data. */
const session = (id: string, at: number, usd: number): SessionUsage => ({
  id,
  revision: `${id}:${usd}`,
  gaps: [],
  channelId: "chan",
  startedAt: at,
  lastAt: at,
  observations: [
    {
      at,
      model: "claude-opus-5-5",
      tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      cost: { usd, source: "test" },
    },
  ],
});
function host(list: Agent[], usage: RegisteredAgentType["usage"]) {
  const snapshot = {
    status: "ready",
    agents: list,
    running: list,
  } as unknown as AgentsSnapshot;
  const types = [
    { key: "buzz.claude-code/claude", title: "Claude", usage },
  ] as unknown as RegisteredAgentType[];
  return {
    snapshot: () => snapshot,
    types: () => types,
    subscribe: () => () => {},
  } as unknown as Agents;
}

const noon = new Date(2026, 10, 6, 12).getTime();

it("adds up today's spend on this computer from local midnight", async () => {
  const sinces: number[] = [];
  const store = todayStore(
    host([agent("Pixel"), agent("Remote", "hosted")], async (_, options) => {
      sinces.push(options.since);
      return [
        session("today", noon - 60_000, 1.25),
        session("yesterday", dayStart(noon) - 60_000, 9),
      ];
    }),
    () => noon,
  );
  await store.refresh();
  // The hosted agent runs elsewhere, so only Pixel is read.
  expect(sinces).toEqual([dayStart(noon)]);
  const today = store.get();
  expect(today?.agents).toBe(1);
  expect(today?.result.cost).toEqual({ value: 1.25, partial: false });
  expect(today?.result.agents.map((entry) => entry.agent.name)).toEqual([
    "Pixel",
  ]);
});

it("shares one read between composers until it goes stale", async () => {
  let now = noon;
  let reads = 0;
  const store = todayStore(
    host([agent("Pixel")], async () => {
      reads += 1;
      return [session("s", noon, 1)];
    }),
    () => now,
  );
  await Promise.all([store.refresh(), store.refresh()]);
  await store.refresh();
  expect(reads).toBe(1);
  now += FRESH_MS;
  await store.refresh();
  expect(reads).toBe(2);
});

it("keeps what an earlier read found when a read fails, marked partial", async () => {
  let now = noon;
  let fail = false;
  const list = [agent("Pixel")];
  const store = todayStore(
    host(list, async (agent) => {
      if (fail && agent.name === "Pixel") throw new Error("busy");
      return [session(agent.name, noon, agent.name === "Pixel" ? 2 : 1)];
    }),
    () => now,
  );
  await store.refresh();
  fail = true;
  now += FRESH_MS;
  await store.refresh();
  expect(store.get()?.result.cost).toEqual({ value: 2, partial: true });
  // An agent joining is no cache clear: Pixel's spend stays.
  list.push(agent("Fizz"));
  await store.refresh();
  expect(store.get()?.result.cost).toEqual({ value: 3, partial: true });
});

it("drops sessions from before midnight on the first read of a new day", async () => {
  let now = noon;
  let sessions = [session("s", noon, 3)];
  const store = todayStore(
    host([agent("Pixel")], async () => sessions),
    () => now,
  );
  await store.refresh();
  now = dayStart(noon) + 36 * 60 * 60 * 1000;
  sessions = [];
  await store.refresh();
  expect(store.get()?.result.cost).toEqual({ value: 0, partial: false });
  expect(store.get()?.result.agents).toEqual([]);
});

it("aborts a running read when disposed and shows nothing from it", async () => {
  let signal: AbortSignal | undefined;
  let waiting: boolean | undefined;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = todayStore(
    host([agent("Pixel")], async (_, options) => {
      signal = options.signal;
      waiting = options.waiting;
      await held;
      return [session("s", noon, 1)];
    }),
    () => noon,
  );
  const reading = store.refresh();
  await vi.waitFor(() => expect(signal).toBeDefined());
  // Today's spend reads in the background, so it never stops a chat.
  expect(waiting).toBeUndefined();
  store.dispose();
  expect(signal?.aborted).toBe(true);
  release();
  await reading;
  expect(store.get()).toBeUndefined();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Agents whose snapshot the test changes, telling subscribers. */
function live(usage: RegisteredAgentType["usage"]) {
  let snapshot = {
    status: "loading",
    agents: [],
    running: [],
  } as unknown as AgentsSnapshot;
  const listeners = new Set<() => void>();
  const types = [
    { key: "buzz.claude-code/claude", title: "Claude", usage },
  ] as unknown as RegisteredAgentType[];
  return {
    agents: {
      snapshot: () => snapshot,
      types: () => types,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as Agents,
    set(list: Agent[]) {
      snapshot = {
        status: "ready",
        agents: list,
        running: list,
      } as unknown as AgentsSnapshot;
      for (const listener of listeners) listener();
    },
    /** As while the community reconnects. */
    loading() {
      snapshot = { ...snapshot, status: "loading" } as AgentsSnapshot;
      for (const listener of listeners) listener();
    },
    listeners,
  };
}

it("reads once the agents load, when a composer asked before they had", async () => {
  const reads = vi.fn(async () => [session("s", noon, 1)]);
  const host = live(reads);
  const store = todayStore(host.agents, () => noon);
  store.subscribe(() => {});
  expect(store.refresh()).toBeUndefined();
  host.set([agent("Pixel")]);
  await vi.waitFor(() => expect(store.get()?.agents).toBe(1));
  expect(reads).toHaveBeenCalledTimes(1);
});

it("reads a new agent at once, even while the last read is fresh", async () => {
  const host = live(async () => [session("s", noon, 1)]);
  const store = todayStore(host.agents, () => noon);
  store.subscribe(() => {});
  host.set([agent("Pixel")]);
  await vi.waitFor(() => expect(store.get()?.agents).toBe(1));
  host.set([agent("Pixel"), agent("Fizz")]);
  await vi.waitFor(() => expect(store.get()?.agents).toBe(2));
  expect(store.get()?.result.cost).toEqual({ value: 2, partial: false });
});

it("turns over at local midnight without another trigger", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(noon);
  let sessions = [session("s", noon, 3)];
  const store = todayStore(host([agent("Pixel")], async () => sessions));
  store.subscribe(() => {});
  await store.refresh();
  expect(store.get()?.result.cost).toEqual({ value: 3, partial: false });
  sessions = [];
  await vi.advanceTimersByTimeAsync(dayStart(noon, -1) - noon);
  await vi.waitFor(() =>
    expect(store.get()?.result.cost).toEqual({ value: 0, partial: false }),
  );
});

it("reads today's once a read that ran past midnight ends", async () => {
  vi.useFakeTimers();
  const midnight = dayStart(noon, -1);
  vi.setSystemTime(midnight - 2 * FRESH_MS);
  const reads = vi.fn(async () => {
    const call = reads.mock.calls.length;
    // The second read's parsing outlasts the day, before midnight's timer
    // can run.
    if (call === 2) vi.setSystemTime(midnight + 1);
    return call === 3
      ? [session("today", midnight + 1, 1)]
      : [session("s", midnight - 2 * FRESH_MS, 3)];
  });
  const store = todayStore(host([agent("Pixel")], reads));
  store.subscribe(() => {});
  await store.refresh();
  await vi.advanceTimersByTimeAsync(FRESH_MS);
  await store.refresh();
  await vi.waitFor(() =>
    expect(store.get()?.result.cost).toEqual({ value: 1, partial: false }),
  );
  expect(reads).toHaveBeenCalledTimes(3);
});

it("stops showing yesterday's total at midnight, before the next read ends", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(noon);
  let answer: ((sessions: SessionUsage[]) => void) | undefined;
  let held = false;
  const store = todayStore(
    host([agent("Pixel")], async () =>
      held
        ? new Promise<SessionUsage[]>((resolve) => {
            answer = resolve;
          })
        : [session("s", noon, 3)],
    ),
  );
  const heard = vi.fn();
  store.subscribe(heard);
  await store.refresh();
  expect(store.get()?.result.cost).toEqual({ value: 3, partial: false });
  held = true;
  heard.mockClear();
  await vi.advanceTimersByTimeAsync(dayStart(noon, -1) - noon);
  // A composer hears at once and finds no total while the read runs.
  expect(heard).toHaveBeenCalled();
  expect(store.get()).toBeUndefined();
  await vi.waitFor(() => expect(answer).toBeDefined());
  answer?.([]);
  await vi.waitFor(() =>
    expect(store.get()?.result.cost).toEqual({ value: 0, partial: false }),
  );
});

it("stops a slow read for another community and reads the one now selected", async () => {
  const signals = new Map<string, AbortSignal>();
  const host = live(async (agent, { signal }) => {
    signals.set(agent.name, signal);
    // Pixel's reader never answers.
    if (agent.name === "Pixel") return new Promise<SessionUsage[]>(() => {});
    return [session("s", noon, 2)];
  });
  const store = todayStore(host.agents, () => noon);
  store.subscribe(() => {});
  host.set([agent("Pixel")]);
  await vi.waitFor(() => expect(signals.has("Pixel")).toBe(true));
  host.set([agent("Fizz")]);
  await vi.waitFor(() => expect(store.get()?.agents).toBe(1));
  expect(store.get()?.result.cost).toEqual({ value: 2, partial: false });
  expect(signals.get("Pixel")?.aborted).toBe(true);
});

it("reads the agents now here when a composer comes back during a read for others", async () => {
  const host = live(async (agent) =>
    agent.name === "Pixel"
      ? new Promise<SessionUsage[]>(() => {})
      : [session("s", noon, 2)],
  );
  const store = todayStore(host.agents, () => noon);
  const stop = store.subscribe(() => {});
  host.set([agent("Pixel")]);
  await vi.waitFor(() => expect(store.refresh()).toBeDefined());
  stop();
  // The community changes while no composer shows the total.
  host.set([agent("Fizz")]);
  store.subscribe(() => {});
  void store.refresh();
  await vi.waitFor(() =>
    expect(store.get()?.result.agents.map((entry) => entry.agent.name)).toEqual(
      ["Fizz"],
    ),
  );
});

it("reads nothing for agent changes once no composer shows it", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(noon);
  const reads = vi.fn(async () => [session("s", noon, 1)]);
  const host = live(reads);
  const store = todayStore(host.agents);
  const stop = store.subscribe(() => {});
  host.set([agent("Pixel")]);
  await vi.waitFor(() => expect(store.get()?.agents).toBe(1));
  expect(reads).toHaveBeenCalledTimes(1);
  stop();
  host.set([agent("Pixel"), agent("Fizz")]);
  await vi.advanceTimersByTimeAsync(FRESH_MS);
  expect(reads).toHaveBeenCalledTimes(1);
});

it("shows no other community's total while it reads the one now selected", async () => {
  let answer: ((sessions: SessionUsage[]) => void) | undefined;
  let held = false;
  const host = live(async () =>
    held
      ? new Promise<SessionUsage[]>((resolve) => {
          answer = resolve;
        })
      : [session("s", noon, 5)],
  );
  const store = todayStore(host.agents, () => noon);
  const stop = store.subscribe(() => {});
  host.set([agent("Pixel"), agent("Ledger")]);
  await vi.waitFor(() => expect(store.get()?.agents).toBe(2));
  held = true;
  host.set([agent("Fizz")]);
  expect(store.get()).toBeUndefined();
  await vi.waitFor(() => expect(answer).toBeDefined());
  answer?.([session("s", noon, 1)]);
  await vi.waitFor(() => expect(store.get()?.agents).toBe(1));
  expect(store.get()?.result.cost).toEqual({ value: 1, partial: false });
  stop();

  // With no composer watching, the next one to show reads at once.
  held = false;
  host.set([agent("Pixel")]);
  expect(store.get()).toBeUndefined();
  await store.refresh();
  expect(store.get()?.result.agents.map((entry) => entry.agent.name)).toEqual([
    "Pixel",
  ]);
});

it("reads again when an agent's configuration changes", async () => {
  const reads = vi.fn(async () => [session("s", noon, 1)]);
  const host = live(reads);
  const store = todayStore(host.agents, () => noon);
  store.subscribe(() => {});
  host.set([agent("Pixel")]);
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
  host.set([
    { ...agent("Pixel"), config: { workspace: "/elsewhere" } } as Agent,
  ]);
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
});

it("shows no total from an earlier day", async () => {
  let now = noon;
  const store = todayStore(
    host([agent("Pixel")], async () => [session("s", noon, 3)]),
    () => now,
  );
  await store.refresh();
  now = dayStart(noon, -1) + 9 * 3_600_000;
  expect(store.get()).toBeUndefined();
});

it("turns over once the agents are back, when they were not at midnight", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(noon);
  const reads = vi.fn(async () => [session("s", Date.now(), 3)]);
  const host = live(reads);
  const store = todayStore(host.agents);
  store.subscribe(() => {});
  host.set([agent("Pixel")]);
  await vi.waitFor(() => expect(store.get()?.agents).toBe(1));
  host.loading();
  await vi.advanceTimersByTimeAsync(dayStart(noon, -1) - noon);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(store.get()).toBeUndefined();
  host.set([agent("Pixel")]);
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
  await vi.waitFor(() =>
    expect(store.get()?.now).toBeGreaterThanOrEqual(dayStart(noon, -1)),
  );
});

/** A host whose Claude type reports Pixel's one session: `at` moves as a
 * message comes in or a turn ends, and `status` says whether a turn runs.
 * With `late`, the type registers only on `register()`, as when its plugin
 * activates after a composer already shows the total. */
function working(usage: RegisteredAgentType["usage"], { late = false } = {}) {
  let report: { at?: number; status?: string } = {};
  const listeners = new Set<() => void>();
  const snapshot = {
    status: "ready",
    agents: [agent("Pixel")],
    running: [],
  } as unknown as AgentsSnapshot;
  const pixel = agent("Pixel").key;
  const sessions = {
    list: (key: string) =>
      key === pixel ? [{ channelId: "chan", ...report }] : [],
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const type = {
    key: "buzz.claude-code/claude",
    title: "Claude",
    usage,
    sessions,
  } as unknown as RegisteredAgentType;
  const types: RegisteredAgentType[] = late ? [] : [type];
  const agentListeners = new Set<() => void>();
  let busy = false;
  const workingListeners = new Set<() => void>();
  const tell = (next: typeof report) => {
    report = next;
    for (const listener of listeners) listener();
  };
  return {
    agents: {
      snapshot: () => snapshot,
      types: () => types,
      subscribe(listener: () => void) {
        agentListeners.add(listener);
        return () => agentListeners.delete(listener);
      },
      isWorking: () => busy,
      subscribeWorking(listener: () => void) {
        workingListeners.add(listener);
        return () => workingListeners.delete(listener);
      },
    } as unknown as Agents,
    /** Whether any local agent works, as the app reports it: a watch's or a
     * timer's turn shows in no session report. */
    busy(next: boolean) {
      busy = next;
      for (const listener of workingListeners) listener();
    },
    /** The type's plugin activates. */
    register() {
      types.push(type);
      for (const listener of agentListeners) listener();
    },
    /** A message comes in and a turn starts. */
    start: () => tell({ at: Date.now(), status: "Working" }),
    /** The turn ends. */
    end: () => tell({ at: Date.now(), status: "Idle" }),
    /** A type that reports no status: only `at` moves. */
    moved: () => tell({ at: Date.now() }),
    /** Its type reports again with nothing changed. */
    notify: () => tell(report),
    /** Another agent here, with no session. */
    join(name: string) {
      (snapshot as { agents: readonly Agent[] }).agents = [
        agent("Pixel"),
        agent(name),
      ];
    },
    listeners,
  };
}

async function watched(usd = () => 1) {
  vi.useFakeTimers();
  vi.setSystemTime(noon);
  const reads = vi.fn(async () => [session("s", noon, usd())]);
  const host = working(reads);
  const store = todayStore(host.agents);
  const stop = store.subscribe(() => {});
  await store.refresh();
  expect(reads).toHaveBeenCalledTimes(1);
  return { reads, host, store, stop };
}

it("reads again shortly after a turn ends, without a composer or window change", async () => {
  let usd = 1;
  const { reads, host, store } = await watched(() => usd);
  host.start();
  await vi.advanceTimersByTimeAsync(5_000);
  usd = 3;
  host.end();
  await vi.advanceTimersByTimeAsync(SETTLE_MS - 1);
  expect(reads).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads).toHaveBeenCalledTimes(2);
  await vi.waitFor(() =>
    expect(store.get()?.result.cost).toEqual({ value: 3, partial: false }),
  );
});

it("adds what a harness reports as a turn runs, and reads it once the turn ends", async () => {
  let saved = [session("s", noon, 1)];
  vi.useFakeTimers();
  vi.setSystemTime(noon);
  const reads = vi.fn(async () => saved);
  const host = working(reads);
  const store = todayStore(host.agents);
  store.subscribe(() => {});
  await store.refresh();
  const request = (requestId: string, usd: number) => ({
    requestId,
    at: Date.now(),
    model: "claude-opus-5-5",
    tokens: {},
    cost: { usd, source: "test" },
  });
  host.start();
  await vi.advanceTimersByTimeAsync(60_000);
  const { key } = agent("Pixel");
  const reply = request("a", 2);
  reportUsage(key, reply);
  // Claude Code repeats a request for each part of its answer.
  reportUsage(key, reply);
  reportUsage(agent("Elsewhere").key, request("b", 50));
  expect(store.get()?.result.cost.value).toBe(3);
  expect(reads).toHaveBeenCalledTimes(1);
  saved = [
    session("s", noon, 1),
    { ...session("t", noon, 0), observations: [reply] },
  ];
  host.end();
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(store.get()?.result.cost.value).toBe(3);
  // The last part of an answer already read adds nothing.
  reportUsage(key, reply);
  expect(store.get()?.result.cost.value).toBe(3);
  store.dispose();
});

it("counts a request reported during or after the read that finds it once", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(noon);
  const { key } = agent("Pixel");
  const request = {
    at: noon,
    model: "gpt-5.5",
    tokens: { input: 10, output: 5 },
    cost: { usd: 2, source: "test" },
  };
  const store = todayStore(
    host([agent("Pixel")], async () => {
      // Codex reports a response without the id it saves.
      reportUsage(key, request);
      return [
        {
          ...session("s", noon, 0),
          observations: [{ ...request, requestId: "resp_1" }],
        },
      ];
    }),
  );
  store.subscribe(() => {});
  await store.refresh();
  expect(store.get()?.result.cost.value).toBe(2);
  // Or only after it.
  reportUsage(key, request);
  expect(store.get()?.result.cost.value).toBe(2);
  store.dispose();
});

it("reads only the agent whose turn ended", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(noon);
  const read: string[] = [];
  const host = working(async ({ name }) => {
    read.push(name);
    return [session(name, noon, 1)];
  });
  host.join("Fizz");
  const store = todayStore(host.agents);
  store.subscribe(() => {});
  await store.refresh();
  expect(read).toEqual(["Pixel", "Fizz"]);
  host.start();
  host.end();
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(read).toEqual(["Pixel", "Fizz", "Pixel"]);
  expect(store.get()?.result.cost.value).toBe(2);
});

it("reads at most once every TURN_GAP_MS while turns keep ending", async () => {
  const { reads, host } = await watched();
  host.start();
  host.end();
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(reads).toHaveBeenCalledTimes(2);
  // Three more turns end soon after: one read covers them, TURN_GAP_MS after
  // the last read.
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(1_000);
    host.start();
    host.end();
  }
  await vi.advanceTimersByTimeAsync(TURN_GAP_MS - 3_000 - 1);
  expect(reads).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads).toHaveBeenCalledTimes(3);
  // Nothing more ends: no further reads.
  await vi.advanceTimersByTimeAsync(TURN_GAP_MS * 3);
  expect(reads).toHaveBeenCalledTimes(3);
});

it("reads once more when a turn ends just before a read it may have missed", async () => {
  const { reads, host } = await watched();
  host.start();
  host.end();
  await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
  host.start();
  host.end();
  await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
  expect(reads).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
  expect(reads).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(TURN_GAP_MS * 3);
  expect(reads).toHaveBeenCalledTimes(3);
});

it("reads when `at` moves for a type that reports no status", async () => {
  const { reads, host } = await watched();
  host.moved();
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(reads).toHaveBeenCalledTimes(2);
});

it("ignores session reports that end no turn", async () => {
  const { reads, host } = await watched();
  host.notify();
  await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
  expect(reads).toHaveBeenCalledTimes(1);
});

it("stops hearing sessions, and reads nothing pending, when no composer shows it", async () => {
  const { reads, host, stop } = await watched();
  host.start();
  host.end();
  stop();
  await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
  expect(reads).toHaveBeenCalledTimes(1);
  host.start();
  await vi.advanceTimersByTimeAsync(TURN_GAP_MS * 3);
  host.end();
  host.busy(true);
  host.busy(false);
  await vi.advanceTimersByTimeAsync(TURN_GAP_MS);
  expect(reads).toHaveBeenCalledTimes(1);
});

it("reads after a watch's or a timer's turn ends, which no session shows", async () => {
  let usd = 1;
  const { reads, host, store } = await watched(() => usd);
  host.busy(true);
  await vi.advanceTimersByTimeAsync(5_000);
  usd = 4;
  host.busy(false);
  await vi.advanceTimersByTimeAsync(SETTLE_MS - 1);
  expect(reads).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads).toHaveBeenCalledTimes(2);
  await vi.waitFor(() =>
    expect(store.get()?.result.cost).toEqual({ value: 4, partial: false }),
  );
});

it("reads once for a turn its session and the app both report ending", async () => {
  const { reads, host } = await watched();
  host.start();
  host.busy(true);
  await vi.advanceTimersByTimeAsync(1_000);
  host.end();
  host.busy(false);
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(reads).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(TURN_GAP_MS * 3);
  expect(reads).toHaveBeenCalledTimes(2);
});

it.each([
  ["a turn that was running", "running"],
  ["a whole turn", "whole"],
  ["a watch's or a timer's turn that was running", "alone"],
  ["a whole watch's or timer's turn", "alone, whole"],
  ["a turn whose read was still to come", "queued"],
] as const)(
  "reads %s that ended while no composer showed the total",
  async (_what, kind) => {
    let usd = 1;
    const { reads, host, store, stop } = await watched(() => usd);
    if (kind === "running") host.start();
    if (kind === "alone") host.busy(true);
    if (kind === "queued") {
      host.busy(true);
      usd = 5;
      host.busy(false);
    }
    stop();
    await vi.advanceTimersByTimeAsync(1_000);
    usd = 5;
    if (kind === "whole") host.start();
    if (kind === "whole" || kind === "running") host.end();
    if (kind === "alone, whole") host.busy(true);
    if (kind.startsWith("alone")) host.busy(false);
    // Back within FRESH_MS: the composer's own refresh reads nothing.
    store.subscribe(() => {});
    await store.refresh();
    expect(reads).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(reads).toHaveBeenCalledTimes(2);
    await vi.waitFor(() =>
      expect(store.get()?.result.cost).toEqual({ value: 5, partial: false }),
    );
  },
);

it("reads nothing on coming back when no turn ended meanwhile", async () => {
  const { reads, store, stop } = await watched();
  stop();
  await vi.advanceTimersByTimeAsync(1_000);
  store.subscribe(() => {});
  await store.refresh();
  await vi.advanceTimersByTimeAsync(TURN_GAP_MS * 3);
  expect(reads).toHaveBeenCalledTimes(1);
});

it("hears the sessions of a type that registers while it watches", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(noon);
  const reads = vi.fn(async () => [session("s", noon, 1)]);
  const host = working(reads, { late: true });
  const store = todayStore(host.agents);
  store.subscribe(() => {});
  host.register();
  await vi.waitFor(() => expect(store.get()?.agents).toBe(1));
  expect(reads).toHaveBeenCalledTimes(1);
  host.start();
  host.end();
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(reads).toHaveBeenCalledTimes(2);
});

it("reads when a turn ends that was running as its type registered", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(noon);
  const reads = vi.fn(async () => [session("s", noon, 1)]);
  const host = working(reads, { late: true });
  const store = todayStore(host.agents);
  store.subscribe(() => {});
  host.start();
  host.register();
  await vi.waitFor(() => expect(store.get()?.agents).toBe(1));
  expect(reads).toHaveBeenCalledTimes(1);
  host.end();
  await vi.advanceTimersByTimeAsync(SETTLE_MS);
  expect(reads).toHaveBeenCalledTimes(2);
});

it("shows nothing it read before the usage cache was cleared", async () => {
  let usd = 4;
  const pixel = agent("Pixel");
  const store = todayStore(
    host([pixel], async () => [session("s", noon, usd)]),
    () => noon,
  );
  await store.refresh();
  expect(store.get()?.result.cost).toEqual({ value: 4, partial: false });
  await purgeUsageCache(relayPartition(relayOrigin(pixel.relay), pixel.owner));
  expect(store.get()).toBeUndefined();
  usd = 1;
  await store.refresh();
  expect(store.get()?.result.cost).toEqual({ value: 1, partial: false });
});

it("keeps nothing a stopped read finds, even when its reader answers late", async () => {
  const answers: ((sessions: SessionUsage[]) => void)[] = [];
  const pixel = agent("Pixel");
  const store = todayStore(
    host(
      [pixel],
      () =>
        new Promise<SessionUsage[]>((resolve) => {
          answers.push(resolve);
        }),
    ),
    () => noon,
  );
  void store.refresh();
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  await purgeUsageCache(relayPartition(relayOrigin(pixel.relay), pixel.owner));
  // Read again after the clear: the first read stops.
  const reading = store.refresh();
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[0]?.([session("before the clear", noon, 9)]);
  await Promise.resolve();
  answers[1]?.([session("after", noon, 1)]);
  await reading;
  expect(store.get()?.result.cost).toEqual({ value: 1, partial: false });
});

it("keeps where a session ran only when the owner can read it", async () => {
  const store = todayStore(
    host([agent("Pixel")], async () => [session("s", noon, 1)]),
    () => noon,
  );
  await store.refresh();
  // No reads here say the owner can read `chan`: the cost stays, not where.
  const [kept] = store.get()?.usage[0]?.sessions ?? [];
  expect(kept?.channelId).toBeUndefined();
  expect(store.get()?.result.cost).toEqual({ value: 1, partial: false });
});
