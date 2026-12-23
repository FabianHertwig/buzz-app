import { afterEach, expect, it, vi } from "vitest";
import { stopAgentWork, undoAgentAdd } from "./agent-add-undo";

const agent = "a".repeat(64);
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}
const channelId = "channel";
const sent = { messageId: "message", threadRootId: "message" };

afterEach(() => {
  vi.useRealTimers();
});

/** The relay-backed activity a channel reports, with local work rows only. */
function activity() {
  let local: object[] = [];
  const listeners = new Set<() => void>();
  const interrupt = vi.fn(async () => {});
  return {
    interrupt,
    snapshot: () => ({ status: "listening", records: [], turns: [], local }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** The mention reaches the agent and its turn starts. */
    start(messageId: string) {
      local = [
        ...local,
        {
          scope: "scope",
          agent,
          channelId,
          messageId,
          threadRootId: messageId,
          state: "working",
          startedAt: 1,
          stoppable: true,
        },
      ];
      for (const listener of listeners) listener();
    },
    listeners,
  };
}

function administration() {
  const roles: Record<string, string> = { [agent]: "bot" };
  let operation: object | undefined;
  return {
    run: vi.fn(async (_channel: string, change: { pubkey: string }) => {
      delete roles[change.pubkey];
      operation = { change, status: "confirmed" };
    }),
    refresh: vi.fn(async () => {}),
    snapshot: () => ({ status: "ready", authority: { roles }, operation }),
    roles,
  };
}

it("Undo removes the agent and stops the turn its mention starts after Undo", async () => {
  const work = activity();
  const admin = administration();
  await undoAgentAdd(
    { agentActivity: work, memberAdministration: admin } as never,
    undefined,
    channelId,
    agent,
    sent,
  );
  expect(admin.run).toHaveBeenCalledWith(channelId, {
    pubkey: agent,
    expectedRole: "bot",
    role: "remove",
  });
  expect(admin.roles).toEqual({});
  // Nothing ran yet; the mention was still on its way. The agent's other
  // work in the channel isn't this send's.
  work.start("other");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(work.interrupt).not.toHaveBeenCalled();
  work.start("message");
  await vi.waitFor(() =>
    expect(work.interrupt).toHaveBeenCalledWith(agent, channelId, "message"),
  );
  expect(work.interrupt).toHaveBeenCalledOnce();
});

it("tries a stop that found nothing running again only on new activity, a bounded number of times", async () => {
  const work = activity();
  work.interrupt.mockResolvedValue(false as never);
  work.start("message");
  const dispose = stopAgentWork(
    work as never,
    undefined,
    agent,
    channelId,
    sent,
  );
  await vi.waitFor(() => expect(work.interrupt).toHaveBeenCalledOnce());
  // The same snapshot is never retried on its own.
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(work.interrupt).toHaveBeenCalledOnce();
  for (let index = 0; index < 5; index++) {
    for (const listener of work.listeners) listener();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(work.interrupt).toHaveBeenCalledTimes(3);
  dispose();
});

it("looks again when the activity changes while a stop is still in flight", async () => {
  const work = activity();
  const first = deferred<boolean>();
  work.interrupt
    .mockReturnValueOnce(first.promise as never)
    .mockResolvedValue(true as never);
  work.start("message");
  const dispose = stopAgentWork(
    work as never,
    undefined,
    agent,
    channelId,
    sent,
  );
  await vi.waitFor(() => expect(work.interrupt).toHaveBeenCalledOnce());
  // The turn registers while the first stop is still out, which then finds
  // nothing running.
  for (const listener of work.listeners) listener();
  first.resolve(false);
  await vi.waitFor(() => expect(work.interrupt).toHaveBeenCalledTimes(2));
  dispose();
});

it("stops watching for the agent's work once the Undo window ends", () => {
  vi.useFakeTimers();
  const work = activity();
  stopAgentWork(work as never, undefined, agent, channelId, sent, 1_000);
  expect(work.listeners.size).toBe(1);
  vi.advanceTimersByTime(1_000);
  expect(work.listeners.size).toBe(0);
  work.start("message");
  expect(work.interrupt).not.toHaveBeenCalled();
});

it("Undo reports a removal the relay refused and stops nothing more", async () => {
  const work = activity();
  const admin = administration();
  admin.run.mockRejectedValueOnce(new Error("Only owners can remove this."));
  await expect(
    undoAgentAdd(
      { agentActivity: work, memberAdministration: admin } as never,
      undefined,
      channelId,
      agent,
      sent,
    ),
  ).rejects.toThrow("Only owners can remove this.");
  // The agent stays a member, so its turn is its own again.
  expect(work.listeners.size).toBe(0);
  work.start("message");
  expect(work.interrupt).not.toHaveBeenCalled();
});

it("Undo says a removal the channel's membership authority must decide was requested", async () => {
  const work = activity();
  const admin = administration();
  const removal = { pubkey: agent, expectedRole: "bot", role: "remove" };
  admin.run.mockResolvedValueOnce(undefined);
  const ready = admin.snapshot();
  await expect(
    undoAgentAdd(
      {
        agentActivity: work,
        memberAdministration: {
          ...admin,
          snapshot: () => ({
            ...ready,
            operation: { change: removal, status: "requested" },
          }),
        },
      } as never,
      undefined,
      channelId,
      agent,
      sent,
    ),
  ).rejects.toThrow(/requested/i);
  // The agent is still a member, so its turn is its own.
  expect(work.listeners.size).toBe(0);
});
