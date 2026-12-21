import { describe, expect, it, vi } from "vitest";
import { appClient } from "../../buzz-mcp/app-client";
import { callSessionTool, type AddedTool } from "../../buzz-mcp/session-tools";
import {
  createLocalAgentActivity,
  stepText,
} from "../../features/agents/local-activity";
import { mcpFailureNote, mcpFailures } from "../../features/agents/mcp-servers";
import type { AgentHandle } from "../../features/agents/service";
import { ClaudeProcess, stepLabel } from "./claude";
vi.mock("../../features/agents/mcp-servers", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../features/agents/mcp-servers")
  >()),
  // The value of `docs`'s Authorization, in slot 00…a1.
  mcpValues: async () => ({
    BUZZMCP_00000000000000A1_417574686F72697A6174696F6E: "Bearer s3cret",
  }),
}));
import {
  backgroundTasks,
  type FakeClaude,
  fakeSpawn,
  flush,
  MODELS,
  sessionState,
} from "./claude-testing";

// A variable reference as Claude's config writes it, which it expands.
const REF = `$${"{TOKEN}"}`;

const launch = {
  cwd: "~/.buzz",
  systemPrompt: "<base>be useful</base>",
};

it("starts Claude as the SDK does and initializes it with the system prompt", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    model: "opus",
    effort: "high",
    sessionId: "new-session",
  });
  const [fake] = processes;
  expect(fake?.options.args).toEqual([
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--verbose",
    "--replay-user-messages",
    "--system-prompt-snapshot",
    "off",
    "--thinking-display",
    "summarized",
    "--strict-mcp-config",
    "--permission-mode",
    "bypassPermissions",
    "--model",
    "opus",
    "--effort",
    "high",
    "--session-id",
    "new-session",
  ]);
  expect(fake?.options).toMatchObject({
    cwd: "~/.buzz",
    env: {
      CLAUDECODE: null,
      CLAUDE_CODE_SESSION_ID: null,
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
      CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
    },
  });
  expect(fake?.received[0]).toMatchObject({
    type: "control_request",
    request: { subtype: "initialize", appendSystemPrompt: launch.systemPrompt },
  });
  expect(claude.sessionId).toBe("new-session");
  expect(claude.started).toBe(false);
});

it.each([
  [undefined, undefined],
  [200000, "200000"],
])("starts Claude compacting at %s tokens", async (compactAt, window) => {
  const { spawn, processes } = fakeSpawn();
  await ClaudeProcess.start(spawn, {
    ...launch,
    ...(compactAt && { compactAt }),
  });
  expect(processes[0]?.options.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(
    window,
  );
});

it("resumes a session on the system prompt it is launched with, not the one it saved", async () => {
  const { spawn, processes } = fakeSpawn();
  await ClaudeProcess.start(spawn, { ...launch, resume: "old-session" });
  const args = processes[0]?.options.args ?? [];
  expect(args).toContain("--resume");
  expect(args[args.indexOf("--system-prompt-snapshot") + 1]).toBe("off");
});

it("lets its Buzz credential act as its agent before it initializes", async () => {
  const { spawn, processes } = fakeSpawn();
  const agent = { pubkey: "ab".repeat(32), relay: "wss://relay.example" };
  await ClaudeProcess.start(spawn, { ...launch, agent });
  const [fake] = processes;
  expect(fake?.options.agentCredential).toBe(true);
  expect(fake?.actedAs).toEqual([agent]);
  expect(fake?.received[0]).toMatchObject({
    request: { subtype: "initialize" },
  });
});

it("fails to start, and stops, when its credential cannot act as its agent", async () => {
  const { spawn, processes } = fakeSpawn();
  await expect(
    ClaudeProcess.start(
      async (id, options) => ({
        ...(await spawn(id, options)),
        actAs: async () => {
          throw new Error("revoked");
        },
      }),
      { ...launch, agent: { pubkey: "ab".repeat(32), relay: "wss://r" } },
    ),
  ).rejects.toThrow("revoked");
  expect(processes[0]?.killed).toBe(true);
  expect(processes[0]?.received).toEqual([]);
});

it("asks no credential for a discovery probe", async () => {
  const { spawn, processes } = fakeSpawn();
  await ClaudeProcess.start(spawn, { ...launch, discovery: true });
  expect(processes[0]?.options.agentCredential).toBe(false);
});

it("resolves a message once the session is idle, and keeps the process for the next", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  await expect(claude.send("hello")).resolves.toEqual({ ok: true });
  expect(claude.started).toBe(true);
  expect(claude.busy).toBe(false);
  await expect(claude.send("again")).resolves.toEqual({ ok: true });
  expect(processes).toHaveLength(1);
  expect(processes[0]?.prompts).toEqual(["hello", "again"]);
});

it("is active in a turn of its own or with background work, but not for ambient tasks", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  await claude.send("start a build");
  const quiet = vi.fn();
  claude.onQuiet = quiet;
  const [fake] = processes;
  expect(claude.active).toBe(false);
  backgroundTasks(fake, { ambient: true });
  expect(claude.active).toBe(false);
  backgroundTasks(fake, { ambient: true }, {});
  expect(claude.active).toBe(true);
  backgroundTasks(fake);
  expect(claude.active).toBe(false);
  sessionState(fake, "running");
  expect(claude.active).toBe(true);
  expect(claude.busy).toBe(false);
  await claude.interrupt();
  if (!fake) throw new Error("Expected Claude process");
  expect(interrupts(fake)).toHaveLength(1);
  sessionState(fake, "idle");
  expect(claude.active).toBe(false);
  expect(quiet).toHaveBeenCalledTimes(2);
  fake.hold = true;
  const later = claude.send("later");
  await flush();
  fake.finish({ error: "Provider failed" });
  await expect(later).resolves.toEqual({ ok: false, error: "Provider failed" });
});

it("answers both messages of a turn that took a second one mid-way", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.hold = true;
  const first = claude.send("first");
  const second = claude.send("second");
  expect(claude.busy).toBe(true);
  let done = false;
  void first.then(() => {
    done = true;
  });
  await flush();
  expect(done).toBe(false);
  fake.finish();
  await expect(first).resolves.toEqual({ ok: true });
  await expect(second).resolves.toEqual({ ok: true });
});

it("runs a turn at the effort asked for, and the next without one at the session's own", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  await claude.send("plain");
  expect(fake.received.map((message) => message.type)).toEqual([
    "control_request",
    "user",
  ]);
  await claude.send("hard", { effort: "xhigh" });
  fake.hold = true;
  const quick = claude.send("quick", { effort: "low" });
  // Folded into the running turn, a message without an effort keeps it.
  const steer = claude.send("also");
  await flush();
  fake.finish();
  await Promise.all([quick, steer]);
  fake.hold = false;
  await claude.send("after");
  expect(fake.prompts).toEqual(["plain", "hard", "quick", "also", "after"]);
  expect(fake.efforts).toEqual(["high", "xhigh", "low", "low", "high"]);
  // The session's own level is read once, before the first change.
  expect(
    fake.received.filter(
      (message) =>
        (message.request as { subtype?: string } | undefined)?.subtype ===
        "get_settings",
    ),
  ).toHaveLength(1);
});

it("runs a turn on the model asked for, and the next without one on the session's own", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    model: "opus",
    sessionId: "s1",
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  await expect(claude.models()).resolves.toEqual(
    expect.arrayContaining([expect.objectContaining({ value: "haiku" })]),
  );
  await claude.send("plain");
  fake.hold = true;
  const quick = claude.send("quick", { model: "haiku" });
  // Folded into the running turn, a message without a model keeps it.
  const steer = claude.send("also");
  await flush();
  fake.finish();
  await Promise.all([quick, steer]);
  fake.hold = false;
  await claude.send("after");
  expect(fake.models).toEqual(["opus", "haiku", "haiku", "opus"]);
  // The session reports its own model, not the picked one.
  await expect(claude.readModel()).resolves.toBe("claude-opus-5-5");
  expect(
    fake.received
      .map((message) => message.request as { subtype?: string; model?: string })
      .filter((request) => request?.subtype === "set_model")
      .map((request) => request.model),
  ).toEqual(["haiku", "opus"]);
});

it("moves activity only when the exact follow-up is acknowledged, without ending the turn", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.hold = true;
  // Hold acknowledgment explicitly, independently from turn completion.
  const emit = fake.emit;
  fake.emit = (message) => {
    if (message.isReplay !== true) emit(message);
  };
  const first = { step: vi.fn(), acknowledged: vi.fn(), superseded: vi.fn() };
  const second = { step: vi.fn(), acknowledged: vi.fn(), superseded: vi.fn() };
  const sent = claude.send("same text", first);
  const a = fake.received.find((m) => m.type === "user");
  if (!a) throw new Error("Expected first request");
  const tool = (name: string) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", name, input: {} }] },
  });
  emit({ ...a, isReplay: true });
  expect(first.acknowledged).toHaveBeenCalledOnce();
  expect(first.acknowledged).toHaveBeenCalledWith(undefined);
  const steered = claude.send("same text", second);
  const b = fake.received.filter((m) => m.type === "user").at(-1);
  if (!b) throw new Error("Expected follow-up");
  emit(tool("Read"));
  expect(first.step).toHaveBeenLastCalledWith("Read", undefined, undefined);
  expect(second.step).not.toHaveBeenCalled();
  // Neither a tool result nor a same-text echo with an unknown id admits work.
  emit({ type: "user", uuid: b.uuid, message: { content: "tool result" } });
  emit({ ...b, uuid: "unknown", isReplay: true });
  expect(second.acknowledged).not.toHaveBeenCalled();
  emit({ ...b, isReplay: true });
  expect(first.superseded).toHaveBeenCalledOnce();
  expect(second.acknowledged).toHaveBeenCalledOnce();
  expect(second.acknowledged).toHaveBeenCalledWith({ steering: true });
  emit({ ...b, isReplay: true });
  const watched = claude.send("watched event");
  const watch = fake.received.filter((m) => m.type === "user").at(-1);
  emit({ ...watch, isReplay: true });
  emit(tool("Bash"));
  expect(first.step).not.toHaveBeenCalledWith("Bash", undefined, undefined);
  expect(second.step).toHaveBeenLastCalledWith("Bash", undefined, undefined);
  expect(first.superseded).toHaveBeenCalledOnce();
  const other = {
    step: vi.fn(),
    superseded: vi.fn(),
    activityScope: "other-thread",
  };
  const elsewhere = claude.send("other thread", other);
  const third = fake.received.filter((m) => m.type === "user").at(-1);
  emit({ ...third, isReplay: true });
  emit(tool("Grep"));
  expect(second.superseded).not.toHaveBeenCalled();
  expect(second.step).toHaveBeenLastCalledWith("Grep", undefined, undefined);
  expect(other.step).toHaveBeenLastCalledWith("Grep", undefined, undefined);
  expect(claude.busy).toBe(true);
  fake.finish();
  await watched;
  await elsewhere;
  await expect(sent).resolves.toEqual({ ok: true });
  await expect(steered).resolves.toEqual({ ok: true });
  emit(tool("Edit"));
  expect(second.step).not.toHaveBeenCalledWith("Edit", undefined, undefined);
});

it("settles on each result when Claude does not report idle", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(
    (id, options) => spawn(id, { ...options, env: {} }),
    { ...launch, sessionId: "s1" },
  );
  expect(processes[0]?.options.env).toEqual({});
  await expect(claude.send("hello")).resolves.toEqual({ ok: true });
  expect(claude.busy).toBe(false);
});

it("reports a turn that ends in an error with Claude's own words", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.hold = true;
  const sent = claude.send("hello");
  await flush();
  fake.finish({ error: "Credit balance is too low" });
  await expect(sent).resolves.toEqual({
    ok: false,
    error: "Credit balance is too low",
  });
});

const interrupts = (fake: { received: Record<string, unknown>[] }) =>
  fake.received.filter(
    (message) =>
      message.type === "control_request" &&
      (message.request as { subtype?: string }).subtype === "interrupt",
  );
/** Ends the open turn as Claude does one stopped in the middle of a tool;
 * an older `claude` reports no idle. */
const abortTools = (
  fake: { emit(message: Record<string, unknown>): void },
  idle = true,
) => {
  fake.emit({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    terminal_reason: "aborted_tools",
    result: "Tool use was interrupted",
    session_id: "s1",
  });
  if (idle)
    fake.emit({
      type: "system",
      subtype: "session_state_changed",
      state: "idle",
      session_id: "s1",
    });
};

it("interrupts a running turn with a control request, and does nothing when idle", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  await claude.interrupt();
  expect(interrupts(fake)).toEqual([]);
  fake.hold = true;
  const sent = claude.send("hello");
  await flush();
  await claude.interrupt();
  expect(interrupts(fake)).toEqual([
    expect.objectContaining({ request: { subtype: "interrupt" } }),
  ]);
  fake.finish();
  await expect(sent).resolves.toEqual({ ok: true });
  await claude.interrupt();
  expect(interrupts(fake)).toHaveLength(1);
});

it("settles a stopped turn that Claude ends as aborted tools as stopped, not failed", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.hold = true;
  const sent = claude.send("hello");
  await flush();
  await claude.interrupt();
  abortTools(fake);
  await expect(sent).resolves.toEqual({ ok: true, stopped: true });
  expect(claude.busy).toBe(false);
});

/** A Claude whose Buzz tools run through the real app client: its first
 * `mem_get` of `later` holds until `release`, and other reads answer at once.
 * With `holdStops`, Claude answers a Stop only when the test does. */
async function heldTurns(
  env?: Record<string, string>,
  added: AddedTool[] = [],
) {
  const { spawn, processes } = fakeSpawn();
  const stops: string[] = [];
  let holdStops = false;
  let release: (() => void) | undefined;
  let entered!: () => void;
  const reading = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let later = 0;
  const memories = vi.fn(async (slug?: string) => {
    if (slug === "mem/later" && ++later === 1) {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return {
      entries: [{ slug: slug ?? "core", body: `${slug} notes`, createdAt: 1 }],
      partial: false,
    };
  });
  const signals: AbortSignal[] = [];
  const tools = vi.fn(
    async (_conversation: unknown, message: unknown, signal: AbortSignal) => {
      signals.push(signal);
      const { id, params } = message as {
        id: number;
        params: { name: string; arguments: Record<string, unknown> };
      };
      const client = appClient(
        { pubkey: "agent", key: "agent" } as unknown as AgentHandle,
        { read: vi.fn(), memories, signal, callSignal: signal },
      );
      return callSessionTool(
        client,
        {},
        params.name,
        params.arguments,
        added,
      ).then(
        (text) => ({ jsonrpc: "2.0", id, result: { content: [{ text }] } }),
        (error: Error) => ({
          jsonrpc: "2.0",
          id,
          result: { isError: true, content: [{ text: error.message }] },
        }),
      );
    },
  );
  const claude = await ClaudeProcess.start(
    async (id, options) => {
      const process = await spawn(id, env ? { ...options, env } : options);
      return {
        ...process,
        write: async (data: string) => {
          const stop = holdStops && data.includes('"subtype":"interrupt"');
          if (!stop) return process.write(data);
          stops.push(JSON.parse(data).request_id);
        },
      };
    },
    { ...launch, sessionId: "s1", tools },
  );
  claude.conversation = "chan/root";
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  const answer = async (requestId: string) => {
    const of = (message: Record<string, unknown>) =>
      (message.response as { request_id?: string } | undefined)?.request_id ===
      requestId;
    await vi.waitFor(() => expect(fake.received.some(of)).toBe(true));
    return JSON.stringify(fake.received.find(of));
  };
  const ask = (requestId: string, slug = "later", name = "mem_get") =>
    fake.emit({
      type: "control_request",
      request_id: requestId,
      request: {
        subtype: "mcp_message",
        server_name: "buzz",
        message: {
          jsonrpc: "2.0",
          id: requestId,
          method: "tools/call",
          params: { name, arguments: { slug } },
        },
      },
    });
  const answerStop = (requestId: string | undefined) =>
    fake.emit({
      type: "control_response",
      response: { subtype: "success", request_id: requestId },
    });
  return {
    claude,
    fake,
    stops,
    holdStops: () => {
      holdStops = true;
    },
    answerStop,
    memories,
    signals,
    reading,
    ask,
    answer,
    release: () => release?.(),
  };
}

it("keeps an added tool canceled after Stop while a new turn can write", async () => {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const signals: AbortSignal[] = [];
  const publish = vi.fn();
  let calls = 0;
  const t = await heldTurns(undefined, [
    {
      name: "notes_write",
      description: "Write a note.",
      inputSchema: { type: "object" },
      async call(client) {
        const first = ++calls === 1;
        if (first) entered();
        if (!client.signal) throw new Error("No request cancellation signal");
        const signal = client.signal;
        signals.push(signal);
        if (first) await waiting;
        signal.throwIfAborted();
        publish();
        return "saved";
      },
    },
  ]);
  try {
    t.fake.hold = true;
    const stopped = t.claude.send("write");
    await flush();
    t.ask("r1", "later", "notes_write");
    await started;
    expect(signals[0]?.aborted).toBe(false);
    await t.claude.interrupt();
    expect(signals[0]?.aborted).toBe(true);
    abortTools(t.fake);
    await expect(stopped).resolves.toEqual({ ok: true, stopped: true });
    void t.claude.send("write again");
    await flush();
    t.ask("r2", "later", "notes_write");
    expect(await t.answer("r2")).toContain("saved");
    expect(signals[1]?.aborted).toBe(false);
    release();
    expect(await t.answer("r1")).toContain('"isError":true');
    expect(publish).toHaveBeenCalledOnce();
  } finally {
    release();
    t.fake.finish();
  }
});

it("withholds a read an unprotected Stop overtook, which later work cannot revive", async () => {
  const t = await heldTurns();
  try {
    t.fake.hold = true;
    const stopped = t.claude.send("check my notes");
    await flush();
    t.ask("r1");
    await t.reading;
    await t.claude.interrupt();
    t.release();
    const refused = await t.answer("r1");
    expect(refused).toContain('"isError":true');
    expect(refused).not.toContain("later notes");
    abortTools(t.fake);
    await expect(stopped).resolves.toEqual({ ok: true, stopped: true });

    // The next message is new work; the stopped call stays stopped.
    void t.claude.send("again");
    await flush();
    t.ask("r2");
    expect(await t.answer("r2")).toContain("later notes");
    expect(t.signals[0]?.aborted).toBe(true);
    expect(t.signals[1]?.aborted).toBe(false);
  } finally {
    t.release();
    t.fake.finish();
  }
});

it("answers a turn of its own after a Stop, while a call held across the Stop stays refused", async () => {
  const t = await heldTurns();
  try {
    t.fake.hold = true;
    const stopped = t.claude.send("check my notes");
    await flush();
    t.ask("r1");
    await t.reading;
    await t.claude.interrupt();
    abortTools(t.fake);
    await expect(stopped).resolves.toEqual({ ok: true, stopped: true });

    // A finished background task starts a turn with no message from Buzz.
    sessionState(t.fake, "running");
    t.ask("r2", "core");
    t.ask("r3");
    const memory = await t.answer("r2");
    expect(memory).not.toContain('"isError":true');
    expect(memory).toContain("core notes");
    expect(await t.answer("r3")).toContain("later notes");

    t.release();
    const refused = await t.answer("r1");
    expect(refused).toContain('"isError":true');
    expect(refused).not.toContain("later notes");
    sessionState(t.fake, "idle");
  } finally {
    t.release();
  }
});

it.each([
  ["reports idle", undefined],
  ["settles per result", {}],
])(
  "keeps a message sent while a Stop lands in the stopped turn, when Claude %s",
  async (_, env) => {
    const t = await heldTurns(env);
    const idle = !env;
    t.fake.hold = true;
    const stopped = t.claude.send("check my notes");
    await flush();
    if (idle) sessionState(t.fake, "running");
    await t.claude.interrupt();
    const folded = t.claude.send("and the later ones");
    await flush();
    // A call the stopped turn makes late is still stopped.
    t.ask("r1", "core");
    t.ask("r2");
    expect(await t.answer("r1")).toContain('"isError":true');
    expect(await t.answer("r2")).toContain('"isError":true');
    expect(t.memories).not.toHaveBeenCalled();
    let settled = false;
    void stopped.then(() => {
      settled = true;
    });
    abortTools(t.fake, false);
    await flush();
    // Claude that reports idle settles there, not at the result.
    expect(settled).toBe(!idle);
    if (idle) sessionState(t.fake, "idle");
    await expect(stopped).resolves.toEqual({ ok: true, stopped: true });
    await expect(folded).resolves.toEqual({ ok: true, stopped: true });

    // The next message is new work, whose calls answer.
    const next = t.claude.send("next");
    await flush();
    t.ask("r3", "core");
    t.ask("r4");
    expect(await t.answer("r3")).toContain("core notes");
    await t.reading;
    t.release();
    expect(await t.answer("r4")).toContain("later notes");
    t.fake.finish();
    await expect(next).resolves.toEqual({ ok: true });
  },
);

it("stops a turn that starts while an earlier Stop awaits Claude's answer", async () => {
  const t = await heldTurns();
  t.holdStops();
  t.fake.hold = true;
  const sent = t.claude.send("check my notes");
  await flush();
  const first = t.claude.interrupt();
  abortTools(t.fake);
  await expect(sent).resolves.toEqual({ ok: true, stopped: true });

  // Claude starts a turn of its own before answering the first Stop.
  sessionState(t.fake, "running");
  const second = t.claude.interrupt();
  expect(t.stops).toHaveLength(2);
  t.ask("r1", "core");
  expect(await t.answer("r1")).toContain('"isError":true');
  t.answerStop(t.stops[0]);
  t.answerStop(t.stops[1]);
  await expect(first).resolves.toBeUndefined();
  await expect(second).resolves.toBeUndefined();
  sessionState(t.fake, "idle");
});

it("asks Claude once for Stops made together, which share its refusal", async () => {
  const t = await heldTurns();
  t.fake.hold = true;
  t.fake.interruptError = "not now";
  const sent = t.claude.send("check my notes");
  await flush();
  const first = t.claude.interrupt();
  const second = t.claude.interrupt();
  await expect(first).rejects.toThrow("Claude did not stop: not now");
  await expect(second).rejects.toThrow("Claude did not stop: not now");
  expect(interrupts(t.fake)).toHaveLength(1);
  // Claude refused, so the turn and its calls go on.
  t.ask("r1", "core");
  expect(await t.answer("r1")).toContain("core notes");
  t.fake.finish();
  await expect(sent).resolves.toEqual({ ok: true });
});

it("keeps work stopped when Claude refuses a repeated Stop", async () => {
  const t = await heldTurns();
  t.fake.hold = true;
  const sent = t.claude.send("check my notes");
  await flush();
  await t.claude.interrupt();
  t.fake.interruptError = "already stopping";
  await expect(t.claude.interrupt()).rejects.toThrow(
    "Claude did not stop: already stopping",
  );
  t.ask("r1", "core");
  expect(await t.answer("r1")).toContain('"isError":true');
  abortTools(t.fake);
  await expect(sent).resolves.toEqual({ ok: true, stopped: true });
});

it("still reports aborted tools as a failure when the owner did not stop the turn", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.hold = true;
  const sent = claude.send("hello");
  await flush();
  abortTools(fake);
  await expect(sent).resolves.toEqual({
    ok: false,
    error: "Tool use was interrupted",
  });
});

it("forgets a stop once its turn ends, so a later failure is reported", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.hold = true;
  const stopped = claude.send("first");
  await flush();
  await claude.interrupt();
  abortTools(fake);
  await expect(stopped).resolves.toEqual({ ok: true, stopped: true });
  const next = claude.send("second");
  await flush();
  fake.finish({ error: "Credit balance is too low" });
  await expect(next).resolves.toEqual({
    ok: false,
    error: "Credit balance is too low",
  });
});

it("does not carry a stopped turn of its own into the next message", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  sessionState(fake, "running");
  await claude.interrupt();
  abortTools(fake);
  expect(claude.active).toBe(false);
  await expect(claude.send("next")).resolves.toEqual({ ok: true });
});

it("throws when Claude refuses to stop, and reports a later real error", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.hold = true;
  fake.interruptError = "not now";
  const sent = claude.send("hello");
  await flush();
  await expect(claude.interrupt()).rejects.toThrow(
    "Claude did not stop: not now",
  );
  fake.finish({ error: "Credit balance is too low" });
  await expect(sent).resolves.toEqual({
    ok: false,
    error: "Credit balance is too low",
  });
});

it("fails what is waiting when the process exits, with its last stderr line", async () => {
  const { spawn } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    resume: "gone",
  });
  expect(claude.sessionId).toBe("gone");
  await expect(claude.send("hello")).resolves.toEqual({
    ok: false,
    error: "No conversation found with session ID: gone",
  });
  expect(claude.running).toBe(false);
  expect(claude.started).toBe(false);
  await expect(claude.send("more")).resolves.toMatchObject({ ok: false });
});

it("allows tool use and acknowledges hooks it is asked about", async () => {
  const { spawn, processes } = fakeSpawn();
  await ClaudeProcess.start(spawn, { ...launch, sessionId: "s1" });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.emit({
    type: "control_request",
    request_id: "r1",
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      input: { command: "ls" },
    },
  });
  fake.emit({
    type: "control_request",
    request_id: "r2",
    request: { subtype: "hook_callback", callback_id: "h" },
  });
  fake.emit({
    type: "control_request",
    request_id: "r3",
    request: { subtype: "mcp_message" },
  });
  await flush();
  const responses = fake.received
    .filter((message) => message.type === "control_response")
    .map((message) => message.response);
  expect(responses).toEqual([
    {
      subtype: "success",
      request_id: "r1",
      response: { behavior: "allow", updatedInput: { command: "ls" } },
    },
    { subtype: "success", request_id: "r2", response: {} },
    {
      subtype: "error",
      request_id: "r3",
      error: "Buzz does not handle mcp_message",
    },
  ]);
});

it("cancels a Buzz tool still running when its turn settles, failed or not, and serves the next turn's", async () => {
  const { spawn, processes } = fakeSpawn();
  const signals: AbortSignal[] = [];
  let called = () => {};
  const tools = vi.fn(
    (_conversation: unknown, _message: unknown, signal: AbortSignal) => {
      signals.push(signal);
      called();
      return new Promise<never>(() => {});
    },
  );
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
    tools,
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.hold = true;
  const call = (id: string) => {
    const reached = new Promise<void>((resolve) => {
      called = resolve;
    });
    fake.emit({
      type: "control_request",
      request_id: id,
      request: {
        subtype: "mcp_message",
        server_name: "buzz",
        message: { jsonrpc: "2.0", id: 3, method: "tools/call" },
      },
    });
    return reached;
  };
  const taken = (text: string) => {
    let submitted = () => {};
    const written = new Promise<void>((resolve) => {
      submitted = resolve;
    });
    return { settled: claude.send(text, { submitted }), written };
  };
  const failed = taken("first");
  await failed.written;
  await call("r1");
  expect(signals).toHaveLength(1);
  expect(signals[0]?.aborted).toBe(false);
  fake.finish({ error: "Credit balance is too low" });
  await expect(failed.settled).resolves.toMatchObject({ ok: false });
  expect(signals[0]?.aborted).toBe(true);
  const ok = taken("second");
  await ok.written;
  await call("r2");
  expect(signals).toHaveLength(2);
  expect(signals[1]?.aborted).toBe(false);
  fake.finish();
  await expect(ok.settled).resolves.toEqual({ ok: true });
  expect(signals[1]?.aborted).toBe(true);
});

it("gives each Buzz tool call its session's context size, from its last model call", async () => {
  const { spawn, processes } = fakeSpawn();
  const sizes: unknown[] = [];
  const tools = vi.fn(
    async (
      _conversation: unknown,
      message: unknown,
      _signal: AbortSignal,
      _check?: () => void,
      tokens?: number,
    ) => {
      sizes.push(tokens);
      return { jsonrpc: "2.0", id: (message as { id: number }).id, result: {} };
    },
  );
  await ClaudeProcess.start(spawn, { ...launch, sessionId: "s1", tools });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  let id = 0;
  const call = async () => {
    const before = sizes.length;
    fake.emit({
      type: "control_request",
      request_id: `r${++id}`,
      request: {
        subtype: "mcp_message",
        server_name: "buzz",
        message: { jsonrpc: "2.0", id, method: "tools/call" },
      },
    });
    await vi.waitFor(() => expect(sizes).toHaveLength(before + 1));
  };
  const assistant = (
    usage: Record<string, number>,
    more: Record<string, unknown> = {},
  ) =>
    fake.emit({
      type: "assistant",
      session_id: "s1",
      parent_tool_use_id: null,
      message: { role: "assistant", content: [], usage },
      ...more,
    });
  // No model call yet.
  await call();
  assistant({
    input_tokens: 3,
    cache_creation_input_tokens: 120,
    cache_read_input_tokens: 435_000,
    output_tokens: 200,
  });
  // A subagent's call has its own context, and a synthetic one no usage.
  assistant({ input_tokens: 9_000 }, { parent_tool_use_id: "toolu_1" });
  assistant({ input_tokens: 0, output_tokens: 0 });
  await call();
  // Another session says nothing of this one's size.
  fake.emit({ type: "system", subtype: "status", session_id: "s2" });
  await call();
  expect(sizes).toEqual([undefined, 435_323, undefined]);
});

it.each([
  [
    "reports its state",
    (fake: FakeClaude) => sessionState(fake, "running"),
    (fake: FakeClaude) => sessionState(fake, "idle"),
  ],
  [
    "is too old to report its state",
    () => {},
    (fake: FakeClaude) =>
      fake.emit({ type: "result", subtype: "success", is_error: false }),
  ],
])(
  "cancels a Buzz tool called in a turn of its own when that turn ends, on a claude that %s",
  async (_, start, end) => {
    const { spawn, processes } = fakeSpawn();
    const signals: AbortSignal[] = [];
    let called = () => {};
    const tools = vi.fn(
      (_conversation: unknown, _message: unknown, signal: AbortSignal) => {
        signals.push(signal);
        called();
        return new Promise<never>(() => {});
      },
    );
    await ClaudeProcess.start(spawn, {
      ...launch,
      sessionId: "s1",
      tools,
    });
    const fake = processes[0];
    if (!fake) throw new Error("no process");
    const call = (id: string) => {
      const reached = new Promise<void>((resolve) => {
        called = resolve;
      });
      fake.emit({
        type: "control_request",
        request_id: id,
        request: {
          subtype: "mcp_message",
          server_name: "buzz",
          message: { jsonrpc: "2.0", id: 3, method: "tools/call" },
        },
      });
      return reached;
    };
    start(fake);
    await call("r1");
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    end(fake);
    expect(signals[0]?.aborted).toBe(true);
    start(fake);
    await call("r2");
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);
  },
);

it("cancels a Buzz tool that is still running when its process stops", async () => {
  const { spawn, processes } = fakeSpawn();
  const signals: AbortSignal[] = [];
  const tools = vi.fn(
    (_conversation: unknown, _message: unknown, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<never>(() => {});
    },
  );
  const claude = await ClaudeProcess.start(spawn, { ...launch, tools });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.emit({
    type: "control_request",
    request_id: "r1",
    request: {
      subtype: "mcp_message",
      server_name: "buzz",
      message: { jsonrpc: "2.0", id: 3, method: "tools/call" },
    },
  });
  await vi.waitFor(() => expect(signals).toHaveLength(1));
  expect(signals[0]?.aborted).toBe(false);
  await claude.kill();
  expect(signals[0]?.aborted).toBe(true);
});

it("tells a new turn which of the agent's servers failed to start, waiting while one starts", async () => {
  const { spawn, processes } = fakeSpawn();
  const agent = { pubkey: "ef".repeat(32), relay: "wss://relay" };
  const mcp = {
    servers: [
      {
        name: "docs",
        enabled: true,
        slot: "00000000000000a1",
        transport: "http" as const,
        url: "https://docs.test/mcp",
        headers: ["Authorization"],
      },
    ],
    enabledInherited: [],
  };
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    tools: vi.fn(),
    mcp,
    agent,
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  const config = { headers: { Authorization: "Bearer s3cret" } };
  fake.mcpServers = [{ name: "docs", status: "pending", config }];
  setTimeout(() => {
    fake.mcpServers = [
      {
        name: "docs",
        status: "failed",
        error: "401 Bearer s3cret: ECONNREFUSED",
        config,
      },
      { name: "github", status: "failed", error: "the user's own" },
    ];
  }, 200);
  const failed = { docs: "401 [redacted]: ECONNREFUSED" };
  expect(await claude.mcpNote()).toBe(mcpFailureNote(failed));
  expect(mcpFailures(agent.pubkey)).toEqual(failed);
});

it("asks again when its init says a server did not connect", async () => {
  const { spawn, processes } = fakeSpawn();
  const agent = { pubkey: "ab".repeat(32), relay: "wss://relay" };
  const mcp = {
    servers: [
      {
        name: "docs",
        enabled: true,
        slot: "00000000000000a1",
        transport: "http" as const,
        url: "https://docs.test/mcp",
        headers: [],
      },
    ],
    enabledInherited: [],
  };
  await ClaudeProcess.start(spawn, { ...launch, tools: vi.fn(), mcp, agent });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.mcpServers = [{ name: "docs", status: "failed", error: "late" }];
  fake.emit({
    type: "system",
    subtype: "init",
    session_id: "s",
    mcp_servers: [{ name: "docs", status: "failed" }],
  });
  await vi.waitFor(() =>
    expect(mcpFailures(agent.pubkey)).toEqual({ docs: "late" }),
  );
});

it("asks for the values of only the servers in its config that have some", async () => {
  const { spawn, processes } = fakeSpawn();
  const server = (name: string, slot: string, headers: string[]) => ({
    name,
    enabled: true,
    slot,
    transport: "http" as const,
    url: `https://${name}.test/mcp`,
    headers,
  });
  const mcp = {
    servers: [
      server("docs", "00000000000000a1", ["TOKEN"]),
      server("open", "00000000000000b2", []),
    ],
    enabledInherited: [],
  };
  const tools = vi.fn();
  await ClaudeProcess.start(spawn, { ...launch, tools, mcp });
  // Without the Buzz tools it takes no `--mcp-config`, so no values.
  await ClaudeProcess.start(spawn, { ...launch, mcp });
  expect(processes[0]?.options.mcpSlots).toEqual(["00000000000000A1"]);
  expect(processes[1]?.options).not.toHaveProperty("mcpSlots");
});

it("starts none of Claude's own MCP servers but those the agent turned on, from a file only the user reads", async () => {
  const { spawn, processes } = fakeSpawn();
  const written: Record<string, unknown>[] = [];
  const removed: string[] = [];
  const github = {
    command: "gh-mcp",
    env: { GITHUB_TOKEN: REF, PLAIN: "s3cret" },
  };
  const started = (enabledInherited: string[]) =>
    ClaudeProcess.start(spawn, {
      ...launch,
      tools: vi.fn(),
      mcp: { servers: [], enabledInherited },
      nativeMcp: async () => ({
        servers: [],
        definitions: {
          github,
          other: { command: "other" },
          "plugin:tools:db": { command: "/plugins/tools/db" },
        },
        print: () => "",
      }),
      mcpFile: async (config) => {
        written.push(config);
        return {
          path: "/private/mcp.json",
          remove: async () => void removed.push("/private/mcp.json"),
        };
      },
    });
  await started([]);
  await started(["github"]);
  const [none, one] = processes.map((p) => p.options.args ?? []);
  expect(none).toContain("--strict-mcp-config");
  expect(none).not.toContain("/private/mcp.json");
  expect(one).toContain("--strict-mcp-config");
  expect(one?.[one.indexOf("/private/mcp.json") - 1]).toBe("--mcp-config");
  // Copied as the config has it; no value reaches the command line. A
  // plugin's server, which strict mode keeps from starting itself, too.
  expect(written).toEqual([{ mcpServers: { github } }]);
  expect(one?.join(" ")).not.toContain("/plugins/tools/db");
  expect(one?.join(" ")).not.toContain("s3cret");
  expect(one).not.toContain("--disallowedTools");
  processes[1]?.exit(0);
  await vi.waitFor(() => expect(removed).toEqual(["/private/mcp.json"]));
});

it("serves the Buzz tools over the pipe and ends a turn on a final send or subthread reply", async () => {
  const { spawn, processes } = fakeSpawn();
  const tools = vi.fn(async (_conversation: unknown, message: unknown) => ({
    jsonrpc: "2.0",
    id: (message as { id: number }).id,
    result: { content: [{ type: "text", text: "sent" }] },
  }));
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "s1",
    tools,
  });
  claude.conversation = "chan/root";
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  const config =
    fake.options.args?.[fake.options.args.indexOf("--mcp-config") + 1];
  expect(JSON.parse(config ?? "{}")).toEqual({
    // Each tool says whether it loads up front, not the server.
    mcpServers: { buzz: { type: "sdk", name: "buzz" } },
  });
  expect(fake.received[0]).toMatchObject({
    request: {
      sdkMcpServers: ["buzz"],
      hooks: {
        PostToolUse: [
          { hookCallbackIds: ["buzz:PostToolUse"] },
          {
            matcher: "mcp__buzz__(send|reply_in_subthread)",
            hookCallbackIds: ["final"],
          },
        ],
      },
    },
  });
  fake.hold = true;
  void claude.send("hi");
  const call = { jsonrpc: "2.0", id: 3, method: "tools/call" };
  fake.emit({
    type: "control_request",
    request_id: "r1",
    request: { subtype: "mcp_message", server_name: "buzz", message: call },
  });
  const hook = (final: boolean, tool = "send") => ({
    type: "control_request",
    request_id: `final-${tool}-${final}`,
    request: {
      subtype: "hook_callback",
      callback_id: "final",
      input: {
        tool_name: `mcp__buzz__${tool}`,
        tool_input: { text: "done", final },
        tool_response: [{ type: "text", text: "sent" }],
      },
    },
  });
  fake.emit(hook(false));
  fake.emit(hook(true));
  fake.emit(hook(true, "reply_in_subthread"));
  await flush();
  expect(tools).toHaveBeenCalledWith(
    "chan/root",
    call,
    expect.any(AbortSignal),
    expect.any(Function),
    // It has made no model call yet.
    undefined,
  );
  const responses = fake.received
    .filter((message) => message.type === "control_response")
    .map((message) => message.response);
  expect(responses).toEqual([
    { subtype: "success", request_id: "final-send-false", response: {} },
    {
      subtype: "success",
      request_id: "final-send-true",
      response: { continue: false },
    },
    {
      subtype: "success",
      request_id: "final-reply_in_subthread-true",
      response: { continue: false },
    },
    {
      subtype: "success",
      request_id: "r1",
      response: {
        mcp_response: {
          jsonrpc: "2.0",
          id: 3,
          result: { content: [{ type: "text", text: "sent" }] },
        },
      },
    },
  ]);
});

it("reads messages split across output chunks", async () => {
  let stdout: ((data: string) => void) | undefined;
  const claude = await ClaudeProcess.start(
    async (_id, options) => {
      stdout = options?.onStdout;
      return {
        write: async () => undefined,
        end: async () => undefined,
        kill: async () => undefined,
        exited: new Promise(() => undefined),
      };
    },
    { ...launch, sessionId: "s1" },
  );
  const line = JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "s2",
  });
  stdout?.(line.slice(0, 10));
  expect(claude.started).toBe(false);
  stdout?.(`${line.slice(10)}\n`);
  expect(claude.started).toBe(true);
  expect(claude.sessionId).toBe("s2");
});

describe("stepLabel", () => {
  const msg = (content: unknown) => ({
    type: "assistant",
    message: { content },
  });
  it("names the latest tool with its target, thought or reply block", () => {
    expect(
      stepLabel(
        msg([
          { type: "tool_use", name: "Read", input: { file_path: "/a/b.txt" } },
        ]),
      ),
    ).toEqual({ tool: "Read", target: "b.txt" });
    expect(
      stepLabel(
        msg([
          {
            type: "tool_use",
            name: "Bash",
            input: { command: "ls", description: "List files" },
          },
        ]),
      ),
    ).toEqual({ tool: "Bash", target: "List files" });
    expect(
      stepLabel(msg([{ type: "tool_use", name: "mcp__buzz__send_message" }])),
    ).toEqual({ tool: "send_message", origin: "buzz" });
    // A Buzz tool is reported by its bare name and its origin, which the
    // step text titles.
    const buzz = stepLabel(
      msg([{ type: "tool_use", name: "mcp__buzz__search" }]),
    );
    expect(buzz).toEqual({ tool: "search", origin: "buzz" });
    expect(buzz && stepText(buzz)).toBe("Search messages");
    // Another server's tool of the same name is not Buzz's.
    const docs = stepLabel(
      msg([
        {
          type: "tool_use",
          name: "mcp__docs__search",
          input: { query: "release notes" },
        },
      ]),
    );
    expect(docs).toEqual({ tool: "search", target: "release notes" });
    expect(docs && stepText(docs)).toBe("search · release notes");
    expect(stepLabel(msg([{ type: "thinking" }]))).toEqual({
      tool: "Thinking",
    });
    expect(stepLabel(msg([{ type: "text", text: "hi" }]))).toEqual({
      tool: "Writing reply",
    });
    expect(stepLabel(msg("text"))).toBeUndefined();
    expect(stepLabel({ type: "assistant" })).toBeUndefined();
  });
});

it("dispatches SDK callbacks using the process session, independent of payload claims", async () => {
  const { spawn, processes } = fakeSpawn();
  const hook = vi.fn(async () => ({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
    },
  }));
  const process = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "owned",
    tools: async () => ({}),
    hook,
  });
  const fake = processes[0];
  if (!fake) throw new Error("no process");
  fake.emit({
    type: "control_request",
    request_id: "hook1",
    request: {
      subtype: "hook_callback",
      callback_id: "buzz:PreToolUse",
      input: { session_id: "forged", tool_name: "Bash" },
    },
  });
  await flush();
  expect(hook).toHaveBeenCalledWith("owned", "PreToolUse", {
    session_id: "forged",
    tool_name: "Bash",
  });
  expect(fake.received).toContainEqual({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "hook1",
      response: {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
        },
      },
    },
  });
  await process.kill();
});

it.each(["quiet", "exit"] as const)(
  "releases native idle waiters on %s",
  async (end) => {
    const { spawn, processes } = fakeSpawn();
    const claude = await ClaudeProcess.start(spawn, {
      ...launch,
      sessionId: "idle",
    });
    await claude.send("start background work");
    const fake = processes[0];
    if (!fake) throw new Error("no process");
    backgroundTasks(fake, {});
    const settled = vi.fn();
    const idle = claude.idle().then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    if (end === "exit") fake.exit(0);
    else backgroundTasks(fake, { ambient: true });
    await idle;
    expect(settled).toHaveBeenCalledOnce();
    await claude.kill();
  },
);

it("holds idle across task removal until the notified continuation finishes", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "continuation",
  });
  await claude.send("start background");
  const fake = processes[0];
  if (!fake) throw new Error("missing process");
  fake.emit({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [{ task_id: "build" }],
  });
  const settled = vi.fn();
  const idle = claude.idle().then(settled);
  fake.emit({ type: "system", subtype: "task_notification", task_id: "build" });
  backgroundTasks(fake);
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  expect(claude.active).toBe(true);
  sessionState(fake, "running");
  sessionState(fake, "idle");
  await idle;
  expect(claude.active).toBe(false);
  await claude.kill();
});

it.each(["foreground", "continuation"] as const)(
  "settles task notifications consumed during %s work",
  async (work) => {
    const { spawn, processes } = fakeSpawn();
    const claude = await ClaudeProcess.start(spawn, {
      ...launch,
      sessionId: "overlap",
    });
    await claude.send("start background");
    const fake = processes[0];
    if (!fake) throw new Error("missing process");
    try {
      fake.emit({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "first" }, { task_id: "second" }],
      });
      if (work === "continuation")
        fake.emit({
          type: "system",
          subtype: "task_notification",
          task_id: "first",
        });
      sessionState(fake, "running");
      fake.emit({
        type: "system",
        subtype: "task_notification",
        task_id: "second",
      });
      backgroundTasks(fake);
      const settled = vi.fn();
      const idle = claude.idle().then(settled);
      sessionState(fake, "idle");
      await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
      await idle;
      expect(claude.active).toBe(false);
    } finally {
      await claude.kill();
    }
  },
);

it("releases result-only background continuations and their idle waiters", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(
    (id, options) =>
      spawn(id, {
        ...options,
        env: { ...options?.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "0" },
      }),
    { ...launch, sessionId: "result-only" },
  );
  try {
    await claude.send("start background");
    const fake = processes[0];
    if (!fake) throw new Error("missing process");
    fake.emit({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "build" }],
    });
    const settled = vi.fn();
    const idle = claude.idle().then(settled);
    fake.emit({
      type: "system",
      subtype: "task_notification",
      task_id: "build",
    });
    backgroundTasks(fake);
    expect(claude.active).toBe(true);
    fake.emit({ type: "result", subtype: "success", is_error: false });
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    await idle;
    expect(claude.active).toBe(false);
    await expect(claude.send("next request")).resolves.toEqual({ ok: true });
  } finally {
    await claude.kill();
  }
});

it("reports identified assistant actions only once to the acknowledged request", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    ...launch,
    sessionId: "actions",
  });
  const fake = processes[0];
  if (!fake) throw new Error("Expected process");
  fake.hold = true;
  const local = createLocalAgentActivity();
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  const send = (messageId: string) => {
    const work = local.begin({
      scope: "s",
      agent: "a",
      channelId: "c",
      messageId,
      threadRootId: messageId,
    });
    const done = claude.send(messageId, {
      step: work.step,
      action: work.action,
      acknowledged: work.started,
      superseded: work.supersede,
    });
    void done.then(work.finish);
    return done;
  };
  const row = (id: string) =>
    local.reader.work().find((work) => work.messageId === id);
  const tool = (
    id: string,
    isReplay = false,
    parentToolUseId: string | null = null,
  ) =>
    fake.emit({
      type: "assistant",
      uuid: `message-${id}`,
      isReplay,
      parent_tool_use_id: parentToolUseId,
      message: {
        content: [
          {
            type: "tool_use",
            id,
            name: "Read",
            input: { file_path: "private.txt" },
          },
        ],
      },
    });
  try {
    const first = send("first");
    await flush();
    tool("one");
    expect(row("first")?.lastAction?.sequence).toBe(1);
    now.mockReturnValue(1_001_000);
    tool("two");
    const action = row("first")?.lastAction;
    expect(action).toEqual({
      turnId: expect.any(String),
      sequence: 2,
      occurredAt: 1_001_000,
    });
    now.mockReturnValue(4_661_000);
    tool("two");
    tool("history", true);
    fake.emit({ type: "keep_alive" });
    expect(row("first")?.lastAction).toBe(action);
    fake.finish();
    await first;
    expect(row("first")?.state).toBe("done");
    const second = send("second");
    await flush();
    tool("two");
    tool("late-child", false, "one");
    expect(row("second")?.lastAction).toBeUndefined();
    now.mockReturnValue(4_662_000);
    tool("three");
    expect(row("second")?.lastAction).toEqual({
      turnId: expect.any(String),
      sequence: 1,
      occurredAt: 4_662_000,
    });
    expect(row("first")?.lastAction).toBe(action);
    fake.finish();
    await second;
    const settled = row("second")?.lastAction;
    tool("late");
    expect(row("second")?.state).toBe("done");
    expect(row("second")?.lastAction).toBe(settled);
  } finally {
    now.mockRestore();
    await claude.kill();
  }
});

it("waits for commands_changed when settling models and refreshes via list_models", async () => {
  const { spawn, processes } = fakeSpawn();
  const served = [
    { value: "default", resolvedModel: "claude-opus-5-6" },
    {
      value: "opus",
      resolvedModel: "claude-opus-5-6",
      supportedEffortLevels: ["low", "medium", "high", "xhigh"],
    },
  ];
  const claude = await ClaudeProcess.start(spawn, {
    cwd: "/tmp/project",
    systemPrompt: "",
    discovery: true,
  });
  const [fake] = processes;
  if (!fake) throw new Error("no process");
  // Initially list_models still returns the same compiled catalog as initialize.
  fake.catalog = MODELS;
  try {
    const settling = claude.models({ settle: true });
    await flush();
    fake.catalog = served;
    fake.emit({ type: "system", subtype: "commands_changed", commands: [] });
    await expect(settling).resolves.toEqual(served);
    // Live sessions also read the latest catalog rather than the stale initialize one.
    const next = [{ value: "opus", resolvedModel: "claude-opus-5-7" }];
    fake.catalog = next;
    await expect(claude.models()).resolves.toEqual(next);
  } finally {
    await claude.kill();
  }
});

it("captures startup errors from result.errors when result text is absent", async () => {
  const { spawn, processes } = fakeSpawn();
  const claude = await ClaudeProcess.start(spawn, {
    cwd: "/tmp/project",
    systemPrompt: "",
    resume: "missing-session",
  });
  const [fake] = processes;
  if (!fake) throw new Error("no process");
  fake.emit({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: ["No conversation found with session ID: missing-session"],
  });
  fake.exit(1, "No conversation found with session ID: missing-session\n");
  await claude.exited;
  expect(claude.exitError).toBe(
    "No conversation found with session ID: missing-session",
  );
});
