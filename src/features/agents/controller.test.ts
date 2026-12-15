import { afterEach, expect, it, vi } from "vitest";
import type { RelayEvent } from "../relay/events";
import {
  type AgentController,
  type ControllerDecision,
  type ControllerInput,
  Controllers,
  decide,
} from "./controller";
import { bundledOwner } from "../../plugins/provenance";
import { setup } from "./service-setup";
import { agentControllers } from "./service";
import { CONTROLLER_PREFIX, recordKey } from "./store";
import { bot, channel, event, viewer } from "./service-testing";
import { fileStore } from "./state";
import { memoryStorage } from "./test-fakes";
import { eventDto } from "../relay/events";
import { keypair, message } from "../relay/testing";

afterEach(() => vi.useRealTimers());

/** The agents service as the Attention tab, a bundled plugin, sees it. */
const chooser = (harness: Awaited<ReturnType<typeof setup>>) =>
  harness.ctx.extend({
    pluginOwner: bundledOwner({ id: "buzz.watching", revision: "bundled" }),
  }).agents;

/** A message the echo type's default watch matches. */
const deploy = (id: string, patch: Partial<RelayEvent> = {}) =>
  event(id, {
    content: "deploy",
    ...patch,
    tags: [["h", channel], ["t", "deploy"], ...(patch.tags ?? [])],
  });

function controller(
  answer: (
    input: ControllerInput,
  ) => ControllerDecision | Promise<ControllerDecision>,
) {
  const route = vi.fn(answer);
  return {
    route,
    controller: {
      id: "test.controller",
      title: "Test",
      route,
    } as AgentController,
  };
}

async function agentWith(answer: Parameters<typeof controller>[0]) {
  const harness = await setup();
  const { route, controller: added } = controller(answer);
  agentControllers(harness.service).add(added);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, added.id);
  return { ...harness, route };
}

it("drops a watch's wake its controller drops, and starts no turn", async () => {
  const { emit, run, route } = await agentWith(() => ({ type: "drop" }));
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  expect(route.mock.calls[0]?.[0].trigger).toMatchObject({
    type: "watch",
    slug: "watch/channel",
  });
  expect(route.mock.calls[0]?.[0].agent.relay).toMatch(/^wss?:\/\//);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(run).not.toHaveBeenCalled();
});

it("starts the turn a controller asks for, with its note", async () => {
  const { emit, run } = await agentWith(() => ({
    type: "turn",
    note: "routed",
  }));
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
    type: "watch",
    slug: "watch/channel",
  });
});

it("goes on as before when the controller says default or fails", async () => {
  const { emit, run, route } = await agentWith(() => {
    throw new Error("broken");
  });
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(route).toHaveBeenCalledTimes(1);
});

it("handles a wake without a turn when the controller handled it", async () => {
  const { emit, run, route } = await agentWith(() => ({
    type: "handled",
    summary: "done",
  }));
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(run).not.toHaveBeenCalled();
});

it("routes the owner's mention through the controller", async () => {
  const { emit, run, route } = await agentWith(({ trigger }) =>
    trigger.type === "mention" ? { type: "turn" } : { type: "drop" },
  );
  emit({
    events: [
      event("m", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(route.mock.calls[0]?.[0].trigger.type).toBe("mention");
  expect(run.mock.calls[0]?.[0].trigger.type).toBe("mention");
});

it("asks no controller for an agent that chose none, or one not registered", async () => {
  const harness = await setup();
  const { route, controller: added } = controller(() => ({ type: "drop" }));
  agentControllers(harness.service).add(added);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, "not.registered");
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(route).not.toHaveBeenCalled();
  expect(harness.service.find(bot)?.controller).toBe("not.registered");
  await chooser(harness).setController?.(bot, null);
  expect(harness.service.find(bot)).not.toHaveProperty("controller");
});

it("asks no controller while Attention is off, and keeps the choice", async () => {
  const harness = await agentWith(() => ({ type: "drop" }));
  await harness.watching?.dispose();
  harness.emit({
    events: [
      event("m", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(harness.route).not.toHaveBeenCalled();
  expect(harness.service.find(bot)?.controller).toBeDefined();
});

it("lets only Buzz itself choose an agent's controller", async () => {
  const harness = await setup();
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await expect(
    harness.plugin.agents.setController?.(bot, "test.controller"),
  ).rejects.toThrow(/Only Buzz itself/);
  // Nor a scope with no owner at all.
  await expect(
    harness.service.setController(bot, "test.controller"),
  ).rejects.toThrow(/Only Buzz itself/);
  expect(harness.service.find(bot)).not.toHaveProperty("controller");
});

it("keeps the choice outside the agent's record, which older builds rewrite", async () => {
  const harness = await setup();
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, "test.controller");
  expect(harness.storage.get(recordKey(bot))).not.toContain("test.controller");
  expect(harness.storage.get(`${CONTROLLER_PREFIX}${bot}`)).toBe(
    "test.controller",
  );
  expect(harness.service.find(bot)?.controller).toBe("test.controller");
});

it("keeps only an answer's own fields, so it can't pass for the host's turn", async () => {
  const input = {
    agent: { key: bot, name: "Echo", pubkey: bot, relay: "wss://example.com" },
    trigger: { type: "mention", event: event("m") } as const,
  };
  const posing = {
    id: "posing",
    title: "Posing",
    route: () =>
      ({ type: "turn", note: "hi", fallback: true }) as ControllerDecision,
  };
  await expect(
    decide(posing, input, new AbortController().signal),
  ).resolves.toEqual({ type: "turn", note: "hi" });
});

it("ignores an answer held behind an earlier wake once the owner chooses again", async () => {
  let first!: (decision: ControllerDecision) => void;
  let asked = 0;
  const harness = await agentWith(() => {
    asked += 1;
    return asked === 1
      ? new Promise<ControllerDecision>((resolve) => (first = resolve))
      : { type: "drop" };
  });
  harness.emit({ events: [deploy("w1")] });
  await vi.waitFor(() => expect(first).toBeDefined());
  harness.emit({ events: [deploy("w2")] });
  await vi.waitFor(() => expect(asked).toBe(2));
  // The second wake's drop waits behind the first; the owner chooses the
  // same controller again meanwhile.
  const id = harness.service.find(bot)?.controller ?? "";
  await chooser(harness).setController?.(bot, id);
  first({ type: "drop" });
  // Neither answer applies: both wakes go on as built in.
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(2));
});

it("keeps the host's turn for a stale answer from a controller that acted", async () => {
  let first!: (decision: ControllerDecision) => void;
  let asked = 0;
  const harness = await agentWith(({ acted }) => {
    asked += 1;
    if (asked === 1)
      return new Promise<ControllerDecision>((resolve) => (first = resolve));
    acted?.("send");
    return { type: "handled" };
  });
  harness.emit({ events: [deploy("w1")] });
  await vi.waitFor(() => expect(first).toBeDefined());
  harness.emit({ events: [deploy("w2")] });
  await vi.waitFor(() => expect(asked).toBe(2));
  const id = harness.service.find(bot)?.controller ?? "";
  await chooser(harness).setController?.(bot, id);
  first({ type: "drop" });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(2));
  const notes = harness.run.mock.calls.flatMap(
    ([delivery]) => delivery.agent.notes?.(channel) ?? [],
  );
  expect(notes.join("\n")).toMatch(/calling send/);
});

it("keeps what a controller called with its answer, for when it goes stale", async () => {
  const input = {
    agent: { key: bot, name: "Echo", pubkey: bot, relay: "wss://example.com" },
    trigger: { type: "mention", event: event("m") } as const,
  };
  const acting = {
    id: "acting",
    title: "Acting",
    route: ({ acted }: ControllerInput) => {
      acted?.("send");
      return { type: "handled" } as const;
    },
  };
  const decided = await decide(acting, input, new AbortController().signal);
  expect(decided).toMatchObject({
    type: "handled",
    ifStale: { type: "turn", fallback: true },
  });
});

it("treats a slow or invalid answer as default", async () => {
  const input = {
    agent: { key: bot, name: "Echo", pubkey: bot, relay: "wss://example.com" },
    trigger: { type: "mention", event: event("m") } as const,
  };
  const never = {
    id: "slow",
    title: "Slow",
    route: () => new Promise<never>(() => {}),
  };
  await expect(
    decide(never, input, new AbortController().signal, 10),
  ).resolves.toEqual({
    type: "default",
  });
  const odd = {
    id: "odd",
    title: "Odd",
    route: () => ({ type: "launch" }) as never,
  };
  await expect(
    decide(odd, input, new AbortController().signal),
  ).resolves.toEqual({
    type: "default",
  });
});

it("refuses a second controller with the same id, and forgets one removed", () => {
  const controllers = new Controllers();
  const one = {
    id: "a",
    title: "A",
    route: () => ({ type: "default" }) as const,
  };
  const remove = controllers.add(one);
  expect(() => controllers.add({ ...one })).toThrow(/already registered/);
  remove();
  expect(controllers.get("a")).toBeUndefined();
});

it("gives every watch its catch-up while its controller holds a classified one", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Math.floor(Date.now() / 1000);
  const harness = await agentWith(
    () => new Promise<ControllerDecision>(() => {}),
  );
  const watch = {
    type: "event",
    enabled: true,
    since: 1,
    channels: [channel],
    kinds: [9],
  };
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/classified": {
        ...watch,
        interest_id: "a",
        classifier: { questions: { any: { question: "Is it a message?" } } },
      },
      "watch/plain": { ...watch, interest_id: "b" },
    } as never,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.setSystemTime((now + 120) * 1000);
  // Missed while the socket was down: the classified watch's catch-up holds
  // a call for each, all its controller may decide at once.
  const author = keypair();
  for (let i = 0; i < 32; i++)
    harness.history.push(
      eventDto(message(author, channel, `m${i}`, now + 10 + i)),
    );
  harness.recover();
  await vi.waitFor(() =>
    expect(
      new Set(
        harness.route.mock.calls.map(
          ([input]) => (input.trigger as { slug?: string }).slug,
        ),
      ),
    ).toEqual(new Set(["watch/classified", "watch/plain"])),
  );
});

const mention = (id: string) =>
  event(id, {
    pubkey: viewer,
    tags: [
      ["h", channel],
      ["p", bot],
    ],
  });

it.each(["handled", "drop"] as const)(
  "shows a mention its controller answered %s as done, so what waits on it goes on",
  async (type) => {
    const harness = await agentWith(() =>
      type === "drop"
        ? { type, reason: "Not for me." }
        : { type, summary: "Answered." },
    );
    harness.emit({ events: [mention("m1")] });
    // Queued Solo follow-ups send once a request's row is done.
    await vi.waitFor(() =>
      expect(
        harness.activity.reader
          .work()
          .find((row) => row.messageId.startsWith("m1"))?.state,
      ).toBe("done"),
    );
    expect(harness.run).not.toHaveBeenCalled();
  },
);

it("shows a handled mention as done when its own decision reclaimed the agent", async () => {
  const harness = await agentWith(() => ({
    type: "handled",
    summary: "Answered.",
  }));
  // An idle drain's claim fails; the mention's decision claims it back.
  harness.native.claim.mockResolvedValueOnce(false);
  await harness.service.save(bot, { attentionEnabled: true } as never);
  await vi.waitFor(() => expect(harness.native.claim).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  harness.emit({ events: [mention("m1")] });
  await vi.waitFor(() =>
    expect(
      harness.activity.reader
        .work()
        .find((row) => row.messageId.startsWith("m1"))?.state,
    ).toBe("done"),
  );
  expect(harness.run).not.toHaveBeenCalled();
});

it("ends a mention its controller has no room to decide with the busy error, even before a drain after a reclaim", async () => {
  const answers = new Map<string, (decision: ControllerDecision) => void>();
  const harness = await agentWith(
    ({ trigger }) =>
      new Promise<ControllerDecision>((resolve) => {
        if (trigger.type === "mention") answers.set(trigger.event.id, resolve);
      }),
  );
  // An idle drain's claim fails; the mentions' decisions claim it back.
  harness.native.claim.mockResolvedValueOnce(false);
  await harness.service.save(bot, { attentionEnabled: true } as never);
  await vi.waitFor(() => expect(harness.native.claim).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Every mention slot holds a decision.
  harness.emit({
    events: Array.from({ length: 40 }, (_, i) => mention(`h${i}`)),
  });
  await vi.waitFor(() => expect(harness.route).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(harness.route.mock.calls.length).toBeLessThan(40);
  harness.emit({ events: [mention("full")] });
  // Ended with an error, so what waits on it goes on.
  const row = () =>
    harness.activity.reader
      .work()
      .find((item) => item.messageId.startsWith("full"));
  await vi.waitFor(() => expect(row()?.state).toBe("error"));
  // Retried while there's no room and custody is only uncertain: refused,
  // with no new row, and the same Retry works once both recover.
  const failed = row();
  if (!failed) throw new Error("No row");
  // A watch wake's decision claim errors: custody is only uncertain.
  const claims = harness.native.claim.mock.calls.length;
  // The next claim, a drain's, waits: nothing confirms custody meanwhile.
  let reclaim!: (held: boolean) => void;
  harness.native.claim
    .mockRejectedValueOnce(new Error("busy"))
    .mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (reclaim = resolve)),
    );
  harness.emit({ events: [deploy("w1")] });
  await vi.waitFor(() =>
    expect(harness.native.claim.mock.calls.length).toBeGreaterThan(claims),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(() =>
    harness.activity.reader.retry?.({
      scope: failed.scope,
      agent: failed.agent,
      messageId: failed.messageId,
    }),
  ).toThrow(/busy/);
  // The waiting claim confirms custody again.
  await vi.waitFor(() => expect(reclaim).toBeDefined());
  reclaim(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Room again, its Retry goes to its controller in its place, as when
  // it came: it starts nothing ahead of those still deciding.
  const [oldest] = answers.values();
  oldest?.({ type: "drop", reason: "Not for me." });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const found = row();
  if (!found) throw new Error("No row");
  const asked = harness.route.mock.calls.length;
  await harness.activity.reader.retry?.({
    scope: found.scope,
    agent: found.agent,
    messageId: found.messageId,
  });
  await vi.waitFor(() =>
    expect(harness.route.mock.calls.length).toBe(asked + 1),
  );
  // A second click on the same failed attempt starts nothing more.
  expect(() =>
    harness.activity.reader.retry?.({
      scope: found.scope,
      agent: found.agent,
      messageId: found.messageId,
    }),
  ).toThrow(/already retrying/);
  expect(harness.route).toHaveBeenLastCalledWith(
    expect.objectContaining({
      trigger: expect.objectContaining({
        event: expect.objectContaining({ id: found.messageId }),
      }),
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  // No mention ran ahead of those still deciding.
  expect(
    harness.run.mock.calls.filter(
      ([delivery]) => delivery.trigger.type === "mention",
    ),
  ).toEqual([]);
});

it("shows a handled mention as done though a later claim failed for a moment", async () => {
  let answer: ((decision: ControllerDecision) => void) | undefined;
  const harness = await agentWith(({ trigger }) =>
    trigger.type === "mention" && trigger.event.id.startsWith("a")
      ? new Promise<ControllerDecision>((resolve) => (answer = resolve))
      : new Promise<ControllerDecision>(() => {}),
  );
  harness.emit({ events: [mention("a1")] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  // Another mention's claim errors: custody is only uncertain.
  harness.native.claim.mockRejectedValueOnce(new Error("busy"));
  harness.emit({ events: [mention("b1")] });
  await vi.waitFor(() =>
    expect(harness.native.claim.mock.calls.length).toBeGreaterThan(1),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  answer?.({ type: "handled", summary: "Answered." });
  await vi.waitFor(() =>
    expect(
      harness.activity.reader
        .work()
        .find((row) => row.messageId.startsWith("a1"))?.state,
    ).toBe("done"),
  );
});

it("leaves one Retry for a request whose retry found no room and got a row of its own", async () => {
  const harness = await agentWith(
    () => new Promise<ControllerDecision>(() => {}),
  );
  // Every mention slot holds a decision.
  harness.emit({
    events: Array.from({ length: 40 }, (_, i) => mention(`h${i}`)),
  });
  await vi.waitFor(() => expect(harness.route).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 20));
  harness.emit({ events: [mention("full")] });
  const failed = () =>
    harness.activity.reader
      .work()
      .find((item) => item.messageId.startsWith("full"));
  await vi.waitFor(() => expect(failed()?.state).toBe("error"));
  const row = failed();
  if (!row) throw new Error("No row");
  const retry = () =>
    harness.activity.reader.retry?.({
      scope: row.scope,
      agent: row.agent,
      messageId: row.messageId,
    });
  // Refused with custody confirmed: the retry ends with a row of its own,
  // which replaces the first, so one Retry is left for the message.
  expect(retry).toThrow(/busy/);
  expect(
    harness.activity.reader
      .work()
      .filter((item) => item.messageId === row.messageId),
  ).toHaveLength(1);
  expect(failed()).not.toBe(row);
});

it("keeps the host's warning with a live mention's retry, beside its new note", async () => {
  let asked = 0;
  const harness = await agentWith(async ({ acted }) => {
    asked += 1;
    if (asked > 1) return { type: "turn", note: "New instruction." };
    // It acts, then fails.
    acted?.("send");
    throw new Error("broken");
  });
  harness.run.mockRejectedValueOnce(new Error("turn failed"));
  harness.emit({ events: [mention("m1")] });
  const row = () =>
    harness.activity.reader
      .work()
      .find((item) => item.messageId.startsWith("m1"));
  await vi.waitFor(() => expect(row()?.state).toBe("error"));
  const failed = row();
  if (!failed) throw new Error("No row");
  await harness.activity.reader.retry?.({
    scope: failed.scope,
    agent: failed.agent,
    messageId: failed.messageId,
  });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(2));
  const notes =
    harness.run.mock.calls[1]?.[0].agent.notes?.(channel)?.join("\n") ?? "";
  expect(notes).toMatch(/calling send/);
  expect(notes).toMatch(/New instruction\./);
});

it("drops the previous attempt's controller instruction from a retry", async () => {
  let asked = 0;
  const harness = await agentWith(async ({ acted }) => {
    asked += 1;
    if (asked === 1)
      return { type: "turn", note: "Send the confirmation now." };
    // On the retry it sends, then fails.
    acted?.("send");
    throw new Error("broken");
  });
  harness.run.mockRejectedValueOnce(new Error("turn failed"));
  harness.emit({ events: [mention("m1")] });
  const row = () =>
    harness.activity.reader
      .work()
      .find((item) => item.messageId.startsWith("m1"));
  await vi.waitFor(() => expect(row()?.state).toBe("error"));
  const failed = row();
  if (!failed) throw new Error("No row");
  await harness.activity.reader.retry?.({
    scope: failed.scope,
    agent: failed.agent,
    messageId: failed.messageId,
  });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(2));
  const notes =
    harness.run.mock.calls[1]?.[0].agent.notes?.(channel)?.join("\n") ?? "";
  // Only the warning: the old instruction would send again.
  expect(notes).toMatch(/calling send/);
  expect(notes).not.toMatch(/Send the confirmation now/);
});

it("frees a retry whose decision found another copy holding the agent", async () => {
  let asked = 0;
  const harness = await agentWith(() => {
    asked += 1;
    return { type: "turn" };
  });
  harness.run.mockRejectedValueOnce(new Error("turn failed"));
  harness.emit({ events: [mention("m1")] });
  const row = () =>
    harness.activity.reader
      .work()
      .find((item) => item.messageId.startsWith("m1"));
  await vi.waitFor(() => expect(row()?.state).toBe("error"));
  const failed = row();
  if (!failed) throw new Error("No row");
  const retry = () =>
    harness.activity.reader.retry?.({
      scope: failed.scope,
      agent: failed.agent,
      messageId: failed.messageId,
    });
  // The retry's decision finds another copy holding the agent; the next
  // claim holds it again.
  harness.native.claim.mockResolvedValueOnce(false);
  retry();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const before = asked;
  // Nothing replays on its own, and the same Retry works again.
  expect(harness.run).toHaveBeenCalledTimes(1);
  expect(retry).not.toThrow();
  await vi.waitFor(() => expect(asked).toBe(before + 1));
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(2));
});

it("asks no controller while another copy of Buzz holds the agent", async () => {
  const harness = await agentWith(() => ({ type: "handled" }));
  harness.native.claim.mockResolvedValue(false);
  harness.emit({ events: [deploy("w"), mention("m")] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(harness.route).not.toHaveBeenCalled();
  expect(harness.run).not.toHaveBeenCalled();
});

it("keeps a mention whose custody was uncertain, as without a controller", async () => {
  const harness = await agentWith(() => ({ type: "handled" }));
  harness.native.claim.mockRejectedValueOnce(new Error("busy"));
  harness.emit({ events: [mention("m1")] });
  // Built-in delivery once custody is known.
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(harness.route).not.toHaveBeenCalled();
});

it("stops a controller the owner chooses again at once, and its wake goes on as built in", async () => {
  let stopped: AbortSignal | undefined;
  const harness = await agentWith(({ signal }) => {
    stopped = signal;
    return new Promise<ControllerDecision>(() => {});
  });
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(stopped).toBeDefined());
  const id = harness.service.find(bot)?.controller ?? "";
  await chooser(harness).setController?.(bot, id);
  expect(stopped?.aborted).toBe(true);
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
});

it("still delivers a mention whose decision a harness change stopped", async () => {
  const identities: import("./native").AgentIdentity[] = [];
  const harness = await setup({ identities });
  const { route, controller: added } = controller(
    ({ signal }) =>
      new Promise<ControllerDecision>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("stopped"))),
      ),
  );
  agentControllers(harness.service).add(added);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, added.id);
  harness.emit({ events: [mention("m1")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  const identity = identities[0];
  if (!identity) throw new Error("Missing native identity");
  // Its runs end, as when its harness or protection changes.
  identities[0] = { ...identity, protectionRevision: 1 };
  await harness.service.refresh();
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(harness.run.mock.calls[0]?.[0].trigger.type).toBe("mention");
});

it("keeps arrival order when an earlier wake goes on to its classifier", async () => {
  const harness = await agentWith(({ trigger }) =>
    trigger.type === "watch" && trigger.event.content === "a"
      ? { type: "default" }
      : { type: "turn" },
  );
  await harness.service.save(bot, {
    attention: {
      "watch/channel": null,
      "watch/classified": {
        type: "event",
        interest_id: "default",
        enabled: true,
        since: 1,
        channels: [channel],
        kinds: [9],
        classifier: { questions: { any: { question: "Is it a message?" } } },
      },
    } as never,
  });
  harness.emit({
    events: [
      event("a", { content: "a", created_at: 101 }),
      event("b", { content: "b", created_at: 102 }),
    ],
  });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(2));
  expect(
    harness.run.mock.calls.map(
      ([delivery]) =>
        (delivery.trigger as { event?: RelayEvent }).event?.content,
    ),
  ).toEqual(["a", "b"]);
});

it("never runs a wake whose Interest paused while its controller decided", async () => {
  let answer!: (decision: ControllerDecision) => void;
  let stopped: AbortSignal | undefined;
  const harness = await agentWith(({ signal }) => {
    stopped = signal;
    return new Promise<ControllerDecision>((resolve) => (answer = resolve));
  });
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  const interest = harness.service.find(bot)?.attention["interest/default"];
  if (interest?.value.type !== "interest") throw new Error("fixture");
  await harness.service.save(bot, {
    attention: { "interest/default": { ...interest.value, paused: true } },
  });
  // Stopped once the pause is saved, not at the next change.
  expect(stopped?.aborted).toBe(true);
  await harness.service.save(bot, {
    attention: { "interest/default": { ...interest.value, paused: false } },
  });
  answer({ type: "turn" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(harness.run).not.toHaveBeenCalled();
});

it("keeps the saved controller in force until a new choice is saved", async () => {
  let fail: ((error: Error) => void) | undefined;
  const storage = fileStore(new Map(), (key) =>
    key.startsWith(CONTROLLER_PREFIX)
      ? new Promise<void>((_, reject) => (fail = reject))
      : Promise.resolve(),
  );
  const harness = await setup({ storage });
  await harness.service.create({ type: "example/echo", name: "Echo" });
  const choosing = chooser(harness).setController?.(bot, "test.controller");
  await vi.waitFor(() => expect(fail).toBeDefined());
  await harness.service.refresh();
  expect(harness.service.find(bot)).not.toHaveProperty("controller");
  fail?.(new Error("disk full"));
  await expect(choosing).rejects.toThrow(/disk full/);
  await harness.service.refresh();
  expect(harness.service.find(bot)).not.toHaveProperty("controller");
});

it("puts a controller's note in a standalone turn's prompt", async () => {
  const prompts: (string | undefined)[] = [];
  const harness = await setup({
    runOnce: async (turn) => {
      prompts.push(await turn.prompt());
      return { ok: true };
    },
  });
  const { controller: added } = controller(() => ({
    type: "turn",
    note: "The controller already posted the deploy notice.",
  }));
  agentControllers(harness.service).add(added);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, added.id);
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(prompts).toHaveLength(1));
  expect(prompts[0]).toContain(
    "The controller already posted the deploy notice.",
  );
});

/** Storage whose saved controller choice for `bot` reads as `read` says,
 * whatever this program loaded. */
function savedChoice(read: () => Promise<string | null>) {
  const key = `${CONTROLLER_PREFIX}${bot}`;
  const inner = memoryStorage();
  return {
    key,
    inner,
    storage: {
      ...inner,
      read: (k: string) => (k === key ? read() : inner.read(k)),
    },
  };
}

it("asks no controller the saved choice no longer names, though the copy loaded still does", async () => {
  // Another copy cleared the choice: what this copy loaded still names it.
  const { key, inner, storage } = savedChoice(async () => null);
  await inner.set(key, "test.controller");
  const harness = await setup({ storage });
  const { route, controller: added } = controller(() => ({ type: "drop" }));
  agentControllers(harness.service).add(added);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  harness.emit({ events: [mention("m")] });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(route).not.toHaveBeenCalled();
});

it("asks no controller while the saved choice can't be read, and reads it again next time", async () => {
  let reads = 0;
  const { key, inner, storage } = savedChoice(async () => {
    reads += 1;
    if (reads === 1) throw new Error("disk busy");
    return "test.controller";
  });
  await inner.set(key, "test.controller");
  const harness = await setup({ storage });
  const { route, controller: added } = controller(() => ({ type: "drop" }));
  agentControllers(harness.service).add(added);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  harness.emit({ events: [mention("m1")] });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(route).not.toHaveBeenCalled();
  harness.emit({ events: [mention("m2")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
});

it("keeps a choice saved here while an older read of it was still out", async () => {
  let release!: (value: string | null) => void;
  let held = true;
  const { key, inner, storage } = savedChoice(() =>
    held
      ? new Promise((resolve) => (release = resolve))
      : inner.read(`${CONTROLLER_PREFIX}${bot}`),
  );
  const harness = await setup({ storage });
  const { route, controller: added } = controller(() => ({ type: "drop" }));
  agentControllers(harness.service).add(added);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, added.id);
  harness.emit({ events: [mention("m1")] });
  await vi.waitFor(() => expect(release).toBeDefined());
  // The owner chooses again while that read is out; it then answers with
  // what was saved before.
  await chooser(harness).setController?.(bot, null);
  await chooser(harness).setController?.(bot, added.id);
  held = false;
  release(null);
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(harness.service.find(bot)?.controller).toBe(added.id);
  expect(inner.get(key)).toBe(added.id);
  harness.emit({ events: [mention("m2")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
});

it("stops a decision once this copy lets the agent go", async () => {
  let stopped: AbortSignal | undefined;
  const harness = await agentWith(({ signal }) => {
    stopped = signal;
    return new Promise<ControllerDecision>(() => {});
  });
  harness.emit({ events: [mention("m")] });
  await vi.waitFor(() => expect(stopped).toBeDefined());
  harness.connect(false);
  await vi.waitFor(() => expect(stopped?.aborted).toBe(true));
});

it("stops a removed controller's decisions at once, and none comes back with it", async () => {
  let answer!: (decision: ControllerDecision) => void;
  let stopped: AbortSignal | undefined;
  const harness = await setup();
  const { route, controller: added } = controller(({ signal }) => {
    stopped = signal;
    return new Promise<ControllerDecision>((resolve) => (answer = resolve));
  });
  const remove = agentControllers(harness.service).add(added);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, added.id);
  harness.emit({ events: [mention("m")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  remove();
  expect(stopped?.aborted).toBe(true);
  // The same controller back before its answer: the old decision has no say.
  agentControllers(harness.service).add(added);
  answer({ type: "drop" });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(harness.run.mock.calls[0]?.[0].trigger.type).toBe("mention");
});

it("asks no controller while a new choice is still saving", async () => {
  let release!: () => void;
  let hold = false;
  const storage = fileStore(new Map(), (key) =>
    hold && key.startsWith(CONTROLLER_PREFIX)
      ? new Promise<void>((resolve) => (release = resolve))
      : Promise.resolve(),
  );
  const harness = await setup({ storage });
  const route = vi.fn(() => ({ type: "drop" }) as const);
  const added = { id: "test.controller", title: "Test", route };
  agentControllers(harness.service).add(added);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, added.id);
  // Choosing again, held while it saves.
  hold = true;
  const choosing = chooser(harness).setController?.(bot, null);
  await vi.waitFor(() => expect(release).toBeDefined());
  harness.emit({ events: [mention("m")] });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(route).not.toHaveBeenCalled();
  release();
  await choosing;
});

it("keeps a mention no controller decides behind one still deciding", async () => {
  const harness = await agentWith(
    ({ signal }) =>
      new Promise<ControllerDecision>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("stopped"))),
      ),
  );
  harness.emit({ events: [mention("a")] });
  await vi.waitFor(() => expect(harness.route).toHaveBeenCalledTimes(1));
  // The owner goes back to built-in delivery; the next mention is no
  // controller's, and still follows the first.
  await chooser(harness).setController?.(bot, null);
  harness.emit({ events: [mention("b")] });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(2));
  expect(
    harness.run.mock.calls.map(
      ([delivery]) => (delivery.trigger as { event?: RelayEvent }).event?.id,
    ),
  ).toEqual(["a".padEnd(64, "0"), "b".padEnd(64, "0")]);
});

it("goes on as built in when the saved choice can't be read in time", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const { key, inner, storage } = savedChoice(() => new Promise(() => {}));
  await inner.set(key, "test.controller");
  const harness = await setup({ storage });
  const route = vi.fn(() => ({ type: "drop" }) as const);
  agentControllers(harness.service).add({
    id: "test.controller",
    title: "Test",
    route,
  });
  await harness.service.create({ type: "example/echo", name: "Echo" });
  harness.emit({ events: [mention("m")] });
  await vi.advanceTimersByTimeAsync(31_000);
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(route).not.toHaveBeenCalled();
});

it("goes on as built in when a controller removes itself as it decides", async () => {
  const harness = await setup();
  let remove = () => {};
  const route = vi.fn(() => {
    remove();
    return new Promise<ControllerDecision>(() => {});
  });
  remove = agentControllers(harness.service).add({
    id: "test.controller",
    title: "Test",
    route,
  });
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, "test.controller");
  harness.emit({ events: [mention("m1")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  // Its decision ends at once, so mentions behind it move on.
  harness.emit({ events: [mention("m2")] });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(2));
  expect(
    harness.run.mock.calls.map(
      ([delivery]) => (delivery.trigger as { event?: RelayEvent }).event?.id,
    ),
  ).toEqual(["m1".padEnd(64, "0"), "m2".padEnd(64, "0")]);
});
