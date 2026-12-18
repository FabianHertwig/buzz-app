import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Agent, Agents } from "../../../features/agents/types";
import type { RelayData } from "../../../features/relay/service";
import type { Credential } from "../session";
import { createTestSession, deferred } from "../test-helpers";
import type { AgentClient, ToolCallClaim } from "./client";
import { createHostedTools } from "./hosted-tools";

const type = "example.provider/hosted";
const agent = {
  key: "agent-key",
  pubkey: "ab".repeat(32),
  relay: "wss://community.example",
  place: "hosted",
  type,
} as unknown as Agent;
const claimed = (lease: string, root: string | null = "root-1") =>
  ({
    id: "call-1",
    turn: "turn-1",
    channel: "channel-1",
    ...(root ? { root } : {}),
    name: "example_tool",
    args: { action: "report" },
    lease,
    deadline: performance.now() + 120_000,
    deadlineAt: Date.now() + 120_000,
    leaseExpiresAt: Date.now() + 30_000,
  }) satisfies ToolCallClaim;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1800000000000);
  vi.stubEnv("VITE_BUZZ_BUILDERLAB_URL", "https://builderlab.example");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function fixture() {
  const session = createTestSession(async () => ({
    revision: "secret",
    account: {
      subject: "user",
      email: "a@example.com",
      canUseRemoteAgents: true,
      canUseBuilderlabDecisions: false,
      canUseHostedTranscription: false,
    },
  }));
  await session.signIn();
  // The server's queue: the call a claim request finds, if any.
  const claimToolCall = vi.fn<
    (
      ...args: Parameters<AgentClient["claimToolCall"]>
    ) => Promise<ToolCallClaim | undefined>
  >(async () => undefined);
  // The tools the server says each agent may call; an older one says none.
  const grants = new Map<string, readonly string[]>();
  const serve = (queue: typeof claimToolCall) => ({
    claimToolCall: async (
      ...args: Parameters<AgentClient["claimToolCall"]>
    ) => {
      const claim = await queue(...args);
      const tools = grants.get(args[0].pubkey);
      return { ...(claim ? { claim } : {}), ...(tools ? { tools } : {}) };
    },
  });
  const settleToolCall = vi.fn<AgentClient["settleToolCall"]>(async () => true);
  const callHostedTool = vi.fn<Agents["callHostedTool"]>(async () => "done");
  const publishToolMessage = vi.fn<AgentClient["publishToolMessage"]>();
  // The sign-in at the agent's own server, when it is not the one in view.
  const server: { credential?: Credential | null } = {};
  const credential = () =>
    server.credential === undefined
      ? session.snapshot().status === "signed-in"
        ? session.credential()
        : undefined
      : (server.credential ?? undefined);
  // One client per server, as the plugin keeps them.
  const client = {
    credential,
    ...serve(claimToolCall),
    settleToolCall,
    publishToolMessage,
  };
  const clientFor = vi.fn((_community: string) => client);
  const tools = createHostedTools(clientFor);
  const turns: { agent: string; state: string; timestamp: number }[] = [];
  const release = vi.fn();
  // Like the real one, taking the first lease notifies its subscribers
  // before `activate` returns.
  const observers = new Set<() => void>();
  const activate = vi.fn(() => {
    for (const observer of observers) observer();
    return release;
  });
  // What the connection knows of its channels, and who watches that.
  const roster = {
    channels: [{ id: "channel-1" }] as object[],
    state: "verified",
    coverage: undefined as "partial" | undefined,
  };
  const rosterWatchers = new Set<() => void>();
  const discover = (
    channels: object[],
    state = "verified",
    coverage?: "partial",
  ) => {
    roster.channels = channels;
    roster.state = state;
    roster.coverage = coverage;
    for (const watcher of rosterWatchers) watcher();
  };
  const connect = () => ({
    channels: {
      list: () => ({
        status: "ready",
        channels: roster.channels,
        ...(roster.coverage ? { coverage: roster.coverage } : {}),
      }),
      subscribeList: (watcher: () => void) => {
        rosterWatchers.add(watcher);
        return () => rosterWatchers.delete(watcher);
      },
    },
    live: {
      snapshot: () => ({ roster: { state: roster.state } }),
      subscribe: (watcher: () => void) => {
        rosterWatchers.add(watcher);
        return () => rosterWatchers.delete(watcher);
      },
    },
    agentActivity: {
      snapshot: () => ({ turns }),
      subscribe: (observer: () => void) => {
        observers.add(observer);
        return () => observers.delete(observer);
      },
      activate,
    },
  });
  let connection = connect();
  const watchers = new Set<() => void>();
  const relay = {
    snapshot: () => ({
      status: "ready",
      cached: false,
      origin: "https://community.example",
      session: connection,
    }),
    subscribe: (watcher: () => void) => {
      watchers.add(watcher);
      return () => watchers.delete(watcher);
    },
  } as unknown as RelayData;
  /** The relay session changes with no state between the two. */
  const reconnect = () => {
    connection = connect();
    for (const watcher of watchers) watcher();
  };
  const listed = [agent];
  const start = () =>
    tools.start({
      agents: {
        snapshot: () => ({ agents: listed }) as never,
        subscribe: () => () => {},
        callHostedTool,
      },
      relay,
      session,
      type,
    });
  return {
    tools,
    session,
    start,
    reconnect,
    clientFor,
    server,
    serve,
    credential,
    discover,
    listed,
    grants,
    turns,
    activate,
    release,
    claimToolCall,
    settleToolCall,
    publishToolMessage,
    callHostedTool,
  };
}

it("runs a claimed call as its agent and settles it under the claim's lease", async () => {
  const h = await fixture();
  h.claimToolCall.mockResolvedValueOnce(claimed("lease-1", null));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.callHostedTool).toHaveBeenCalledWith(
    {
      id: "call-1",
      turn: "turn-1",
      pubkey: agent.pubkey,
      channel: "channel-1",
      name: "example_tool",
      args: { action: "report" },
    },
    expect.any(AbortSignal),
  );
  // The host runs only tools the provider names; the claim named this one.
  // A server that lists no tools grants an agent the ones its claims name.
  expect(h.tools.remote.names).toEqual(["example_tool"]);
  expect(
    h.tools.namesFor({ pubkey: agent.pubkey, community: agent.relay }),
  ).toEqual(["example_tool"]);
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    { pubkey: agent.pubkey, community: agent.relay },
    expect.objectContaining({ id: "call-1", lease: "lease-1" }),
    { text: "done", isError: false },
    expect.any(AbortSignal),
    expect.any(Function),
  );
  stop();
});

it("repeats a lost claim under its id and settles a long call with its newest lease", async () => {
  const h = await fixture();
  const reply = deferred<string>();
  h.callHostedTool.mockReturnValueOnce(reply.promise);
  h.claimToolCall
    .mockRejectedValueOnce(Object.assign(new Error("lost"), { status: 503 }))
    .mockResolvedValueOnce(claimed("lease-1"))
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(claimed("lease-2"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(10_000);
  const ids = h.claimToolCall.mock.calls.map(([, id]) => id);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[1]);
  // The second claim of the running call joins it instead of running again.
  expect(h.callHostedTool).toHaveBeenCalledTimes(1);
  reply.resolve("linked");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ lease: "lease-2" }),
    { text: "linked", isError: false },
    expect.any(AbortSignal),
    expect.any(Function),
  );
  stop();
});

it("reports a tool failure, and leaves a call that sign-out stopped for a later claim", async () => {
  const h = await fixture();
  h.callHostedTool.mockRejectedValueOnce(new Error("No task here"));
  h.claimToolCall.mockResolvedValueOnce(claimed("lease-1"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ lease: "lease-1" }),
    { text: "No task here", isError: true },
    expect.any(AbortSignal),
    expect.any(Function),
  );

  const reply = deferred<string>();
  h.callHostedTool.mockReturnValueOnce(reply.promise);
  h.claimToolCall.mockResolvedValueOnce({
    ...claimed("lease-3"),
    id: "call-2",
  });
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.callHostedTool).toHaveBeenCalledTimes(2);
  h.session.signOut();
  reply.reject(new DOMException("stopped", "AbortError"));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.settleToolCall).toHaveBeenCalledTimes(1);
  stop();
});

it("stops asking a server that has no tool call routes", async () => {
  const h = await fixture();
  h.claimToolCall.mockRejectedValue(
    Object.assign(new Error("missing"), { status: 404 }),
  );
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.claimToolCall).toHaveBeenCalledTimes(1);
  // With no server left to ask, activity is no longer observed.
  expect(h.activate).toHaveBeenCalledTimes(1);
  expect(h.release).toHaveBeenCalledTimes(1);
  stop();
  expect(h.release).toHaveBeenCalledTimes(1);
});

it("learns what each agent may call from its server's answers, before any call", async () => {
  const h = await fixture();
  const other = {
    ...agent,
    key: "other-key",
    pubkey: "cd".repeat(32),
  } as Agent;
  h.listed.push(other);
  h.grants.set(agent.pubkey, ["example_tool"]);
  // The same server serves one agent and not the other.
  h.claimToolCall.mockImplementation(async (who) => {
    if (who.pubkey === other.pubkey)
      throw Object.assign(new Error("missing"), { status: 404 });
    return undefined;
  });
  const first = { pubkey: agent.pubkey, community: agent.relay };
  expect(h.tools.namesFor(first)).toEqual([]);
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  // An answer with no call waiting is enough, under either name of the
  // community.
  expect(h.callHostedTool).not.toHaveBeenCalled();
  expect(h.tools.namesFor(first)).toEqual(["example_tool"]);
  expect(
    h.tools.namesFor({ ...first, community: "https://community.example" }),
  ).toEqual(["example_tool"]);
  // One agent's answer says nothing of another's, nor ends its claims.
  expect(
    h.tools.namesFor({ pubkey: other.pubkey, community: other.relay }),
  ).toEqual([]);
  await vi.advanceTimersByTimeAsync(4000);
  const asked = (pubkey: string) =>
    h.claimToolCall.mock.calls.filter(([who]) => who.pubkey === pubkey).length;
  expect(asked(other.pubkey)).toBe(1);
  expect(asked(agent.pubkey)).toBeGreaterThan(1);
  // The server withdraws the tool, then the sign-in ends.
  h.grants.set(agent.pubkey, []);
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.tools.namesFor(first)).toEqual([]);
  h.grants.set(agent.pubkey, ["example_tool"]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.tools.namesFor(first)).toEqual(["example_tool"]);
  h.session.signOut();
  expect(h.tools.namesFor(first)).toEqual([]);
  stop();
});

it("offers no tool for an agent whose community is not in view", async () => {
  const h = await fixture();
  const other = {
    ...agent,
    key: "other-key",
    pubkey: "cd".repeat(32),
    relay: "wss://other.example",
  } as Agent;
  h.listed.push(other);
  h.grants.set(agent.pubkey, ["example_tool"]);
  h.grants.set(other.pubkey, ["example_tool"]);
  const elsewhere = { pubkey: other.pubkey, community: other.relay };
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  // Its server answered, but its calls are claimed only while it has a turn
  // in view, which a community that is not in view never shows.
  expect(h.claimToolCall).toHaveBeenCalledWith(
    elsewhere,
    expect.any(String),
    expect.any(AbortSignal),
  );
  expect(h.tools.namesFor(elsewhere)).toEqual([]);
  await vi.advanceTimersByTimeAsync(130_000);
  expect(h.tools.namesFor(elsewhere)).toEqual([]);
  expect(
    h.tools.namesFor({ pubkey: agent.pubkey, community: agent.relay }),
  ).toEqual(["example_tool"]);
  stop();
});

it("drops an agent's tools when the sign-in at its own server ends or changes", async () => {
  const h = await fixture();
  const account = h.session.credential().account;
  h.server.credential = { revision: "first", account };
  h.grants.set(agent.pubkey, ["example_tool"]);
  const target = { pubkey: agent.pubkey, community: agent.relay };
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.tools.namesFor(target)).toEqual(["example_tool"]);
  // The sign-in in view stays; only the agent's server signs out.
  h.server.credential = null;
  expect(h.tools.namesFor(target)).toEqual([]);
  // A new sign-in there starts with nothing until its own answer.
  h.server.credential = { revision: "second", account };
  expect(h.tools.namesFor(target)).toEqual([]);
  // An answer to the earlier sign-in arrives late and restores nothing.
  const late = deferred<undefined>();
  h.claimToolCall.mockReturnValueOnce(late.promise);
  await vi.advanceTimersByTimeAsync(2000);
  h.server.credential = { revision: "third", account };
  late.resolve(undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.tools.namesFor(target)).toEqual([]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.tools.namesFor(target)).toEqual(["example_tool"]);
  stop();
});

it("asks an agent again when the sign-in that its server refused has changed", async () => {
  const h = await fixture();
  const account = h.session.credential().account;
  h.server.credential = { revision: "first", account };
  h.claimToolCall.mockRejectedValueOnce(
    Object.assign(new Error("missing"), { status: 404 }),
  );
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(4000);
  expect(h.claimToolCall).toHaveBeenCalledTimes(1);
  h.server.credential = { revision: "second", account };
  h.turns.push({
    agent: agent.pubkey,
    state: "working",
    timestamp: Date.now(),
  });
  h.activate();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.claimToolCall).toHaveBeenCalledTimes(2);
  stop();
});

it("claims again when the connection changes, and runs the call only after its stopped run has ended", async () => {
  const h = await fixture();
  // Like Agents: a call that still runs is joined under its id, whichever
  // signal the repeat carries.
  const live = new Map<string, Promise<string>>();
  const first = deferred<string>();
  let runs = 0;
  h.callHostedTool.mockImplementation((call) => {
    const joined = live.get(call.id);
    if (joined) return joined;
    const result = ++runs === 1 ? first.promise : Promise.resolve("done");
    live.set(call.id, result);
    const end = () => live.delete(call.id);
    result.then(end, end);
    return result;
  });
  h.claimToolCall
    .mockResolvedValueOnce(claimed("lease-1"))
    // The old connection's request ends only when its signal stops it.
    .mockImplementationOnce(
      (_agent, _id, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        ),
    )
    .mockResolvedValueOnce(claimed("lease-2"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.claimToolCall).toHaveBeenCalledTimes(2);
  h.reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.claimToolCall).toHaveBeenCalledTimes(3);
  // The stopped tool still unwinds; the new claim waits for it.
  expect(runs).toBe(1);
  first.reject(new Error("The tool failed as it stopped"));
  await vi.advanceTimersByTimeAsync(0);
  // Its failure is not this claim's result: the call ran again.
  expect(runs).toBe(2);
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ lease: "lease-2" }),
    { text: "done", isError: false },
    expect.any(AbortSignal),
    expect.any(Function),
  );
  stop();
});

it("cuts a result that is over the provider's limit", async () => {
  const h = await fixture();
  h.callHostedTool.mockResolvedValueOnce("é".repeat(20_000));
  h.claimToolCall.mockResolvedValueOnce(claimed("lease-1"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  const text = h.settleToolCall.mock.calls[0]?.[2].text ?? "";
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(32 * 1024);
  expect(text).toMatch(/^é+\n\[Result cut: it was over 32 KiB\.\]$/);
  stop();
});

it("asks again for an unconfirmed message with the same operation until it is confirmed", async () => {
  const h = await fixture();
  const input = {
    pubkey: agent.pubkey,
    community: agent.relay,
    operation: "call-1:0",
    event: { kind: 9, content: "Done", tags: [] },
  };
  const posted = { ...input.event, id: "posted", pubkey: agent.pubkey };
  h.publishToolMessage
    .mockRejectedValueOnce(Object.assign(new Error("pending"), { status: 503 }))
    .mockRejectedValueOnce(Object.assign(new Error("pending"), { status: 503 }))
    .mockResolvedValueOnce(posted as never);
  const stop = new AbortController();
  const result = h.tools.remote.publish({ ...input, signal: stop.signal });
  await vi.advanceTimersByTimeAsync(3000);
  await expect(result).resolves.toBe(posted);
  expect(h.publishToolMessage.mock.calls.map(([sent]) => sent)).toEqual([
    input,
    input,
    input,
  ]);
  // Every attempt went to the server of the message's community.
  expect(h.clientFor.mock.calls).toEqual([[agent.relay]]);

  // A refusal is final, and a stopped call stops asking.
  h.publishToolMessage.mockReset();
  h.publishToolMessage.mockRejectedValueOnce(
    Object.assign(new Error("Not allowed"), { status: 403 }),
  );
  await expect(
    h.tools.remote.publish({ ...input, signal: stop.signal }),
  ).rejects.toThrow("Not allowed");
  h.publishToolMessage.mockRejectedValue(
    Object.assign(new Error("pending"), { status: 503 }),
  );
  const stopped = h.tools.remote.publish({ ...input, signal: stop.signal });
  stopped.catch(() => {});
  await vi.advanceTimersByTimeAsync(1000);
  stop.abort(new DOMException("stopped", "AbortError"));
  await expect(stopped).rejects.toThrow("stopped");
  const asked = h.publishToolMessage.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.publishToolMessage).toHaveBeenCalledTimes(asked);
});

it("sends no post and no result of a running tool after its call's deadline, also when the timer is late", async () => {
  const h = await fixture();
  const reply = deferred<string>();
  h.callHostedTool.mockReturnValueOnce(reply.promise);
  h.claimToolCall.mockResolvedValueOnce(claimed("lease-1"));
  const event = { kind: 9, content: "Done", tags: [["h", "channel-1"]] };
  h.publishToolMessage.mockResolvedValue({
    ...event,
    id: "posted",
    pubkey: agent.pubkey,
  } as never);
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.callHostedTool).toHaveBeenCalledTimes(1);
  // The device sleeps past the deadline: its wall clock moves and no timer
  // has run yet.
  vi.setSystemTime(Date.now() + 200_000);
  const post = (operation: string) =>
    h.tools.remote.publish({
      pubkey: agent.pubkey,
      community: agent.relay,
      operation,
      event,
      signal: new AbortController().signal,
    });
  await expect(post("call-1:0")).rejects.toThrow("The tool call is over.");
  expect(h.publishToolMessage).not.toHaveBeenCalled();
  // A message the host queued has its own lifetime.
  await post("message:example.plugin:1");
  expect(h.publishToolMessage).toHaveBeenCalledTimes(1);
  reply.resolve("done");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.settleToolCall).not.toHaveBeenCalled();
  stop();
});

it("waits for a channel that a roster cut short does not list", async () => {
  const h = await fixture();
  h.discover([], "verified", "partial");
  h.claimToolCall.mockResolvedValueOnce(claimed("lease-1"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(4000);
  expect(h.callHostedTool).not.toHaveBeenCalled();
  expect(h.settleToolCall).not.toHaveBeenCalled();
  h.discover([{ id: "channel-1" }], "verified", "partial");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.callHostedTool).toHaveBeenCalledTimes(1);
  stop();
});

it("asks each agent's own community's server, and a server without the routes stops only its own agents", async () => {
  const h = await fixture();
  const other = {
    ...agent,
    key: "other-key",
    pubkey: "cd".repeat(32),
    relay: "wss://other.example",
  } as Agent;
  h.listed.push(other);
  const old = {
    credential: h.credential,
    claimToolCall: vi.fn<AgentClient["claimToolCall"]>(async () => {
      throw Object.assign(new Error("missing"), { status: 404 });
    }),
    settleToolCall: vi.fn<AgentClient["settleToolCall"]>(),
    publishToolMessage: vi.fn<AgentClient["publishToolMessage"]>(),
  };
  // The other community's server is unknown at first, then known.
  let known = false;
  const pending = {
    ...old,
    claimToolCall: vi.fn<AgentClient["claimToolCall"]>(async () => {
      throw new Error("Still finding this community's server");
    }),
  };
  const current = h.clientFor.getMockImplementation();
  if (!current) throw new Error("Missing fixture client");
  h.clientFor.mockImplementation((community) =>
    community === other.relay ? (known ? old : pending) : current(community),
  );
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(pending.claimToolCall).toHaveBeenCalledTimes(1);
  known = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(old.claimToolCall).toHaveBeenCalledExactlyOnceWith(
    { pubkey: other.pubkey, community: other.relay },

    expect.any(String),
    expect.any(AbortSignal),
  );
  const asked = h.claimToolCall.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(old.claimToolCall).toHaveBeenCalledTimes(1);
  expect(h.claimToolCall.mock.calls.length).toBeGreaterThan(asked);
  expect(
    h.claimToolCall.mock.calls.every(([who]) => who.pubkey === agent.pubkey),
  ).toBe(true);
  stop();
});

it("does not start a call that timed out, and stops a tool at the call's deadline", async () => {
  const h = await fixture();
  let stopped: AbortSignal | undefined;
  h.callHostedTool.mockImplementation(
    (_call, signal) =>
      new Promise((_resolve, reject) => {
        stopped = signal;
        signal?.addEventListener("abort", () =>
          reject(new DOMException("stopped", "AbortError")),
        );
      }),
  );
  h.claimToolCall
    .mockResolvedValueOnce({
      ...claimed("lease-1"),
      deadline: performance.now(),
    })
    .mockImplementationOnce(async () => ({
      ...claimed("lease-2"),
      id: "call-2",
      deadline: performance.now() + 3000,
    }));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.callHostedTool).not.toHaveBeenCalled();
  // A correction of the device's clock does not end the time to ask in.
  const mono = performance.now();
  vi.setSystemTime(Date.now() + 3_600_000);
  expect(performance.now()).toBe(mono);
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.callHostedTool).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(stopped?.aborted).toBe(false);
  // A clock set back does not give the call more time.
  vi.setSystemTime(Date.now() - 3_600_000);
  await vi.advanceTimersByTimeAsync(3000);
  expect(stopped?.aborted).toBe(true);
  expect(h.settleToolCall).not.toHaveBeenCalled();
  // A result whose delivery failed is not sent again after the deadline.
  h.callHostedTool.mockResolvedValueOnce("done");
  h.settleToolCall.mockRejectedValue(
    Object.assign(new Error("lost"), { status: 503 }),
  );
  h.claimToolCall.mockImplementationOnce(async () => ({
    ...claimed("lease-3"),
    id: "call-3",
    deadline: performance.now() + 500,
    deadlineAt: Date.now() + 500,
  }));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(h.settleToolCall).toHaveBeenCalledTimes(1);
  stop();
});

it("reports an image-only reply as an error instead of an empty success", async () => {
  const h = await fixture();
  h.callHostedTool
    .mockResolvedValueOnce({ data: "AAAA", type: "image/png" })
    .mockResolvedValueOnce({
      data: "AAAA",
      type: "image/png",
      text: "A chart",
    });
  h.claimToolCall
    .mockResolvedValueOnce(claimed("lease-1"))
    .mockResolvedValueOnce({ ...claimed("lease-2"), id: "call-2" });
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.settleToolCall.mock.calls.map(([, , result]) => result)).toEqual([
    {
      text: "example_tool returned an image, which a hosted agent cannot receive.",
      isError: true,
    },
    { text: "A chart", isError: false },
  ]);
  stop();
});

it("observes activity while it has agents, and a turn whose end was missed does not keep it asking", async () => {
  const h = await fixture();
  h.turns.push({
    agent: agent.pubkey,
    state: "unknown",
    timestamp: Date.now(),
  });
  const stop = h.start();
  expect(h.activate).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(130_000);
  const asked = h.claimToolCall.mock.calls.length;
  expect(asked).toBeGreaterThan(30);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(h.claimToolCall).toHaveBeenCalledTimes(asked);
  expect(h.release).not.toHaveBeenCalled();
  stop();
  expect(h.release).toHaveBeenCalledTimes(1);
});

it("settles with the server that issued the lease when the community's server changes", async () => {
  const h = await fixture();
  const reply = deferred<string>();
  h.callHostedTool.mockReturnValueOnce(reply.promise);
  h.claimToolCall.mockResolvedValueOnce(claimed("lease-1"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.callHostedTool).toHaveBeenCalledTimes(1);
  // The community's server changes while the tool runs.
  const later = {
    credential: h.credential,
    claimToolCall: vi.fn<AgentClient["claimToolCall"]>(async () => ({})),
    settleToolCall: vi.fn<AgentClient["settleToolCall"]>(async () => true),
    publishToolMessage: vi.fn<AgentClient["publishToolMessage"]>(),
  };
  h.clientFor.mockImplementation(() => later);
  reply.resolve("done");
  await vi.advanceTimersByTimeAsync(0);
  expect(later.settleToolCall).not.toHaveBeenCalled();
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ lease: "lease-1" }),
    { text: "done", isError: false },
    expect.any(AbortSignal),
    expect.any(Function),
  );
  stop();
});

it("waits for the connection to find the call's channel before it runs the tool", async () => {
  const h = await fixture();
  // The connection is ready before its channels are read; until then it
  // has the channel only from cache.
  h.discover([{ id: "channel-1", cached: true }], "pending");
  h.claimToolCall.mockResolvedValueOnce(claimed("lease-1"));
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(5000);
  // A complete read lists no channel until the roster's signer is known.
  h.discover([], "pending");
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.callHostedTool).not.toHaveBeenCalled();
  expect(h.settleToolCall).not.toHaveBeenCalled();
  h.discover([{ id: "channel-1" }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.callHostedTool).toHaveBeenCalledTimes(1);
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ lease: "lease-1" }),
    { text: "done", isError: false },
    expect.any(AbortSignal),
    expect.any(Function),
  );
  // The device sleeps past the deadline while a call waits: the monotonic
  // clock stood still, and the call is over all the same.
  h.discover([{ id: "channel-1", cached: true }], "pending");
  h.claimToolCall.mockImplementationOnce(async () => ({
    ...claimed("lease-2"),
    id: "call-2",
    deadlineAt: Date.now() + 120_000,
  }));
  await vi.advanceTimersByTimeAsync(2000);
  vi.setSystemTime(Date.now() + 3_600_000);
  h.discover([{ id: "channel-1" }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.callHostedTool).toHaveBeenCalledTimes(1);
  stop();
});

it("stops asking when a tool stays pending past its call's deadline", async () => {
  const h = await fixture();
  const reply = deferred<string>();
  h.callHostedTool.mockReturnValueOnce(reply.promise);
  h.claimToolCall.mockResolvedValueOnce({
    ...claimed("lease-1"),
    id: "call-slow",
  });
  const stop = h.start();
  await vi.advanceTimersByTimeAsync(130_000);
  const asked = h.claimToolCall.mock.calls.length;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(h.claimToolCall).toHaveBeenCalledTimes(asked);
  stop();
  reply.resolve("late");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.settleToolCall).not.toHaveBeenCalled();
});

it("waits for a run that an earlier activation of the plugin left to end", async () => {
  const first = await fixture();
  // Like Agents: a call that still runs is joined under its id.
  const live = new Map<string, Promise<string>>();
  const unwinding = deferred<string>();
  let runs = 0;
  const host: Agents["callHostedTool"] = (call) => {
    const joined = live.get(call.id);
    if (joined) return joined;
    const result = ++runs === 1 ? unwinding.promise : Promise.resolve("done");
    live.set(call.id, result);
    const end = () => live.delete(call.id);
    result.then(end, end);
    return result;
  };
  first.callHostedTool.mockImplementation(host);
  first.claimToolCall.mockResolvedValueOnce({
    ...claimed("lease-1"),
    id: "call-kept",
  });
  const disable = first.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(runs).toBe(1);
  disable();

  const second = await fixture();
  second.callHostedTool.mockImplementation(host);
  second.claimToolCall.mockResolvedValueOnce({
    ...claimed("lease-2"),
    id: "call-kept",
  });
  const stop = second.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(runs).toBe(1);
  unwinding.reject(new Error("The tool failed as it stopped"));
  await vi.advanceTimersByTimeAsync(0);
  expect(runs).toBe(2);
  expect(first.settleToolCall).not.toHaveBeenCalled();
  expect(second.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ lease: "lease-2" }),
    { text: "done", isError: false },
    expect.any(AbortSignal),
    expect.any(Function),
  );
  stop();
});
