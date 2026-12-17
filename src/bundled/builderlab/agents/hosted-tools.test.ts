import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Agent, Agents } from "../../../features/agents/types";
import type { RelayData } from "../../../features/relay/service";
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
    deadline: Date.now() + 120_000,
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
  const claimToolCall = vi.fn<AgentClient["claimToolCall"]>(
    async () => undefined,
  );
  const settleToolCall = vi.fn<AgentClient["settleToolCall"]>(async () => true);
  const callHostedTool = vi.fn<Agents["callHostedTool"]>(async () => "done");
  const publishToolMessage = vi.fn<AgentClient["publishToolMessage"]>();
  const clientFor = vi.fn((_community: string) => ({
    claimToolCall,
    settleToolCall,
    publishToolMessage,
  }));
  const tools = createHostedTools(clientFor);
  const connect = () => ({
    agentActivity: {
      snapshot: () => ({ turns: [] }),
      subscribe: () => () => {},
    },
  });
  let connection = connect();
  const watchers = new Set<() => void>();
  const relay = {
    snapshot: () => ({ status: "ready", cached: false, session: connection }),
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
    listed,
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
  expect(h.tools.remote.names).toEqual(["example_tool"]);
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    { pubkey: agent.pubkey, community: agent.relay },
    expect.objectContaining({ id: "call-1", lease: "lease-1" }),
    { text: "done", isError: false },
    expect.any(AbortSignal),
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
  stop();
});

it("claims again when the connection changes with no state between", async () => {
  const h = await fixture();
  const reply = deferred<string>();
  h.callHostedTool.mockReturnValueOnce(reply.promise);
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
  // The stopped run settles nothing, so the call runs again when claimed.
  expect(h.callHostedTool).toHaveBeenCalledTimes(2);
  expect(h.settleToolCall).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ lease: "lease-2" }),
    { text: "done", isError: false },
    expect.any(AbortSignal),
  );
  reply.reject(new DOMException("stopped", "AbortError"));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.settleToolCall).toHaveBeenCalledTimes(1);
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
