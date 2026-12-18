import { Context } from "@deepseek-ai/cordis";
import { afterEach, expect, it, vi } from "vitest";
import { PluginRuntime } from "../../plugins/runtime";
import type { RelayEvent } from "../relay/events";
import {
  type ControllerDecision,
  type ControllerInput,
  type ControllerTools,
  Controllers,
  decide,
} from "./controller";
import { bundledOwner, issuedOwner } from "../../plugins/provenance";
import { echo, setup } from "./service-setup";
import { agentControllers, agentRestartControls } from "./service";
import { CONTROLLER_PREFIX, recordKey } from "./store";
import { bot, channel, event, viewer } from "./service-testing";
import { fileStore } from "./state";
import { memoryStorage } from "./test-fakes";
import { eventDto } from "../relay/events";
import { keypair, message } from "../relay/testing";
import { callAttentionTool } from "../../buzz-mcp/attention";

afterEach(() => vi.useRealTimers());

/** The agents service as an installed plugin's scope sees it. */
const scopes = new WeakMap<object, ReturnType<typeof setupScope>>();
const setupScope = (harness: Awaited<ReturnType<typeof setup>>) =>
  harness.ctx.extend({
    pluginOwner: issuedOwner({ id: "example.v3", revision: "one" }),
  }).agents as typeof harness.service;
const installed = (harness: Awaited<ReturnType<typeof setup>>) => {
  const scope = scopes.get(harness) ?? setupScope(harness);
  scopes.set(harness, scope);
  return scope;
};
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

type Answer = (
  input: ControllerInput & { tools: ControllerTools },
) => ControllerDecision | Promise<ControllerDecision>;

/** Registers a controller as a plugin does; gives its stored id. */
function register(harness: Awaited<ReturnType<typeof setup>>, answer: Answer) {
  const route = vi.fn(answer);
  installed(harness).registerController({ id: "test", title: "Test", route });
  const id = harness.service.controllers()[0]?.id;
  if (!id) throw new Error("The controller did not register");
  return { route, id };
}

async function agentWith(answer: Answer) {
  const harness = await setup();
  const { route, id } = register(harness, answer);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, id);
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
  const { route } = register(harness, () => ({ type: "drop" }));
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
    agent: {
      key: bot,
      name: "Echo",
      pubkey: bot,
      relay: "wss://example.com",
      protected: false,
    },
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
  const harness = await agentWith(async ({ tools }) => {
    asked += 1;
    if (asked === 1)
      return new Promise<ControllerDecision>((resolve) => (first = resolve));
    // Not known to only read, so it counts as acting.
    await tools.callTool("no_such_tool");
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
  expect(notes.join("\n")).toMatch(/calling no_such_tool/);
});

it("keeps what a controller called with its answer, for when it goes stale", async () => {
  const input = {
    agent: {
      key: bot,
      name: "Echo",
      pubkey: bot,
      relay: "wss://example.com",
      protected: false,
    },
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
    agent: {
      key: bot,
      name: "Echo",
      pubkey: bot,
      relay: "wss://example.com",
      protected: false,
    },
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
  const harness = await agentWith(async ({ tools }) => {
    asked += 1;
    if (asked > 1) return { type: "turn", note: "New instruction." };
    // It acts, then fails.
    await tools.callTool("no_such_tool");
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
  expect(notes).toMatch(/calling no_such_tool/);
  expect(notes).toMatch(/New instruction\./);
});

it("drops the previous attempt's controller instruction from a retry", async () => {
  let asked = 0;
  const harness = await agentWith(async ({ tools }) => {
    asked += 1;
    if (asked === 1)
      return { type: "turn", note: "Send the confirmation now." };
    // On the retry it acts, then fails.
    await tools.callTool("no_such_tool");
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
  expect(notes).toMatch(/calling no_such_tool/);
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
  const { id } = register(harness, () => ({
    type: "turn",
    note: "The controller already posted the deploy notice.",
  }));
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, id);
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
  const route = vi.fn(() => ({ type: "drop" }) as const);
  agentControllers(harness.service).add({
    id: "test.controller",
    title: "Test",
    route,
  });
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
  const route = vi.fn(() => ({ type: "drop" }) as const);
  const added = { id: "test.controller", title: "Test", route };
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
  const route = vi.fn(() => ({ type: "drop" }) as const);
  const added = { id: "test.controller", title: "Test", route };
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
  const route = vi.fn(({ signal }: ControllerInput) => {
    stopped = signal;
    return new Promise<ControllerDecision>((resolve) => (answer = resolve));
  });
  const added = { id: "test.controller", title: "Test", route };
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

it("registers a plugin's controller under a qualified id, once", async () => {
  const harness = await setup();
  const { id } = register(harness, () => ({ type: "default" }));
  expect(id).toMatch(/\/test$/);
  expect(harness.service.controllers()).toEqual([{ id, title: "Test" }]);
  expect(harness.service.snapshot().controllers).toEqual([
    { id, title: "Test" },
  ]);
  expect(() =>
    installed(harness).registerController({
      id: "test",
      title: "Again",
      route: () => ({ type: "default" }),
    }),
  ).toThrow(/already registered/);
  expect(() =>
    installed(harness).registerController({
      id: "Bad Id",
      title: "Bad",
      route: () => ({ type: "default" }),
    }),
  ).toThrow(/needs an id/);
  // A scope the runtime didn't issue can't name a controller.
  expect(() =>
    harness.service.registerController({
      id: "rogue",
      title: "Rogue",
      route: () => ({ type: "default" }),
    }),
  ).toThrow(/Only an installed plugin/);
});

it("lets a controller call the agent's own tools while it decides", async () => {
  const seen: unknown[] = [];
  const contexts: unknown[] = [];
  const harness = await setup();
  installed(harness).addTool({
    name: "example_ping",
    description: "Answers pong.",
    inputSchema: { type: "object" },
    call: async (_client, context, args) => {
      contexts.push({ context, args });
      return "pong";
    },
  });
  const { route, id } = register(harness, async ({ tools }) => {
    seen.push(await tools.callTool("mem_get"));
    seen.push(await tools.callTool("no_such_tool"));
    // Settings tools belong to the agent's own turns, so a controller's
    // call is refused.
    seen.push(await tools.callTool("settings_list"));
    seen.push(
      await tools.callTool("example_ping", { n: 1 }, { channel, root: "r" }),
    );
    return { type: "handled" };
  });
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, id);
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(seen).toHaveLength(4));
  expect(seen[0]).toEqual({ text: "No memory.", isError: false });
  expect(seen[1]).toEqual({ text: "No tool no_such_tool", isError: true });
  expect(seen[2]).toMatchObject({ isError: true });
  expect(seen[3]).toEqual({ text: "pong", isError: false });
  expect(contexts).toEqual([
    {
      context: expect.objectContaining({ channel, root: "r" }),
      args: { n: 1 },
    },
  ]);
  expect(route).toHaveBeenCalledTimes(1);
  expect(harness.run).not.toHaveBeenCalled();
});

it("refuses a controller's tool call once its decision ended or it was unchosen", async () => {
  let kept: ControllerTools | undefined;
  let answer!: (decision: ControllerDecision) => void;
  const harness = await agentWith(({ tools }) => {
    kept = tools;
    return new Promise<ControllerDecision>((resolve) => (answer = resolve));
  });
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(kept).toBeDefined());
  // While it decides, it is the agent's controller.
  await expect(kept?.callTool("mem_get")).resolves.toMatchObject({
    isError: false,
  });
  // Unchosen mid-decision: no more calls as the agent.
  await chooser(harness).setController?.(bot, null);
  await expect(kept?.callTool("mem_get")).rejects.toThrow(/no longer decides/);
  answer({ type: "handled" });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  await expect(kept?.callTool("mem_get")).rejects.toThrow(/no longer decides/);
});

it("refuses tool calls after a controller answered, even while still chosen", async () => {
  let kept: ControllerTools | undefined;
  const { emit, route } = await agentWith(({ tools }) => {
    kept = tools;
    return { type: "handled" };
  });
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  await expect(kept?.callTool("mem_get")).rejects.toThrow(/no longer decides/);
});

it("keeps mentions moving while the controller holds watch wakes", async () => {
  const hung: (() => void)[] = [];
  const { emit, run } = await agentWith(({ trigger }) =>
    trigger.type === "mention"
      ? { type: "turn" }
      : new Promise<ControllerDecision>((resolve) =>
          hung.push(() => resolve({ type: "drop" })),
        ),
  );
  emit({ events: Array.from({ length: 12 }, (_, i) => deploy(`w${i}`)) });
  await vi.waitFor(() => expect(hung.length).toBeGreaterThan(0));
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
  // Not behind the held watch decisions, and not out of their room.
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect(run.mock.calls[0]?.[0].trigger.type).toBe("mention");
  for (const resolve of hung) resolve();
});

it("lists a wake its controller holds, and never runs it once cancelled", async () => {
  let answer!: (decision: ControllerDecision) => void;
  const { emit, run } = await agentWith(({ trigger }) =>
    trigger.type === "mention"
      ? { type: "turn" }
      : new Promise<ControllerDecision>((resolve) => (answer = resolve)),
  );
  emit({
    events: [
      event("hi", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const attention = run.mock.calls[0]?.[0].agent.attention;
  if (!attention) throw new Error("No attention handle");
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  const held = attention.wakes().wakes.find((wake) => wake.state === "held");
  expect(held?.reason).toBe("The agent's controller is deciding it.");
  attention.cancelWake(held?.id ?? "");
  expect(
    attention.wakes().wakes.find((wake) => wake.state === "held"),
  ).toBeUndefined();
  answer({ type: "turn" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(run).toHaveBeenCalledTimes(1);
});

it("revokes a held wake's tools once it is cancelled", async () => {
  let kept: ControllerTools | undefined;
  let signal: AbortSignal | undefined;
  const { emit, run } = await agentWith((input) => {
    if (input.trigger.type === "mention") return { type: "turn" };
    kept = input.tools;
    signal = input.signal;
    return new Promise<ControllerDecision>(() => {});
  });
  emit({
    events: [
      event("hi", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  const attention = run.mock.calls[0]?.[0].agent.attention;
  if (!attention) throw new Error("No attention handle");
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(kept).toBeDefined());
  const held = attention.wakes().wakes.find((wake) => wake.state === "held");
  attention.cancelWake(held?.id ?? "");
  expect(signal?.aborted).toBe(true);
  await expect(kept?.callTool("mem_get")).rejects.toThrow(/no longer decides/);
});

it("revokes a decision's tools when the owner chooses again, even the same controller", async () => {
  let kept: ControllerTools | undefined;
  const harness = await agentWith(({ tools }) => {
    kept = tools;
    return new Promise<ControllerDecision>(() => {});
  });
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(kept).toBeDefined());
  const id = harness.service.find(bot)?.controller ?? "";
  await chooser(harness).setController?.(bot, null);
  await chooser(harness).setController?.(bot, id);
  await expect(kept?.callTool("mem_get")).rejects.toThrow(/no longer decides/);
});

it("ignores the answer of a controller the agent left while it decided", async () => {
  let answer!: (decision: ControllerDecision) => void;
  const harness = await agentWith(
    () => new Promise<ControllerDecision>((resolve) => (answer = resolve)),
  );
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  await chooser(harness).setController?.(bot, null);
  answer({ type: "drop" });
  // Built-in delivery: the watch has no classifier, so it wakes the agent.
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
});

it("turns a wake whose controller acted and then failed, saying what it did", async () => {
  const input = {
    agent: {
      key: bot,
      name: "Echo",
      pubkey: bot,
      relay: "wss://example.com",
      protected: false,
    },
    trigger: { type: "mention", event: event("m") } as const,
  };
  const acting = {
    id: "acting",
    title: "Acting",
    route: ({ acted }: ControllerInput) => {
      acted?.("send");
      return new Promise<never>(() => {});
    },
  };
  const decided = await decide(acting, input, new AbortController().signal, 10);
  expect(decided).toMatchObject({ type: "turn" });
  expect(decided.type === "turn" && decided.note).toMatch(/calling send/);
});

it.each(["handled", "default"] as const)(
  "completes a routed source's run once its controller answers: %s",
  async (type) => {
    const root = "e".repeat(64);
    const harness = await setup();
    harness.native.query.mockResolvedValue([
      event(root, { tags: [["h", channel]] }),
    ]);
    const { route, id } = register(harness, ({ trigger }) =>
      trigger.type === "source" ? { type } : { type: "default" },
    );
    harness.plugin.agents.addAttentionSource({
      id: "command",
      run: async ({ emit }) => {
        emit("build failed");
      },
    });
    await harness.service.create({ type: "example/echo", name: "Echo" });
    await vi.waitFor(() =>
      expect(harness.native.claim).toHaveBeenCalledWith(bot, 0),
    );
    await chooser(harness).setController?.(bot, id);
    await harness.service.save(bot, {
      attentionEnabled: true,
      attention: {
        "interest/pr": { type: "interest", instructions: "Report CI" },
        "watch/pr": {
          type: "source",
          provider: "example/command",
          enabled: true,
          interest_id: "pr",
          channel,
          root,
          config: { command: ["check"] },
        },
      },
    });
    await vi.waitFor(() =>
      expect(
        route.mock.calls.some(([input]) => input.trigger.type === "source"),
      ).toBe(true),
    );
    // A completed source is removed once its output is handled or delivered.
    await vi.waitFor(() =>
      expect(harness.service.find(bot)?.attention["watch/pr"]).toBeUndefined(),
    );
    const delivered = harness.run.mock.calls.some(
      ([input]) =>
        input.trigger.type === "attention" &&
        input.trigger.text.includes("build failed"),
    );
    expect(delivered).toBe(type === "default");
  },
);

it("lets the controller decide a due timer, which runs at most once", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const harness = await setup({ identities: [echo] });
  const answers: ControllerDecision[] = [
    { type: "handled", summary: "ran the reminder function" },
    { type: "turn", note: "from the controller" },
  ];
  const { route, id } = register(
    harness,
    () => answers.shift() ?? { type: "default" },
  );
  await chooser(harness).setController?.(bot, id);
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_000,
        max_occurrences: 3,
        expires_at: null,
      },
    } as never,
  });
  await vi.advanceTimersByTimeAsync(0);
  // Handled: the controller did the work, so no turn starts.
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  expect(route.mock.calls[0]?.[0].trigger).toMatchObject({
    type: "timer",
    slug: "watch/tick",
  });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(harness.run).not.toHaveBeenCalled();
  // A turn starts the timer's own turn.
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(route).toHaveBeenCalledTimes(2);
  expect(harness.run.mock.calls[0]?.[0].trigger).toMatchObject({
    type: "timer",
    slug: "watch/tick",
  });
  // Default starts it as if there were no controller.
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(2));
  expect(route).toHaveBeenCalledTimes(3);
});

it("asks no controller the owner chose again while custody was asked", async () => {
  let hold!: (held: boolean) => void;
  let kept: ControllerTools | undefined;
  const harness = await agentWith(({ tools }) => {
    kept = tools;
    return { type: "drop" };
  });
  harness.native.claim.mockImplementationOnce(
    () => new Promise<boolean>((resolve) => (hold = resolve)),
  );
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(hold).toBeDefined());
  const id = harness.service.find(bot)?.controller ?? "";
  await chooser(harness).setController?.(bot, null);
  await chooser(harness).setController?.(bot, id);
  hold(true);
  // Built-in delivery: the watch has no classifier, so it wakes the agent.
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(harness.route).not.toHaveBeenCalled();
  expect(kept).toBeUndefined();
});

it("goes on as default when a classifier-replacing controller is chosen again mid-decision", async () => {
  const harness = await setup();
  const route = vi.fn(
    ({ signal }: ControllerInput) =>
      new Promise<ControllerDecision>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("stopped"))),
      ),
  );
  installed(harness).registerController({
    id: "test",
    title: "Test",
    failure: "turn",
    route,
  });
  const id = harness.service.controllers()[0]?.id ?? "";
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, id);
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  await chooser(harness).setController?.(bot, id);
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  // Not the failure turn: nothing was done, so its stale answer is ignored.
  const notes = harness.run.mock.calls.flatMap(
    ([delivery]) => delivery.agent.notes?.(channel) ?? [],
  );
  expect(notes.join("\n")).not.toMatch(/starts a turn/);
});

it("removes a spent timer its controller handled, as after its final turn", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const harness = await setup({ identities: [echo] });
  const { route, id } = register(harness, () => ({ type: "handled" }));
  await chooser(harness).setController?.(bot, id);
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/once": {
        type: "timer",
        interest_id: "t",
        prompt: "once",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_000,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  expect(route.mock.calls[0]?.[0].agent.protected).toBe(false);
  await vi.waitFor(() =>
    expect(harness.service.find(bot)?.attention["watch/once"]).toBeUndefined(),
  );
  expect(harness.run).not.toHaveBeenCalled();
});

it('keeps an "all" watch from hearing a system channel, as the relay does', async () => {
  const harness = await setup();
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/everything": {
        type: "event",
        interest_id: "a",
        enabled: true,
        since: 1,
        channels: "all",
        kinds: [9],
      },
    } as never,
  });
  const list = harness.session.channels.list();
  vi.spyOn(harness.session.channels, "list").mockReturnValue({
    ...list,
    channels: list.channels.map((row) =>
      row.id === channel ? { ...row, channelType: "system" } : row,
    ),
  });
  harness.emit({ events: [event("s1", { content: "dropped" })] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(harness.run).not.toHaveBeenCalled();
  vi.mocked(harness.session.channels.list).mockReturnValue(list);
  // Diagnostic-looking tags from anyone in an ordinary channel hide
  // nothing: only a known system channel, or an unknown one's diagnostic
  // from an agent of the same owner, is skipped.
  harness.emit({
    events: [
      event("s2", {
        content: "heard",
        tags: [
          ["h", channel],
          ["outcome", "drop"],
          ["route", "mention"],
          ["option", "drop"],
          ["reason", "chose drop"],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
});

it("counts a failure as a turn for a controller that replaces classifiers", async () => {
  const input = {
    agent: {
      key: bot,
      name: "Echo",
      pubkey: bot,
      relay: "wss://example.com",
      protected: false,
    },
    trigger: { type: "mention", event: event("f1") } as const,
  };
  const failing = {
    id: "v3",
    title: "V3",
    failure: "turn" as const,
    route: () => {
      throw new Error("down");
    },
  };
  await expect(
    decide(failing, input, new AbortController().signal),
  ).resolves.toEqual({ type: "turn", note: expect.stringMatching(/failed/) });
  const slow = { ...failing, route: () => new Promise<never>(() => {}) };
  await expect(
    decide(slow, input, new AbortController().signal, 10),
  ).resolves.toMatchObject({ type: "turn", note: /ran out of time/ });
});

it("runs nothing else in a timer's Interest while its controller decides", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const harness = await setup({ identities: [echo] });
  let answer!: (decision: ControllerDecision) => void;
  const { route, id } = register(harness, ({ trigger }) =>
    trigger.type === "timer"
      ? new Promise<ControllerDecision>((resolve) => {
          answer = resolve;
        })
      : { type: "turn" },
  );
  await chooser(harness).setController?.(bot, id);
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/w": {
        type: "event",
        interest_id: "t",
        enabled: true,
        since: 1,
        channels: [channel],
        kinds: [9],
      },
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_000,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  // A watch wake of the same Interest waits behind the deciding timer.
  harness.emit({ events: [event("w1", { content: "x", created_at: 2_000 })] });
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(2));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(harness.run).not.toHaveBeenCalled();
  answer({ type: "handled" });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(harness.run.mock.calls[0]?.[0].trigger.type).toBe("watch");
});

it("still delivers a mention whose decision a protection change stopped", async () => {
  const identities: import("./native").AgentIdentity[] = [];
  const harness = await setup({ identities });
  const { route, id } = register(
    harness,
    ({ signal }) =>
      new Promise<ControllerDecision>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("stopped"))),
      ),
  );
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, id);
  harness.emit({
    events: [
      event("m1", {
        pubkey: viewer,
        tags: [
          ["h", channel],
          ["p", bot],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  const identity = identities[0];
  if (!identity) throw new Error("Missing native identity");
  identities[0] = { ...identity, protectionRevision: 1 };
  await harness.service.refresh();
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(harness.run.mock.calls[0]?.[0].trigger.type).toBe("mention");
});

it("lists and asks no controller until the plugin that registered it is active", async () => {
  let active = false;
  const harness = await setup({
    pluginActive: ((plugin: string) =>
      plugin !== "example.v3" || active) as () => boolean,
  });
  const route = vi.fn(() => ({ type: "drop" }) as const);
  installed(harness).registerController({ id: "test", title: "Test", route });
  const id = "example.v3/test";
  expect(harness.service.controllers()).toEqual([]);
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, id);
  harness.emit({ events: [deploy("w1")] });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(route).not.toHaveBeenCalled();
  active = true;
  expect(harness.service.controllers()).toEqual([{ id, title: "Test" }]);
});

it("counts an agent whose state can't be read now as protected", async () => {
  let protectedNow: (() => boolean) | undefined;
  let answer!: (decision: ControllerDecision) => void;
  const harness = await agentWith(({ agent }) => {
    protectedNow = agent.protectedNow;
    return new Promise<ControllerDecision>((resolve) => (answer = resolve));
  });
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(protectedNow).toBeDefined());
  expect(protectedNow?.()).toBe(false);
  harness.connect(false);
  await vi.waitFor(() => expect(protectedNow?.()).toBe(true));
  answer({ type: "drop" });
});

it("runs a due timer once when custody leaves mid-decision and comes back", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const harness = await setup({ identities: [echo] });
  let held = true;
  harness.native.claim.mockImplementation(async () => held);
  let asked = 0;
  const { route, id } = register(harness, ({ signal }) => {
    asked += 1;
    // First asked, custody leaves before it answers.
    if (asked === 1)
      return new Promise<ControllerDecision>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("gone"))),
      );
    return { type: "turn" };
  });
  await chooser(harness).setController?.(bot, id);
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/once": {
        type: "timer",
        interest_id: "t",
        prompt: "once",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_000,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  // Another copy takes the agent: its occurrence isn't counted yet, so it
  // stays due.
  held = false;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(harness.service.find(bot)?.timers?.["watch/once"]?.used ?? 0).toBe(0);
  expect(harness.run).not.toHaveBeenCalled();
  // This copy holds it again: the occurrence runs, once.
  held = true;
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(harness.run).toHaveBeenCalledTimes(1);
  expect(route).toHaveBeenCalledTimes(2);
});

it("starts no queued timer turned off while it waited", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const harness = await setup({ identities: [echo] });
  let answer!: (decision: ControllerDecision) => void;
  const { route, id } = register(harness, ({ trigger }) =>
    trigger.type === "watch"
      ? new Promise<ControllerDecision>((resolve) => (answer = resolve))
      : { type: "turn" },
  );
  await chooser(harness).setController?.(bot, id);
  let finish = () => {};
  harness.run.mockImplementationOnce(
    () => new Promise<void>((resolve) => (finish = resolve)),
  );
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "interest/t": { type: "interest", instructions: "Hi." },
      "watch/chat": {
        type: "event",
        interest_id: "t",
        enabled: true,
        since: 1,
        channels: [channel],
        kinds: [9],
      },
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        // Due ten seconds in, well inside the decision time limit.
        armed_at: 950,
        max_occurrences: 3,
        expires_at: null,
      },
    } as never,
  });
  // A watch wake of the same Interest is decided first; the timer comes
  // due meanwhile, and its verdict applies behind the watch's.
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(2));
  answer({ type: "turn" });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  expect(harness.run.mock.calls[0]?.[0].trigger.type).toBe("watch");
  const tick = harness.service.find(bot)?.attention["watch/tick"];
  if (!tick) throw new Error("fixture");
  await harness.service.save(bot, {
    watchEnabled: { "watch/tick": { enabled: false, expected: tick } },
  } as never);
  finish();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(
    harness.run.mock.calls.filter(
      ([delivery]) => delivery.trigger.type === "timer",
    ),
  ).toEqual([]);
});

/** A timer queued behind a watch turn of its Interest: the watch turn
 * runs until `finish`. */
async function queuedTimer(
  timer: Record<string, unknown> = {},
  options: Parameters<typeof setup>[0] = {},
) {
  vi.useFakeTimers({ now: 1_000_000 });
  const harness = await setup({ identities: [echo], ...options });
  let answer!: (decision: ControllerDecision) => void;
  const { route, id } = register(harness, ({ trigger }) =>
    trigger.type === "watch"
      ? new Promise<ControllerDecision>((resolve) => (answer = resolve))
      : { type: "turn" },
  );
  await chooser(harness).setController?.(bot, id);
  let finish = () => {};
  harness.run.mockImplementationOnce(
    () => new Promise<void>((resolve) => (finish = resolve)),
  );
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "interest/t": { type: "interest", instructions: "Hi." },
      "watch/chat": {
        type: "event",
        interest_id: "t",
        enabled: true,
        since: 1,
        channels: [channel],
        kinds: [9],
      },
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 950,
        max_occurrences: 3,
        expires_at: null,
        ...timer,
      },
    } as never,
  });
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(2));
  answer({ type: "turn" });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  // A timer with a delivery channel runs as that channel's attention turn.
  const timerRuns = () =>
    harness.run.mock.calls.filter(
      ([delivery]) =>
        delivery.trigger.type === "timer" ||
        delivery.trigger.type === "attention",
    );
  return { harness, finish: () => finish(), timerRuns, route };
}

it("retires a queued timer occurrence's id once its timer is rearmed", async () => {
  const { harness, finish, timerRuns } = await queuedTimer({
    max_occurrences: 1,
  });
  const attention = harness.run.mock.calls[0]?.[0].agent.attention;
  if (!attention) throw new Error("No attention handle");
  const old = attention.wakes().wakes.find((wake) => wake.kind === "timer");
  expect(old).toBeDefined();
  // Rearmed while it waits: a new timer, due a minute on.
  await harness.service.save(bot, {
    attention: {
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_010,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  // The old id is gone; cancelling it spends nothing of the new timer.
  expect(() => attention.cancelWake(old?.id ?? "")).toThrow();
  finish();
  await vi.advanceTimersByTimeAsync(65_000);
  await vi.waitFor(() => expect(timerRuns()).toHaveLength(1));
});

it("starts no queued timer while its rearm is still saving", async () => {
  let hold: Promise<void> | undefined;
  const storage = fileStore(new Map(), async () => {
    await hold;
  });
  const { harness, finish, timerRuns } = await queuedTimer(
    { max_occurrences: 1 },
    { storage },
  );
  // Rearmed, its save held open while the watch turn ends.
  let release!: () => void;
  hold = new Promise<void>((resolve) => (release = resolve));
  const saving = harness.service.save(bot, {
    attention: {
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_010,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  finish();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(timerRuns()).toHaveLength(0);
  release();
  hold = undefined;
  await saving;
  // The rearmed timer keeps its one run, when it falls due.
  await vi.advanceTimersByTimeAsync(70_000);

  await vi.waitFor(() => expect(timerRuns()).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(timerRuns()).toHaveLength(1);
});

it("counts a timer's next occurrence from when it started, not when it fell due", async () => {
  const { harness, finish, timerRuns } = await queuedTimer();
  // It waits behind the watch turn for seventy seconds.
  await vi.advanceTimersByTimeAsync(70_000);
  finish();
  await vi.waitFor(() => expect(timerRuns()).toHaveLength(1));
  const started = Math.floor(Date.now() / 1000);
  expect(harness.service.find(bot)?.timers?.["watch/tick"]?.nextDue).toBe(
    started + 60,
  );
});

const tickAsks = (route: ReturnType<typeof vi.fn>) =>
  route.mock.calls.filter(
    ([request]) =>
      request.trigger.type === "timer" && request.trigger.slug === "watch/tick",
  );

it.each([
  ["no longer has the agent", { members: [viewer] }],
  ["is only known from cache", { cached: true as const }],
])(
  "keeps a decided channel timer due, holding up nothing, while its channel %s",
  async (_, roster) => {
    const { harness, finish, timerRuns, route } = await queuedTimer({
      channel,
      max_occurrences: 1,
    });
    const list = harness.session.channels.list();
    const rows = vi.spyOn(harness.session.channels, "list").mockReturnValue({
      ...list,
      channels: list.channels.map((row) =>
        row.id === channel ? { ...row, ...roster } : row,
      ),
    });
    // Another timer of the same Interest, with no delivery channel.
    await harness.service.save(bot, {
      attention: {
        "watch/tock": {
          type: "timer",
          interest_id: "t",
          prompt: "tock",
          enabled: true,
          interval_secs: 60,
          armed_at: Math.floor(Date.now() / 1000),
          max_occurrences: 1,
          expires_at: null,
        },
      } as never,
    });
    finish();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(timerRuns()).toHaveLength(0);
    expect(harness.service.find(bot)?.timers?.["watch/tick"]?.used ?? 0).toBe(
      0,
    );
    // Nothing waits queued: a restart may go ahead, and the other timer
    // runs when due.
    expect(agentRestartControls(harness.service).hasPendingWork()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() =>
      expect(
        harness.run.mock.calls.filter(
          ([delivery]) =>
            delivery.trigger.type === "timer" &&
            delivery.trigger.slug === "watch/tock",
        ),
      ).toHaveLength(1),
    );
    // A member again: the decided occurrence runs, never asked again.
    rows.mockRestore();
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(timerRuns()).toHaveLength(2));
    expect(tickAsks(route)).toHaveLength(1);
  },
);

it("runs a decided timer whose Interest paused while it waited once it resumes", async () => {
  const { harness, finish, timerRuns, route } = await queuedTimer({
    max_occurrences: 1,
  });
  const interest = { type: "interest", instructions: "Hi." };
  await harness.service.save(bot, {
    attention: { "interest/t": { ...interest, paused: true } } as never,
  });
  finish();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(timerRuns()).toHaveLength(0);
  await harness.service.save(bot, {
    attention: { "interest/t": interest } as never,
  });
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() => expect(timerRuns()).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(70_000);
  expect(timerRuns()).toHaveLength(1);
  expect(tickAsks(route)).toHaveLength(1);
});

it("refuses to cancel a queued timer while its rearm is still saving", async () => {
  let hold: Promise<void> | undefined;
  const storage = fileStore(new Map(), async () => {
    await hold;
  });
  const { harness, finish, timerRuns } = await queuedTimer(
    { max_occurrences: 1 },
    { storage },
  );
  const attention = harness.run.mock.calls[0]?.[0].agent.attention;
  if (!attention) throw new Error("No attention handle");
  const old = attention.wakes().wakes.find((wake) => wake.kind === "timer");
  let release!: () => void;
  hold = new Promise<void>((resolve) => (release = resolve));
  const saving = harness.service.save(bot, {
    attention: {
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_010,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  expect(() => attention.cancelWake(old?.id ?? "")).toThrow(/cancel it again/);
  release();
  hold = undefined;
  await saving;
  finish();
  // The rearmed timer keeps its one run, when it falls due.
  await vi.advanceTimersByTimeAsync(70_000);
  await vi.waitFor(() => expect(timerRuns()).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(timerRuns()).toHaveLength(1);
});

it("refuses to cancel a queued timer while its Interest is paused", async () => {
  const { harness } = await queuedTimer();
  const attention = harness.run.mock.calls[0]?.[0].agent.attention;
  if (!attention) throw new Error("No attention handle");
  const old = attention.wakes().wakes.find((wake) => wake.kind === "timer");
  await harness.service.save(bot, {
    attention: {
      "interest/t": { type: "interest", instructions: "Hi.", paused: true },
    } as never,
  });
  expect(() => attention.cancelWake(old?.id ?? "")).toThrow(/paused/);
  expect(attention.wakes().wakes.map((wake) => wake.id)).toContain(old?.id);
});

it("refuses to cancel a due timer of a paused Interest that nothing queued", async () => {
  const { harness } = await queuedTimer();
  const attention = harness.run.mock.calls[0]?.[0].agent.attention;
  if (!attention) throw new Error("No attention handle");
  await harness.service.save(bot, {
    attention: {
      "interest/u": { type: "interest", instructions: "Hi.", paused: true },
      "watch/tock": {
        type: "timer",
        interest_id: "u",
        prompt: "tock",
        enabled: true,
        interval_secs: 60,
        armed_at: Math.floor(Date.now() / 1000) - 30,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  await vi.advanceTimersByTimeAsync(35_000);
  const held = attention.wakes({ watch: "tock" }).wakes[0];
  expect(held).toBeDefined();
  expect(() => attention.cancelWake(held?.id ?? "")).toThrow(/paused/);
  expect(harness.service.find(bot)?.timers?.["watch/tock"]?.used ?? 0).toBe(0);
});

it("refuses to cancel a queued timer while this copy's custody is unconfirmed", async () => {
  const { harness } = await queuedTimer();
  const attention = harness.run.mock.calls[0]?.[0].agent.attention;
  if (!attention) throw new Error("No attention handle");
  const old = attention.wakes().wakes.find((wake) => wake.kind === "timer");
  harness.native.claim.mockResolvedValueOnce(false);
  harness.emit({ events: [deploy("w2")] });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(() => attention.cancelWake(old?.id ?? "")).toThrow(/cancel it again/);
  expect(harness.service.find(bot)?.timers?.["watch/tick"]?.used ?? 0).toBe(0);
});

it("counts no handled timer verdict while its rearm is still saving", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let hold: Promise<void> | undefined;
  const storage = fileStore(new Map(), async () => {
    await hold;
  });
  const harness = await setup({ identities: [echo], storage });
  let answer: ((decision: ControllerDecision) => void) | undefined;
  let asked = 0;
  const { id } = register(harness, () =>
    ++asked === 1
      ? new Promise<ControllerDecision>((resolve) => (answer = resolve))
      : { type: "turn" },
  );
  await chooser(harness).setController?.(bot, id);
  const tick = (armed_at: number) => ({
    type: "timer",
    interest_id: "t",
    prompt: "tick",
    enabled: true,
    interval_secs: 60,
    armed_at,
    max_occurrences: 1,
    expires_at: null,
  });
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: { "watch/channel": null, "watch/tick": tick(1_000) } as never,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(answer).toBeDefined());
  let release!: () => void;
  hold = new Promise<void>((resolve) => (release = resolve));
  const saving = harness.service.save(bot, {
    attention: { "watch/tick": tick(1_070) } as never,
  });
  answer?.({ type: "handled" });
  await vi.advanceTimersByTimeAsync(1_000);
  release();
  hold = undefined;
  await saving;
  // The rearmed timer is kept, and runs once when it falls due.
  await vi.advanceTimersByTimeAsync(70_000);
  await vi.waitFor(() =>
    expect(
      harness.run.mock.calls.filter(
        ([delivery]) => delivery.trigger.type === "timer",
      ),
    ).toHaveLength(1),
  );
});

it("counts a handled timer verdict once a slow change finishes saving", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let hold: Promise<void> | undefined;
  const storage = fileStore(new Map(), async () => {
    await hold;
  });
  const harness = await setup({ identities: [echo], storage });
  let answer: ((decision: ControllerDecision) => void) | undefined;
  let asked = 0;
  const { route, id } = register(harness, () =>
    ++asked === 1
      ? new Promise<ControllerDecision>((resolve) => (answer = resolve))
      : { type: "turn" },
  );
  await chooser(harness).setController?.(bot, id);
  const tick = (armed_at: number) => ({
    type: "timer",
    interest_id: "t",
    prompt: "tick",
    enabled: true,
    interval_secs: 60,
    armed_at,
    max_occurrences: 1,
    expires_at: null,
  });
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: { "watch/channel": null, "watch/tick": tick(1_000) } as never,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(answer).toBeDefined());
  let release!: () => void;
  hold = new Promise<void>((resolve) => (release = resolve));
  const saving = harness.service.save(bot, {
    attention: {
      "interest/t": { type: "interest", instructions: "Hello." },
    } as never,
  });
  answer?.({ type: "handled" });
  // Held past the decision time limit.
  await vi.advanceTimersByTimeAsync(35_000);
  release();
  hold = undefined;
  await saving;
  // Its occurrence counted once the change landed: never asked again.
  await vi.advanceTimersByTimeAsync(70_000);
  expect(route).toHaveBeenCalledTimes(1);
  expect(harness.run).not.toHaveBeenCalled();
});

/** A one-shot timer of Interest "t", due, whose controller (removable
 * with `remove`) is deciding it; `hold` holds every save until released. */
async function decidingTimer(failure?: "turn") {
  vi.useFakeTimers({ now: 1_000_000 });
  let held: Promise<void> | undefined;
  const storage = fileStore(new Map(), async () => {
    await held;
  });
  const harness = await setup({ identities: [echo], storage });
  let answer: ((decision: ControllerDecision) => void) | undefined;
  const route = vi.fn(
    () => new Promise<ControllerDecision>((resolve) => (answer = resolve)),
  );
  const scope = harness.ctx
    .extend({
      pluginOwner: issuedOwner({ id: "example.ctl", revision: "one" }),
    })
    .plugin({
      inject: ["agents"],
      apply: (plugin: typeof harness.ctx) =>
        plugin.agents.registerController?.({
          id: "test",
          title: "Test",
          route,
          ...(failure && { failure }),
        }),
    });
  await scope;
  await chooser(harness).setController?.(bot, "example.ctl/test");
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "interest/t": { type: "interest", instructions: "Hi." },
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_000,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(answer).toBeDefined());
  return {
    harness,
    route,
    answer: (decision: ControllerDecision) => answer?.(decision),
    remove: () => scope.dispose(),
    hold: () => {
      let release!: () => void;
      held = new Promise<void>((resolve) => (release = resolve));
      return () => {
        held = undefined;
        release();
      };
    },
  };
}

it("asks again about a timer whose Interest paused before its controller answered", async () => {
  const { harness, route } = await decidingTimer();
  const interest = { type: "interest", instructions: "Hi." };
  await harness.service.save(bot, {
    attention: { "interest/t": { ...interest, paused: true } } as never,
  });
  await vi.advanceTimersByTimeAsync(1_000);
  await harness.service.save(bot, {
    attention: { "interest/t": interest } as never,
  });
  // No answer came: its controller gets another chance, not a turn.
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(2));
  expect(harness.run).not.toHaveBeenCalled();
});

it("asks again about a timer whose Interest paused before a turn-on-failure controller answered", async () => {
  const { harness, route } = await decidingTimer("turn");
  const interest = { type: "interest", instructions: "Hi." };
  await harness.service.save(bot, {
    attention: { "interest/t": { ...interest, paused: true } } as never,
  });
  await vi.advanceTimersByTimeAsync(1_000);
  await harness.service.save(bot, {
    attention: { "interest/t": interest } as never,
  });
  // No answer came: its controller gets another chance, not a turn.
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(2));
  expect(harness.run).not.toHaveBeenCalled();
});

it("tells a controller which timer occurrence is its last", async () => {
  const { route } = await decidingTimer();
  expect(route).toHaveBeenCalledWith(
    expect.objectContaining({
      trigger: expect.objectContaining({ type: "timer", spent: true }),
    }),
  );
});

it("forgets a kept timer verdict once its controller is removed", async () => {
  const { harness, answer, remove, hold } = await decidingTimer();
  const release = hold();
  const saving = harness.service.save(bot, {
    attention: {
      "interest/t": { type: "interest", instructions: "Hello." },
    } as never,
  });
  answer({ type: "drop" });
  await vi.advanceTimersByTimeAsync(1_000);
  await remove();
  await vi.advanceTimersByTimeAsync(34_000);
  release();
  await saving;
  // Its occurrence goes on as with no controller: one built-in turn.
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(harness.run).toHaveBeenCalledTimes(1);
});

it("forgets a kept timer verdict once the owner switches to built-in delivery", async () => {
  const { harness, answer, hold } = await decidingTimer();
  const release = hold();
  const saving = harness.service.save(bot, {
    attention: {
      "interest/t": { type: "interest", instructions: "Hello." },
    } as never,
  });
  answer({ type: "handled" });
  await vi.advanceTimersByTimeAsync(1_000);
  // Paused while it waits, its verdict kept; then built-in delivery.
  const pausing = harness.service.save(bot, {
    attention: {
      "interest/t": { type: "interest", instructions: "Hello.", paused: true },
    } as never,
  });
  release();
  await saving;
  await pausing;
  await chooser(harness).setController?.(bot, null);
  await harness.service.save(bot, {
    attention: {
      "interest/t": { type: "interest", instructions: "Hello." },
    } as never,
  });
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(harness.run).toHaveBeenCalledTimes(1);
});

it("keeps no verdict a lost custody voided while it waited to apply", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const harness = await setup({ identities: [echo] });
  let answer: ((decision: ControllerDecision) => void) | undefined;
  let ticks = 0;
  const { route, id } = register(harness, ({ trigger }) =>
    trigger.type === "watch"
      ? new Promise<ControllerDecision>((resolve) => (answer = resolve))
      : ++ticks === 1
        ? { type: "drop" }
        : { type: "turn" },
  );
  await chooser(harness).setController?.(bot, id);
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "interest/t": { type: "interest", instructions: "Hi." },
      "watch/chat": {
        type: "event",
        interest_id: "t",
        enabled: true,
        since: 1,
        channels: [channel],
        kinds: [9],
      },
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 950,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  // The timer's drop waits behind the watch's verdict.
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(tickAsks(route)).toHaveLength(1));
  // Another copy holds the agent for a moment, then this one again.
  harness.native.claim.mockResolvedValueOnce(false);
  harness.emit({ events: [deploy("w2")] });
  await vi.advanceTimersByTimeAsync(1_000);
  answer?.({ type: "turn" });
  await vi.advanceTimersByTimeAsync(10_000);
  // Asked afresh, it runs once.
  await vi.waitFor(() => expect(tickAsks(route)).toHaveLength(2));
  await vi.waitFor(() =>
    expect(
      harness.run.mock.calls.filter(
        ([delivery]) => delivery.trigger.type === "timer",
      ),
    ).toHaveLength(1),
  );
});

it("keeps a timer verdict that waited behind a wake its Interest paused", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const harness = await setup({ identities: [echo] });
  let answer: ((decision: ControllerDecision) => void) | undefined;
  let ticks = 0;
  const { route, id } = register(harness, ({ trigger }) =>
    trigger.type === "watch"
      ? new Promise<ControllerDecision>((resolve) => (answer = resolve))
      : ++ticks === 1
        ? { type: "handled" }
        : { type: "turn" },
  );
  await chooser(harness).setController?.(bot, id);
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "interest/t": { type: "interest", instructions: "Hi." },
      "watch/chat": {
        type: "event",
        interest_id: "t",
        enabled: true,
        since: 1,
        channels: [channel],
        kinds: [9],
      },
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 950,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  // The timer's drop waits behind the watch's verdict.
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(tickAsks(route)).toHaveLength(1));
  // Its Interest pauses while it waits, then resumes.
  const interest = { type: "interest", instructions: "Hi." };
  await harness.service.save(bot, {
    attention: { "interest/t": { ...interest, paused: true } } as never,
  });
  answer?.({ type: "turn" });
  await vi.advanceTimersByTimeAsync(1_000);
  await harness.service.save(bot, {
    attention: { "interest/t": interest } as never,
  });
  await vi.advanceTimersByTimeAsync(10_000);
  // Its kept `handled` applies: asked once, counted once, no turn.
  await vi.waitFor(() =>
    expect(harness.service.find(bot)?.attention["watch/tick"]).toBeUndefined(),
  );
  expect(tickAsks(route)).toHaveLength(1);
  expect(
    harness.run.mock.calls.filter(
      ([delivery]) => delivery.trigger.type === "timer",
    ),
  ).toHaveLength(0);
});

it("keeps an acted timer answer that waited behind a wake its Interest paused", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const harness = await setup({ identities: [echo] });
  let answer: ((decision: ControllerDecision) => void) | undefined;
  let ticks = 0;
  const { route, id } = register(harness, async ({ trigger, tools }) => {
    if (trigger.type === "watch")
      return new Promise<ControllerDecision>((resolve) => (answer = resolve));
    if (++ticks > 1) return { type: "turn" };
    // It acts, then answers.
    await tools.callTool("no_such_tool");
    return { type: "default" };
  });
  await chooser(harness).setController?.(bot, id);
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "interest/t": { type: "interest", instructions: "Hi." },
      "watch/chat": {
        type: "event",
        interest_id: "t",
        enabled: true,
        since: 1,
        channels: [channel],
        kinds: [9],
      },
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 950,
        max_occurrences: 1,
        expires_at: null,
      },
    } as never,
  });
  // The timer's drop waits behind the watch's verdict.
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(tickAsks(route)).toHaveLength(1));
  // Its Interest pauses while it waits, then resumes.
  const interest = { type: "interest", instructions: "Hi." };
  await harness.service.save(bot, {
    attention: { "interest/t": { ...interest, paused: true } } as never,
  });
  answer?.({ type: "turn" });
  await vi.advanceTimersByTimeAsync(1_000);
  await harness.service.save(bot, {
    attention: { "interest/t": interest } as never,
  });
  await vi.advanceTimersByTimeAsync(10_000);
  // Its answer, given after it acted, applies: asked once, one turn.
  await vi.waitFor(() =>
    expect(
      harness.run.mock.calls.filter(
        ([delivery]) => delivery.trigger.type === "timer",
      ),
    ).toHaveLength(1),
  );
  expect(tickAsks(route)).toHaveLength(1);
});

it("forgets a timer verdict given for a timer replaced on the same schedule", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  let hold: Promise<void> | undefined;
  const storage = fileStore(new Map(), async () => {
    await hold;
  });
  const harness = await setup({ identities: [echo], storage });
  let answer: ((decision: ControllerDecision) => void) | undefined;
  let asked = 0;
  const { route, id } = register(harness, () =>
    ++asked === 1
      ? new Promise<ControllerDecision>((resolve) => (answer = resolve))
      : { type: "turn" },
  );
  await chooser(harness).setController?.(bot, id);
  const tick = (armed_at: number) => ({
    type: "timer",
    interest_id: "t",
    prompt: "tick",
    enabled: true,
    interval_secs: 60,
    armed_at,
    max_occurrences: 1,
    expires_at: null,
  });
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: { "watch/channel": null, "watch/tick": tick(1_000) } as never,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(answer).toBeDefined());
  let release!: () => void;
  hold = new Promise<void>((resolve) => (release = resolve));
  const saving = harness.service.save(bot, {
    attention: { "watch/tick": { ...tick(1_000), prompt: "tock" } } as never,
  });
  answer?.({ type: "handled" });
  await vi.advanceTimersByTimeAsync(1_000);
  release();
  hold = undefined;
  await saving;
  // The new timer's occurrence, though named the same, is asked about
  // afresh, and runs.
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
});

it("drops a decision whose custody went to another copy, even once it is back", async () => {
  let answer!: (decision: ControllerDecision) => void;
  let stopped: AbortSignal | undefined;
  const harness = await agentWith(({ trigger, signal }) => {
    if (trigger.type === "watch" && trigger.event.content === "first") {
      stopped = signal;
      return new Promise<ControllerDecision>((resolve) => (answer = resolve));
    }
    return { type: "drop" };
  });
  harness.emit({ events: [deploy("w1", { content: "first" })] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  // Another copy holds it for a moment, then this one again.
  harness.native.claim.mockResolvedValueOnce(false);
  harness.emit({ events: [deploy("w2", { content: "second" })] });
  await vi.waitFor(() => expect(stopped?.aborted).toBe(true));
  answer({ type: "turn" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(harness.run).not.toHaveBeenCalled();
});

it("stops counting as working once a timer its controller decided lets its lane go", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const harness = await setup({ identities: [echo] });
  let answer!: (decision: ControllerDecision) => void;
  const { route, id } = register(
    harness,
    () => new Promise<ControllerDecision>((resolve) => (answer = resolve)),
  );
  await chooser(harness).setController?.(bot, id);
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_000,
        max_occurrences: 3,
        expires_at: null,
      },
    } as never,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  expect(harness.service.isWorking()).toBe(true);
  answer({ type: "handled" });
  await vi.advanceTimersByTimeAsync(0);
  await vi.waitFor(() => expect(harness.service.isWorking()).toBe(false));
});

it("keeps a read before a failure from forcing a turn", async () => {
  const harness = await agentWith(async ({ tools }) => {
    // Built-in reads, each marked as one.
    await tools.callTool("mem_get");
    await tools.callTool("channel_list");
    await tools.callTool("watch_list");
    throw new Error("broken");
  });
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  const notes = harness.run.mock.calls.flatMap(
    ([delivery]) => delivery.agent.notes?.(channel) ?? [],
  );
  expect(notes.join("\n")).not.toMatch(/after calling/);
});

it("hands plugins controllers' names only, never a controller itself", async () => {
  const harness = await setup();
  const { id } = register(harness, () => ({ type: "default" }));
  const agents = installed(harness) as unknown as Record<string, unknown>;
  const reached: unknown[] = [];
  const names = new Set<string>();
  for (
    let proto: object | null = harness.service;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  )
    for (const name of Object.getOwnPropertyNames(proto)) names.add(name);
  for (const name of names) {
    if (!/controller/i.test(name)) continue;
    const value = agents[name];
    if (typeof value !== "function") continue;
    try {
      reached.push(await (value as (id: string) => unknown).call(agents, id));
    } catch {}
  }
  const leaks = reached
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter(
      (value) =>
        !!value && typeof (value as { route?: unknown }).route === "function",
    );
  expect(leaks).toEqual([]);
});

it("runs no added tool its plugin replaced while a controller's call to it waited", async () => {
  const harness = await setup();
  const first = vi.fn(async () => "first");
  const second = vi.fn(async () => "second");
  const tool = (call: () => Promise<string>) => ({
    name: "example_ping",
    description: "Answers.",
    inputSchema: { type: "object" },
    call,
  });
  const scope = harness.ctx
    .extend({
      pluginOwner: issuedOwner({ id: "example.tools", revision: "one" }),
    })
    .plugin({
      inject: ["agents"],
      apply: (plugin: typeof harness.ctx) => plugin.agents.addTool(tool(first)),
    });
  await scope;
  let answered: Promise<unknown> | undefined;
  const { route, id } = register(harness, ({ tools }) => {
    answered = tools.callTool("example_ping").catch((error) => error);
    // Replaced under the same name before dispatch reaches it.
    void scope.dispose();
    installed(harness).addTool(tool(second));
    return answered.then(() => ({ type: "handled" }) as const);
  });
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, id);
  harness.emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(answered).toBeDefined());
  await answered;
  expect(first).not.toHaveBeenCalled();
});

it("lists a timer its controller decides once", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const harness = await setup({ identities: [echo] });
  let answer!: (decision: ControllerDecision) => void;
  const { route, id } = register(harness, ({ trigger }) =>
    trigger.type === "mention"
      ? { type: "turn" }
      : new Promise<ControllerDecision>((resolve) => (answer = resolve)),
  );
  await chooser(harness).setController?.(bot, id);
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 950,
        max_occurrences: 3,
        expires_at: null,
      },
    } as never,
  });
  harness.emit({ events: [mention("hi")] });
  await vi.waitFor(() => expect(harness.run).toHaveBeenCalledTimes(1));
  const attention = harness.run.mock.calls[0]?.[0].agent.attention;
  if (!attention) throw new Error("No attention handle");
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(answer).toBeDefined());
  expect(route).toHaveBeenCalled();
  expect(
    attention.wakes().wakes.filter((wake) => wake.kind === "timer"),
  ).toHaveLength(1);
  answer({ type: "drop" });
});

it("lets no added tool publish once its plugin stopped while the tool waited", async () => {
  const harness = await setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const scope = harness.ctx
    .extend({
      pluginOwner: issuedOwner({ id: "example.tools", revision: "one" }),
    })
    .plugin({
      inject: ["agents"],
      apply: (plugin: typeof harness.ctx) =>
        plugin.agents.addTool({
          name: "example_post",
          description: "Posts.",
          inputSchema: { type: "object" },
          call: async (client) => {
            started();
            await gate;
            await client.publish({
              kind: 9,
              content: "late",
              tags: [["h", channel]],
            } as never);
            return "posted";
          },
        }),
    });
  await scope;
  let answered: Promise<unknown> | undefined;
  const { id } = register(harness, ({ tools }) => {
    answered = tools
      .callTool("example_post", {}, { channel })
      .catch((error) => error);
    return answered.then(() => ({ type: "handled" }) as const);
  });
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await chooser(harness).setController?.(bot, id);
  harness.emit({ events: [deploy("w")] });
  await running;
  const published = harness.native.publish.mock.calls.length;
  // Its plugin stops while the tool waits.
  await scope.dispose();
  release();
  await answered;
  expect(harness.native.publish.mock.calls.length).toBe(published);
});

/** A one-shot timer due at 1 060 on a disk with durable handoffs, whose
 * controller `answer`s, and whose saves of `fails` fail. Its delivery thread
 * can't be read until `found`, so until then its turn never starts. */
async function durableTimer(
  answer: Parameters<typeof register>[1],
  fails: (value: string) => boolean = () => false,
  {
    saving,
    occurrences = 1,
    attention = {},
  }: {
    /** Waited for before each save of the agent's record. */
    saving?: (value: string) => Promise<void> | undefined;
    occurrences?: number;
    attention?: Record<string, unknown>;
  } = {},
) {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const root = "e".repeat(64);
  const record = `buzz.agent.v1:${bot}`;
  const files = new Map<string, string>();
  let found = false;
  const harness = await setup({
    identities: [echo],
    storage: fileStore(
      new Map(),
      async (key, value) => {
        if (key === record && value && fails(value))
          throw new Error("disk full");
        if (key === record && value) await saving?.(value);
        if (value === null) files.delete(key);
        else files.set(key, value);
      },
      undefined,
      async (key) => files.get(key) ?? null,
    ),
    extend: ({ native }) => {
      const query = native.query.getMockImplementation();
      native.query.mockImplementation(async (member, filters) =>
        (filters as Array<{ ids?: string[] }>).some((filter) =>
          filter.ids?.includes(root),
        )
          ? found
            ? [{ id: root, kind: 9, tags: [["h", channel]] } as never]
            : []
          : ((await query?.(member, filters)) ?? []),
      );
    },
  });
  const { route, id } = register(harness, answer);
  await chooser(harness).setController?.(bot, id);
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": null,
      "watch/tick": {
        type: "timer",
        interest_id: "t",
        prompt: "tick",
        enabled: true,
        interval_secs: 60,
        armed_at: 1_000,
        max_occurrences: occurrences,
        expires_at: null,
        channel,
        root,
      },
      ...attention,
    } as never,
  });
  const saved = () => {
    const { timers, attention } = JSON.parse(files.get(record) ?? "{}");
    return {
      used: timers?.["watch/tick"]?.used as number | undefined,
      listed: !!attention?.["watch/tick"],
    };
  };
  /** Changes the file as another copy of the app that held the agent does. */
  const elsewhere = (
    change: (value: Record<string, Record<string, unknown>>) => void,
  ) => {
    const value = JSON.parse(files.get(record) ?? "{}");
    change(value);
    files.set(record, JSON.stringify(value));
  };
  return { harness, route, saved, elsewhere, find: () => (found = true) };
}

it.each([
  [
    "ran it",
    (value: Record<string, Record<string, unknown>>) => {
      value.timers = {
        ...value.timers,
        "watch/tick": { armedAt: 1_000, used: 1, nextDue: 1_120 },
      };
    },
  ],
  [
    "removed it",
    (value: Record<string, Record<string, unknown>>) => {
      delete value.attention?.["watch/tick"];
      delete value.timers?.["watch/tick"];
    },
  ],
])("asks nothing about a timer once another copy %s", async (_, change) => {
  const { harness, route, elsewhere } = await durableTimer(() => ({
    type: "handled",
  }));
  let held = false;
  harness.native.claim.mockImplementation(async () => held);
  await vi.advanceTimersByTimeAsync(65_000);
  expect(route).not.toHaveBeenCalled();
  elsewhere(change);
  held = true;
  await vi.advanceTimersByTimeAsync(40_000);
  expect(route).not.toHaveBeenCalled();
  expect(harness.run).not.toHaveBeenCalled();
  await harness.ctx.fiber.dispose();
});

it("asks nothing about a timer another copy ran once a save ahead of its check takes that in", async () => {
  let release: (() => void) | undefined;
  let holding = false;
  const { harness, route, elsewhere } = await durableTimer(
    ({ trigger }) => ({ type: trigger.type === "timer" ? "handled" : "turn" }),
    undefined,
    {
      occurrences: 3,
      attention: {
        "watch/deploys": {
          type: "event",
          interest_id: "t",
          enabled: true,
          kinds: [9],
          channels: [channel],
          tags: { t: ["deploy"] },
          since: 1,
        },
      },
      saving: () =>
        holding && !release
          ? new Promise<void>((resolve) => (release = resolve))
          : undefined,
    },
  );
  let held = false;
  harness.native.claim.mockImplementation(async () => held);
  await vi.advanceTimersByTimeAsync(61_000);
  elsewhere((value) => {
    value.timers = {
      ...value.timers,
      "watch/tick": { armedAt: 1_000, used: 1, nextDue: 1_120 },
    };
  });
  // A watch of the timer's Interest takes the agent back, and its wake's
  // history save is still going as the timer is checked.
  held = true;
  holding = true;
  harness.emit({ events: [deploy("w", { created_at: 1_061 })] });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(harness.run).toHaveBeenCalledTimes(1);
  expect(release).toBeDefined();
  release?.();
  await vi.advanceTimersByTimeAsync(20_000);
  const timers = () =>
    route.mock.calls.filter(([{ trigger }]) => trigger.type === "timer");
  expect(timers()).toHaveLength(0);
  // Its next occurrence is asked about as usual.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(timers()).toHaveLength(1);
  await harness.ctx.fiber.dispose();
});

it("asks about a due timer after a takeover when no other copy ran it", async () => {
  const { harness, route } = await durableTimer(() => ({ type: "handled" }));
  let held = false;
  harness.native.claim.mockImplementation(async () => held);
  await vi.advanceTimersByTimeAsync(65_000);
  held = true;
  await vi.advanceTimersByTimeAsync(40_000);
  expect(route).toHaveBeenCalledTimes(1);
  await harness.ctx.fiber.dispose();
});

it("asks once about a timer whose turn couldn't start, and starts it with that verdict once it can", async () => {
  const { harness, route, saved, find } = await durableTimer(() => ({
    type: "turn",
    note: "from the controller",
  }));
  await vi.advanceTimersByTimeAsync(63_000);
  expect(route).toHaveBeenCalledTimes(1);
  expect(harness.run).not.toHaveBeenCalled();
  // Its turn never started, so its occurrence isn't counted on disk.
  expect(saved().used ?? 0).toBe(0);
  find();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(harness.run).toHaveBeenCalledTimes(1);
  expect(route).toHaveBeenCalledTimes(1);
  await harness.ctx.fiber.dispose();
});

it("holds a handled timer, asking nothing again, until its count is saved", async () => {
  let full = true;
  const { harness, route, saved } = await durableTimer(
    () => ({ type: "handled" }),
    (value) => full && value.includes('"used":1'),
  );
  await vi.advanceTimersByTimeAsync(120_000);
  expect(route).toHaveBeenCalledTimes(1);
  expect(saved()).toEqual({ used: 0, listed: true });
  full = false;
  await vi.advanceTimersByTimeAsync(300_000);
  // Spent, its final occurrence takes it away, as after a turn.
  expect(saved().listed).toBe(false);
  expect(route).toHaveBeenCalledTimes(1);
  expect(harness.run).not.toHaveBeenCalled();
  await harness.ctx.fiber.dispose();
});

it("confirms cancelling a timer its controller is deciding only once that is saved", async () => {
  let full = true;
  const { harness, route, saved } = await durableTimer(
    () => new Promise<never>(() => {}),
    (value) => full && value.includes('"used":1'),
  );
  await vi.advanceTimersByTimeAsync(61_000);
  expect(route).toHaveBeenCalledTimes(1);
  const attention = harness.plugin.agents.handle(bot)?.attention;
  const [wake] = attention?.wakes({ watch: "tick" }).wakes ?? [];
  if (!attention || !wake) throw new Error("Expected a listed wake");
  let confirmed = false;
  const cancelled = Promise.resolve(
    callAttentionTool(attention, "wake_cancel", { wake: wake.id }),
  ).then(() => (confirmed = true));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(confirmed).toBe(false);
  full = false;
  await vi.advanceTimersByTimeAsync(6_000);
  await cancelled;
  expect(saved().used).toBe(1);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(route).toHaveBeenCalledTimes(1);
  expect(harness.run).not.toHaveBeenCalled();
  await harness.ctx.fiber.dispose();
});

it("leaves nothing registered when a view throws as it hears of a controller", async () => {
  const harness = await setup();
  let once = true;
  harness.service.subscribe(() => {
    if (!once) return;
    once = false;
    throw new Error("view broke");
  });
  const route = () => ({ type: "default" }) as const;
  expect(() =>
    installed(harness).registerController({ id: "test", title: "Test", route }),
  ).toThrow(/view broke/);
  expect(harness.service.controllers()).toEqual([]);
  // Its id is free again.
  installed(harness).registerController({ id: "test", title: "Test", route });
  expect(harness.service.controllers()).toEqual([
    { id: "example.v3/test", title: "Test" },
  ]);
});

it("lets another plugin start when a view throws at a new controller list", async () => {
  // Plugin status from the real runtime, on a root of its own: it tells
  // each listener in turn as a plugin starts and turns active, and a throw
  // stops the rest, `start` included.
  const runtimeRoot = new Context();
  const runtime = new PluginRuntime(runtimeRoot, async () => ({
    inject: [],
    apply: () => {},
  }));
  const info = (id: string) =>
    ({
      manifest: { id, name: id, apiVersion: 1 },
      source: "external",
      revision: "one",
      enabled: true,
      previous: null,
      reloadable: true,
    }) as never;
  const managed = new Set(["example.v3", "example.b"]);
  const harness = await setup({
    pluginActive: ((id: string, revision: string) =>
      managed.has(id) ? runtime.isActive(id, revision) : true) as () => boolean,
    subscribePlugin: (listener) => runtime.subscribe(listener),
  });
  const cleanup: (() => void)[] = [];
  try {
    // A view that throws at every new controller list, as the picker sees
    // one: by reference, so a fresh array of the same entries counts.
    let seen = harness.service.snapshot().controllers;
    let throws = 0;
    const unsubscribe = harness.service.subscribe(() => {
      const now = harness.service.snapshot().controllers;
      if (now === seen) return;
      seen = now;
      throws++;
      throw new Error("view broke");
    });
    cleanup.push(unsubscribe);
    // A registers a controller and turns active: the list it brings is new.
    installed(harness).registerController({
      id: "a",
      title: "A",
      route: () => ({ type: "default" }),
    });
    runtime.reconcile([info("example.v3")]);
    await vi.waitFor(() =>
      expect(runtime.snapshot()["example.v3"]?.status).toBe("active"),
    );
    expect(throws).toBe(1);
    // B, with no controller, starts after it, its list A's own.
    runtime.reconcile([info("example.v3"), info("example.b")]);
    await vi.waitFor(() =>
      expect(runtime.snapshot()["example.b"]?.status).toBe("active"),
    );
    expect(throws).toBe(1);
    expect(harness.service.controllers().map(({ id }) => id)).toEqual([
      "example.v3/a",
    ]);
  } finally {
    for (const stop of cleanup) stop();
    await runtime.dispose();
    await runtimeRoot.fiber.dispose();
  }
});
