import { allow } from "./steps";
// The shared ACP client driving a plain-ACP harness, one without hooks.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fakeSpawn as fakeGoose,
  flush,
} from "../../../bundled/goose/goose-testing";
import { GOOSE } from "../../../bundled/goose/goose";
import { mcpFailureNote } from "../../agents/mcp-servers";
import { AgentProcess } from "../../../bundled/goose/sessions";
import type {
  HostMcpServer,
  HostProcess,
  HostProcessOptions,
} from "../../host/service";
import {
  AgentSessions,
  association,
  digest,
  type Exclusive,
  type SavedConversation,
  savedConversation,
  ServerPool,
  SHARED_POOL,
} from "./agent-sessions";
import { AcpProcess, REQUEST_TIMEOUT_MS, TOOL_SERVER } from "./process";
import { AcpSession } from "./session";
import { readTranscript } from "./transcript";
import type { AcpHooks, Mark, Pinned, ToolServer } from "./types";

type Message = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
};

const HOOKS: AcpHooks = {
  label: "Harness",
  program: "harness",
  missing: "Install the harness CLI.",
  env: { HOOK: "hook", SHARED: "hook" },
};

const tools: ToolServer = async (_conversation, message) => ({
  jsonrpc: "2.0",
  id: message.id,
  result: {},
});

/** A plain-ACP harness: `capabilities` is what `initialize` advertises. */
function fakeHarness(
  options: Readonly<{
    capabilities?: Record<string, unknown>;
    /** Requests it never answers. */
    silent?: readonly string[];
    /** `session/close` waits in `closes` until called. */
    holdClose?: boolean;
    /** Requests it answers with an error. */
    refuse?: readonly string[];
    /** Exits with this code as soon as it starts, as `env` does for a
     * missing program. */
    exitCode?: number;
    /** Turns stay open until finished. */
    hold?: boolean;
    /** Session ids name their process, and a cancel ends its session's turn. */
    cancels?: boolean;
    /** Kill asks it to stop, and it never exits. */
    holdExit?: boolean;
    /** Rejects this many prompts first, as a harness signed out does. */
    rejectPrompts?: number;
    /** Every prompt is answered with this error. */
    promptError?: { code: number; message: string };
    /** Why a turn that ran ends. */
    stopReason?: string;
    /** The option state sessions open, resume and load with. */
    configOptions?: Record<string, unknown>[];
    /** Updates `session/load` replays before it answers. */
    replay?: Record<string, unknown>[];
    /** What `session/load` and `session/resume` answer, instead of the
     * option state. */
    reopened?: Record<string, unknown>;
    /** `session/load` and `session/resume` wait in `reopens` until called. */
    holdReopen?: boolean;
    /** Every `session/load` is answered with this error. */
    loadError?: { code: number; message: string };
    /** Every `session/load` is answered with this result; `{}` by default. */
    loadResult?: unknown;
    /** Every `session/close` is answered with this error. */
    closeError?: { code: number; message: string };
    /** Answers any other request it returns a reply for. */
    answer?: (
      method: string,
      params: Record<string, unknown>,
    ) => { result: unknown } | { error: unknown } | undefined;
  }> = {},
) {
  const started: {
    options: HostProcessOptions;
    killed: boolean;
    kills: number;
  }[] = [];
  const received: Message[] = [];
  const turns: {
    sessionId: string;
    text: string;
    steered: string[];
    finish(
      error?: { code: number; message: string },
      stopReason?: string,
    ): void;
  }[] = [];
  const reopens: (() => void)[] = [];
  // Only a fake set up to reopen answers `session/load` as one; the rest
  // replay as goose does.
  const reopening =
    options.replay !== undefined ||
    options.reopened !== undefined ||
    options.holdReopen === true ||
    options.configOptions !== undefined;
  const closes: (() => void)[] = [];
  let servers = 0;
  let rejectPrompts = options.rejectPrompts ?? 0;
  const serve = async (): Promise<HostMcpServer> => {
    const index = ++servers;
    let stopped!: () => void;
    const closed = new Promise<void>((resolve) => (stopped = resolve));
    return {
      url: `http://127.0.0.1:${40_000 + index}/mcp`,
      headers: [{ name: "Authorization", value: `Bearer token-${index}` }],
      close: async () => stopped(),
      closed,
    };
  };
  const spawn = async (
    _id: string,
    process: HostProcessOptions = {},
  ): Promise<HostProcess> => {
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((resolve) => (exit = resolve));
    let alive = true;
    const record = { options: process, killed: false, kills: 0 };
    started.push(record);
    const send = (message: Record<string, unknown>) =>
      queueMicrotask(() => {
        if (alive)
          process.onStdout?.(
            `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
          );
      });
    const reply = (id: Message["id"], result: unknown) => send({ id, result });
    /** Each session's running turn. */
    const running = new Map<string, (typeof turns)[number]>();
    const run = (sessionId: string, runId: string | null) =>
      send({
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "run", runId } },
      });
    const end = (code: number | null) => {
      if (!alive) return;
      alive = false;
      exit(code);
    };
    if (options.exitCode !== undefined) {
      const code = options.exitCode;
      queueMicrotask(() => {
        process.onStderr?.("env: harness: No such file or directory\n");
        end(code);
      });
    }
    let sessions = 0;
    return {
      write: async (data) => {
        if (!alive) throw new Error("Broken pipe");
        for (const line of data.split("\n").filter(Boolean)) {
          const message = JSON.parse(line) as Message;
          received.push(message);
          const { id, method, params = {} } = message;
          if (!method || options.silent?.includes(method)) continue;
          if (options.refuse?.includes(method)) {
            send({ id, error: { code: -32000, message: `${method} refused` } });
            continue;
          }
          const answer = options.answer?.(method, params);
          if (answer) send({ id, ...answer });
          else if (method === "initialize")
            reply(id, {
              protocolVersion: 1,
              agentCapabilities: options.capabilities ?? {
                mcpCapabilities: { http: true },
              },
            });
          else if (method === "session/new")
            reply(id, {
              sessionId: options.cancels
                ? `session-${started.indexOf(record) + 1}-${++sessions}`
                : `session-${++sessions}`,
              configOptions: options.configOptions,
            });
          else if (
            method === "session/resume" ||
            (method === "session/load" && reopening)
          ) {
            const answer = () => {
              for (const update of options.replay ?? [])
                send({
                  method: "session/update",
                  params: { sessionId: params.sessionId, update },
                });
              reply(
                id,
                options.reopened ?? { configOptions: options.configOptions },
              );
            };
            if (options.holdReopen) reopens.push(answer);
            else answer();
          } else if (method === "session/set_config_option") {
            for (const option of options.configOptions ?? [])
              if (option.id === params.configId)
                option.currentValue = params.value;
            reply(id, { configOptions: options.configOptions });
          } else if (method === "session/close" && options.closeError)
            send({ id, error: options.closeError });
          else if (method === "session/close" && options.holdClose)
            closes.push(() => reply(id, {}));
          else if (method === "session/close") reply(id, {});
          else if (method === "session/load" && options.loadError)
            send({ id, error: options.loadError });
          else if (method === "session/load") {
            // As goose does: the saved conversation replays before the answer.
            for (const sessionUpdate of ["user_message_chunk", "tool_call"])
              send({
                method: "session/update",
                params: {
                  sessionId: params.sessionId,
                  update: { sessionUpdate, toolCallId: "call-1" },
                },
              });
            reply(id, "loadResult" in options ? options.loadResult : {});
          } else if (method === "session/prompt" && rejectPrompts > 0) {
            rejectPrompts--;
            send({ id, error: { code: -32000, message: "Sign in first" } });
          } else if (method === "session/prompt" && options.promptError)
            send({ id, error: options.promptError });
          else if (method === "session/prompt") {
            const sessionId = String(params.sessionId);
            const text = (params.prompt as { text: string }[])[0]?.text ?? "";
            const runId = `run-${turns.length + 1}`;
            const turn = {
              sessionId,
              text,
              steered: [] as string[],
              finish: (
                error?: { code: number; message: string },
                stopReason = options.stopReason ?? "end_turn",
              ) => {
                running.delete(sessionId);
                run(sessionId, null);
                if (error) send({ id, error });
                else reply(id, { stopReason });
              },
            };
            turns.push(turn);
            running.set(sessionId, turn);
            run(sessionId, runId);
            if (!options.hold) turn.finish();
          } else if (method === "session/cancel" && options.cancels)
            running
              .get(String(params.sessionId))
              ?.finish(undefined, "cancelled");
          else if (method === "steer") {
            const turn = running.get(String(params.sessionId));
            if (turn && `run-${turns.indexOf(turn) + 1}` === params.runId) {
              turn.steered.push(String(params.text));
              reply(id, {});
            } else
              send({ id, error: { code: -32602, message: "No active run" } });
          }
        }
      },
      end: async () => undefined,
      kill: async () => {
        record.killed = true;
        record.kills++;
        if (!options.holdExit) end(null);
      },
      exited,
    };
  };
  const sent = (method: string) =>
    received.filter((message) => message.method === method);
  return { spawn, serve, started, received, turns, sent, reopens, closes };
}

const start = (
  harness: ReturnType<typeof fakeHarness>,
  launch: Partial<Parameters<typeof AcpProcess.start>[2]> = {},
  hooks: AcpHooks = HOOKS,
) =>
  AcpProcess.start(harness.spawn, hooks, {
    cwd: "/work",
    serve: harness.serve,
    ...launch,
  });

afterEach(() => {
  vi.useRealTimers();
});

it("delivers fragmented stdout lines once and resumes after invalid and empty lines", async () => {
  const harness = fakeHarness();
  const acp = await start(harness);
  const delivered: unknown[] = [];
  const send = harness.started[0]?.options.onStdout;
  const line = (text: string) =>
    JSON.stringify({ method: "message", params: { text } });
  const last = line("last🍋");
  const boundary = last.indexOf("🍋") + 1;
  acp.onNotification((method, params) => {
    delivered.push([method, params.text]);
    if (params.text === "next") {
      send?.(last.slice(boundary) + "\n");
      throw new Error("notification failed");
    }
    if (params.text === "last🍋") send?.(line("nested") + "\n");
  });
  const text = "a".repeat(64000) + "🍋\nend";
  const long = line(text);
  const split = long.indexOf("🍋") + 1;
  for (let i = 0; i < split; i += 211)
    send?.(long.slice(i, Math.min(i + 211, split)));
  send?.(long.slice(split) + "\r");
  send?.("");
  expect(delivered).toEqual([]);
  send?.("\n  \ninvalid");
  send?.(
    " json\nnull\n" +
      line("next") +
      "\n" +
      line("middle") +
      "\n" +
      last.slice(0, boundary),
  );
  expect(delivered).toEqual([
    ["message", text],
    ["message", "next"],
    ["message", "middle"],
    ["message", "last🍋"],
    ["message", "nested"],
  ]);
});

describe("starting a harness", () => {
  it("passes the plugin's argv unchanged, with the Buzz identity removed last", async () => {
    const harness = fakeHarness();
    await start(harness, {
      args: ["cursor-agent", "acp", "--model", "x y"],
      env: {
        SHARED: "launch",
        BUZZ_PRIVATE_KEY: "nsec1leak",
        BUZZ_RELAY_URL: "wss://leak",
      },
    });
    const options = harness.started[0]?.options;
    expect(options?.args).toEqual(["cursor-agent", "acp", "--model", "x y"]);
    expect(options?.env).toEqual({
      HOOK: "hook",
      SHARED: "launch",
      BUZZ_PRIVATE_KEY: null,
      BUZZ_AUTH_TAG: null,
      BUZZ_RELAY_URL: null,
    });
  });

  it("refuses a harness that cannot take Buzz tools over HTTP MCP", async () => {
    for (const http of [false, undefined, "yes"]) {
      const harness = fakeHarness({
        capabilities: { mcpCapabilities: { http } },
      });
      await expect(start(harness)).rejects.toThrow(
        "This Harness cannot reach Buzz tools (no HTTP MCP support)",
      );
      expect(harness.started[0]?.killed).toBe(true);
    }
  });

  it("still fails a start at its time limit when the harness never exits, and gives the caller the harness", async () => {
    vi.useFakeTimers();
    const harness = fakeHarness({
      capabilities: { mcpCapabilities: { http: false } },
      holdExit: true,
    });
    let given: AcpProcess | undefined;
    let failure: unknown;
    const starting = start(harness, {
      onProcess: (acp) => (given = acp),
    }).catch((error: unknown) => {
      failure = error;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(harness.started[0]?.killed).toBe(true);
    expect(given?.running).toBe(true);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await starting;
    expect(failure).toEqual(
      new Error("This Harness cannot reach Buzz tools (no HTTP MCP support)"),
    );
    expect(given?.running).toBe(true);
  });

  const diagnosing: AcpHooks = { ...HOOKS, diagnoseStartup: true };

  it("names the install hint when the program is missing or cannot run", async () => {
    for (const exitCode of [127, 126]) {
      const harness = fakeHarness({ exitCode });
      await expect(start(harness, {}, diagnosing)).rejects.toThrow(
        "Install the harness CLI.",
      );
    }
  });

  it("reports another early exit as itself", async () => {
    const harness = fakeHarness({ exitCode: 1 });
    await expect(start(harness, {}, diagnosing)).rejects.toThrow(
      "env: harness: No such file or directory",
    );
  });

  it("reports goose's early exit by its code alone", async () => {
    for (const exitCode of [1, 127]) {
      const harness = fakeHarness({ exitCode });
      await expect(start(harness, {}, GOOSE)).rejects.toThrow(
        new Error(`goose exited (${exitCode})`),
      );
    }
  });

  it("stops a harness that never answers initialize", async () => {
    vi.useFakeTimers();
    const harness = fakeHarness({ silent: ["initialize"] });
    const starting = start(harness);
    const failed = expect(starting).rejects.toThrow(
      "Harness did not answer initialize in 60s",
    );
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await failed;
    expect(harness.started[0]?.killed).toBe(true);
  });

  it("rejects at once when cancelled while it starts, even if it never exits", async () => {
    const harness = fakeHarness({ silent: ["initialize"], holdExit: true });
    const controller = new AbortController();
    const starting = start(harness, { signal: controller.signal });
    await flush();
    controller.abort(new Error("Check was cancelled"));
    await expect(starting).rejects.toThrow("Check was cancelled");
    expect(harness.started[0]?.killed).toBe(true);
  });

  it("leaves no request deadline behind when cancelled while it starts", async () => {
    vi.useFakeTimers();
    const harness = fakeHarness({ silent: ["initialize"], holdExit: true });
    const controller = new AbortController();
    const starting = start(harness, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error("Check was cancelled"));
    await expect(starting).rejects.toThrow("Check was cancelled");
    // Only the background stop's own wait is left.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    expect(harness.started[0]?.kills).toBe(1);
  });

  it("rejects at once when cancelled while the host is still starting it, and stops the late harness", async () => {
    const harness = fakeHarness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const spawn: typeof harness.spawn = async (...args) => {
      await gate;
      return harness.spawn(...args);
    };
    const controller = new AbortController();
    const starting = AcpProcess.start(spawn, HOOKS, {
      cwd: "/work",
      serve: harness.serve,
      signal: controller.signal,
    });
    const outcome = starting.then(
      () => "started",
      (error: Error) => error.message,
    );
    await flush();
    controller.abort(new Error("Check was cancelled"));
    await flush();
    expect(await Promise.race([outcome, Promise.resolve("pending")])).toBe(
      "Check was cancelled",
    );
    expect(harness.started).toEqual([]);
    release();
    await flush();
    expect(harness.started[0]?.killed).toBe(true);
  });

  it("starts nothing when already cancelled", async () => {
    const harness = fakeHarness();
    const controller = new AbortController();
    controller.abort(new Error("Removed"));
    await expect(start(harness, { signal: controller.signal })).rejects.toThrow(
      "Removed",
    );
    expect(harness.started).toEqual([]);
  });

  it("stops within its time limit, for a check that opens no session", async () => {
    const harness = fakeHarness();
    const acp = await start(harness);
    expect(acp.agentCapabilities).toEqual({ mcpCapabilities: { http: true } });
    await acp.stop();
    expect(harness.started[0]?.killed).toBe(true);
    expect(acp.running).toBe(false);
  });

  it("gives up waiting at the time limit for a harness that never exits", async () => {
    vi.useFakeTimers();
    const harness = fakeHarness({ holdExit: true });
    const acp = await start(harness);
    let stopped = false;
    const stopping = acp.stop(1_000).then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(harness.started[0]?.killed).toBe(true);
    expect(harness.sent("session/new")).toEqual([]);
  });
});

describe("a session with a steering hook", () => {
  it("steers a message sent while the next turn picks its model into that turn, not the finished one", async () => {
    let selecting: (() => void) | undefined;
    const hooks: AcpHooks = {
      ...HOOKS,
      steering: {
        runId: (update) =>
          update.sessionUpdate !== "run"
            ? null
            : typeof update.runId === "string"
              ? update.runId
              : undefined,
        steer: async (acp, sessionId, runId, text) => {
          await acp.request("steer", { sessionId, runId, text });
        },
      },
      // The second turn's model pick waits until released.
      select: (_acp, session, want) =>
        want.model === "slow"
          ? new Promise<void>((resolve) => {
              selecting = () => {
                session.chosen = want;
                resolve();
              };
            })
          : Promise.resolve(),
    };
    const harness = fakeHarness({ hold: true });
    const acp = await start(harness, {}, hooks);
    const session = await acp.open({
      cwd: "/work",
      systemPrompt: "",
      choice: () => ({ provider: "", model: "" }),
    });
    const first = session.send("first");
    await flush();
    // Another model: queued as the next turn rather than steered.
    const second = session.send("second", {}, "slow");
    await flush();
    harness.turns[0]?.finish();
    await flush();
    expect(selecting).toBeDefined();
    const third = session.send("third");
    await flush();
    selecting?.();
    await flush();
    expect(harness.turns.map((turn) => turn.text)).toEqual(["first", "second"]);
    expect(harness.turns[1]?.steered).toEqual(["third"]);
    harness.turns[1]?.finish();
    await expect(Promise.all([first, second, third])).resolves.toHaveLength(3);
  });
  it("confirms delivery when the run starts before a later prompt error", async () => {
    const hooks: AcpHooks = {
      ...HOOKS,
      steering: {
        runId: (update) =>
          update.sessionUpdate === "run" && typeof update.runId === "string"
            ? update.runId
            : null,
        steer: async () => {},
      },
    };
    const harness = fakeHarness({ hold: true });
    const acp = await start(harness, {}, hooks);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    const delivered = vi.fn();
    const settled = vi.fn();
    const prompt = session.send("first", { delivered }).then(settled);
    try {
      await flush();
      expect(harness.turns).toHaveLength(1);
      expect(settled).not.toHaveBeenCalled();
      expect(delivered).toHaveBeenCalledOnce();
      harness.turns[0]?.finish({ code: -32000, message: "Run failed" });
      await prompt;
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ ok: false, error: "Run failed" }),
      );
      expect(delivered).toHaveBeenCalledOnce();
    } finally {
      await acp.stop();
    }
  });

  it("never steers a message stopped while it waits for the run's id", async () => {
    const hooks: AcpHooks = {
      ...HOOKS,
      steering: {
        // The run's id comes only when the test announces it.
        runId: (update) =>
          update.sessionUpdate === "announce" ? String(update.runId) : null,
        steer: async (acp, sessionId, runId, text) => {
          await acp.request("steer", { sessionId, runId, text });
        },
      },
    };
    const harness = fakeHarness({ hold: true });
    const acp = await start(harness, {}, hooks);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    const first = session.send("first");
    await flush();
    const second = session.send("second");
    await flush();
    session.interrupt();
    session.update({ sessionUpdate: "announce", runId: "run-1" });
    await flush();
    expect(harness.sent("steer")).toEqual([]);
    harness.turns[0]?.finish();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  });
});

describe("a session's steer-only message", () => {
  const announced: AcpHooks = {
    ...HOOKS,
    steering: {
      // The run's id comes only when the test announces it.
      runId: (update) =>
        update.sessionUpdate === "announce" ? String(update.runId) : null,
      steer: async (acp, sessionId, runId, text) => {
        await acp.request("steer", { sessionId, runId, text });
      },
    },
  };

  it("steers only once goose names the run, is never queued, and leaves the turn its error", async () => {
    const harness = fakeHarness({ hold: true });
    const acp = await start(harness, {}, announced);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    const first = session.send("first");
    await flush();
    // Prompting, but goose has not named the run yet.
    await expect(session.steerRun("early", {})).resolves.toBeUndefined();
    session.update({ sessionUpdate: "announce", runId: "run-1" });
    const steered = await session.steerRun("second", {});
    expect(harness.turns[0]?.steered).toEqual(["second"]);
    // goose refuses a steer for another run: declined, not queued.
    session.update({ sessionUpdate: "announce", runId: "run-9" });
    await expect(session.steerRun("third", {})).resolves.toBeUndefined();
    harness.turns[0]?.finish({ code: -32603, message: "Run failed" });
    await expect(first).resolves.toMatchObject({
      ok: false,
      error: "Run failed",
    });
    await expect(steered?.settled).resolves.toEqual({ ok: false });
    expect(harness.turns).toHaveLength(1);
  });
});

describe("a session without hooks", () => {
  it("lets an observer see each update and whether a prompt is in flight", async () => {
    const harness = fakeHarness({ hold: true });
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    const seen: [unknown, boolean][] = [];
    // The fake harness also announces its runs.
    session.observe = (update, prompting) => {
      if (update.sessionUpdate !== "run")
        seen.push([update.sessionUpdate, prompting]);
    };
    // Outside a prompt, as a replay would arrive.
    session.update({ sessionUpdate: "tool_call_update" });
    const turn = session.send("first");
    await flush();
    session.update({ sessionUpdate: "tool_call" });
    harness.turns[0]?.finish();
    await turn;
    session.update({ sessionUpdate: "tool_call_update" });
    expect(seen).toEqual([
      ["tool_call_update", false],
      ["tool_call", true],
      ["tool_call_update", false],
    ]);
  });
  it("keeps the context size of the harness's last usage report", async () => {
    const harness = fakeHarness();
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    // A new session reports no calls yet.
    session.update({ sessionUpdate: "usage_update", used: 0, size: 1000 });
    expect(session.contextTokens).toBeUndefined();
    session.update({ sessionUpdate: "usage_update", used: 435_123, size: 1e6 });
    session.update({ sessionUpdate: "usage_update", used: "lots" });
    expect(session.contextTokens).toBe(435_123);
  });
  it("handles each update and answer even when its observer throws", async () => {
    const harness = fakeHarness();
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    session.observe = () => {
      throw new Error("observer broke");
    };
    try {
      await expect(session.send("first")).resolves.toMatchObject({ ok: true });
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it("leads the first prompt with the instructions, once, when ACP's systemPrompt is not advertised", async () => {
    const harness = fakeHarness();
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "Be Buzz." });
    const [opened] = harness.sent("session/new");
    expect(opened?.params).not.toHaveProperty("systemPrompt");
    expect(opened?.params).not.toHaveProperty("_meta");
    await session.send("first");
    await session.send("second");
    expect(harness.turns.map((turn) => turn.text)).toEqual([
      "Be Buzz.\n\nfirst",
      "second",
    ]);
  });

  it("keeps the instructions for the next prompt when the first is rejected", async () => {
    const harness = fakeHarness({ rejectPrompts: 1 });
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "Be Buzz." });
    await expect(session.send("first")).resolves.toMatchObject({
      ok: false,
      error: "Sign in first",
    });
    await expect(session.send("second")).resolves.toMatchObject({ ok: true });
    expect(harness.turns.map((turn) => turn.text)).toEqual([
      "Be Buzz.\n\nsecond",
    ]);
  });

  it("sends the instructions as ACP's systemPrompt when advertised", async () => {
    const harness = fakeHarness({
      capabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: { systemPrompt: {} },
      },
    });
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "Be Buzz." });
    expect(harness.sent("session/new")[0]?.params?.systemPrompt).toEqual({
      mode: "append",
      content: [{ type: "text", text: "Be Buzz." }],
    });
    await session.send("first");
    expect(harness.turns.map((turn) => turn.text)).toEqual(["first"]);
  });

  it("queues a message sent mid-turn as the next turn", async () => {
    const harness = fakeHarness({ hold: true });
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    const first = session.send("first");
    await flush();
    const second = session.send("second");
    await flush();
    expect(harness.turns.map((turn) => turn.text)).toEqual(["first"]);
    harness.turns[0]?.finish();
    await flush();
    expect(harness.turns.map((turn) => turn.text)).toEqual(["first", "second"]);
    harness.turns[1]?.finish();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true },
      { ok: true },
    ]);
  });

  it("answers a check of work only while that work runs, not for work after it", async () => {
    const harness = fakeHarness({ hold: true });
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    const before = session.current();
    const first = session.send("first");
    await flush();
    const current = session.current();
    expect(current()).toBe(true);
    harness.turns[0]?.finish();
    await expect(first).resolves.toEqual({ ok: true });
    expect(current()).toBe(false);

    const second = session.send("second");
    await flush();
    expect(session.current()()).toBe(true);
    expect(current()).toBe(false);
    expect(before()).toBe(false);
    harness.turns[1]?.finish();
    await second;
  });

  it("cancels captured work on Stop, final settlement, failure and close, independently per session", async () => {
    const harness = fakeHarness({ hold: true });
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    const other = await acp.open({ cwd: "/work", systemPrompt: "" });
    expect(session.signal.aborted).toBe(true);
    const first = session.send("first");
    const parallel = other.send("other");
    await flush();
    const old = session.signal;
    const isolated = other.signal;
    session.interrupt();
    expect(old.aborted).toBe(true);
    expect(old.reason.message).toBe("The turn has ended");
    expect(isolated.aborted).toBe(false);
    const second = session.send("second");
    expect(session.signal.aborted).toBe(true);
    harness.turns[0]?.finish();
    await flush();
    const fresh = session.signal;
    expect(fresh).not.toBe(old);
    expect(fresh.aborted).toBe(false);
    expect(old.aborted).toBe(true);
    session.finished("final-call");
    expect(fresh.aborted).toBe(true);
    expect(Object.getPrototypeOf(fresh.reason)).toBe(Error.prototype);
    expect(fresh.reason.message).toBe("The ACP turn completed normally");
    expect(session.working).toBe(true);
    await second;
    harness.turns[2]?.finish();
    await first;
    await acp.close(other);
    expect(isolated.aborted).toBe(true);
    expect(isolated.reason.message).toBe("The turn has ended");
    await parallel;
    const failed = session.send("failure");
    await flush();
    const failing = session.signal;
    session.fail("failure");
    expect(failing.aborted).toBe(true);
    expect(failing.reason.message).toBe("The turn has ended");
    await expect(failed).resolves.toMatchObject({ ok: false });
  });

  it("aborts work when a prompt fails, without waiting for a process close", async () => {
    const harness = fakeHarness({
      promptError: { code: -32000, message: "failed" },
    });
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    const done = session.send("first");
    const signal = session.signal;
    expect(signal.aborted).toBe(false);
    await expect(done).resolves.toMatchObject({ ok: false });
    expect(signal.aborted).toBe(true);
    expect(signal.reason.message).toBe("The turn has ended");
    expect(session.open).toBe(true);
  });

  it.each([
    ["end_turn", "The ACP turn completed normally"],
    ["max_tokens", "The turn has ended"],
    ["max_turn_requests", "The turn has ended"],
    ["cancelled", "The turn has ended"],
    ["refusal", "The turn has ended"],
    ["unknown", "The turn has ended"],
    ["", "The turn has ended"],
  ])(
    "distinguishes %s settlement from cancellation",
    async (stopReason, reason) => {
      const harness = fakeHarness({ hold: true });
      const acp = await start(harness);
      const session = await acp.open({ cwd: "/work", systemPrompt: "" });
      const done = session.send("first");
      await flush();
      const signal = session.signal;
      harness.turns[0]?.finish(undefined, stopReason);
      await done;
      expect(signal.aborted).toBe(true);
      expect(Object.getPrototypeOf(signal.reason)).toBe(Error.prototype);
      expect(signal.reason.message).toBe(reason);
    },
  );

  it("keeps unknown outcomes cancellable across queued turns, but starts fresh work normally", async () => {
    const harness = fakeHarness({ hold: true });
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    const first = session.send("first");
    await flush();
    const signal = session.signal;
    const second = session.send("second", {}, "another-model");
    harness.turns[0]?.finish(undefined, "unknown");
    await flush();
    expect(harness.turns).toHaveLength(2);
    harness.turns[1]?.finish();
    await Promise.all([first, second]);
    expect(signal.reason.message).toBe("The turn has ended");
    const next = session.send("fresh");
    await flush();
    const fresh = session.signal;
    expect(fresh).not.toBe(signal);
    harness.turns[2]?.finish();
    await next;
    expect(fresh.reason.message).toBe("The ACP turn completed normally");
  });

  it.each([false, true])(
    "keeps a stopped send acknowledgement out of the next turn (final=%s)",
    async (final) => {
      const fake = fakeGoose({ hold: true });
      let release!: () => void;
      let entered!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const called = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const acp = await AcpProcess.start(fake.spawn, GOOSE, {
        cwd: "/work",
        serve: fake.serve,
      });
      const session = await acp.open({
        cwd: "/work",
        systemPrompt: "",
        tools: async (_conversation, request) => {
          entered();
          await held;
          return { jsonrpc: "2.0", id: request.id, result: { content: [] } };
        },
      });
      const process = fake.geese[0];
      if (!process) throw new Error("Missing process");
      const first = session.send("first");
      await vi.waitFor(() => expect(process.turns).toHaveLength(1));
      const old = session.signal;
      const acknowledgement = process.mcp(session.id, "tools/call", {
        name: "send",
        arguments: { content: "old answer", final },
        _meta: { "agent-tool-call-request-id": "old-send" },
      });
      try {
        await called;
        session.interrupt();
        await first;
        await session.idle();
        const second = session.send("second");
        await vi.waitFor(() => expect(process.turns).toHaveLength(2));
        const fresh = session.signal;
        release();
        await acknowledgement;
        expect(old.reason.message).toBe("The turn has ended");
        expect(fresh.aborted).toBe(false);
        process.turns[1]?.finish();
        await expect(second).resolves.toEqual({ ok: true });
        expect(fresh.reason.message).toBe("The ACP turn completed normally");
      } finally {
        release();
      }
    },
  );

  it("keeps a discarded queued prompt from cancelling successful work", async () => {
    const harness = fakeHarness({ hold: true });
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    const first = session.send("first");
    await flush();
    const signal = session.signal;
    const discarded = session.send(
      "discarded",
      {},
      undefined,
      undefined,
      undefined,
      {
        build: async () => {
          throw new Error("Prompt could not be built");
        },
      },
    );
    harness.turns[0]?.finish();
    await expect(discarded).resolves.toMatchObject({
      ok: false,
      error: "Prompt could not be built",
    });
    await expect(first).resolves.toMatchObject({ ok: true });
    expect(harness.turns).toHaveLength(1);
    expect(signal.reason.message).toBe("The ACP turn completed normally");
  });

  it("forwards an aborted signal before session/new and while idle, and aborts active calls on process exit", async () => {
    const fake = fakeGoose({ hold: true });
    const signals: AbortSignal[] = [];
    const handler: ToolServer = async (_conversation, message, signal) => {
      if (!signal) throw new Error("Missing cancellation");
      signals.push(signal);
      return { jsonrpc: "2.0", id: message.id, result: {} };
    };
    const acp = await AcpProcess.start(fake.spawn, GOOSE, {
      cwd: "/work",
      serve: async (dispatch) => {
        await dispatch({ id: 1, method: "tools/list" });
        return fake.serve(dispatch);
      },
    });
    const session = await acp.open({
      cwd: "/work",
      systemPrompt: "",
      tools: handler,
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    const process = fake.geese[0];
    if (!process) throw new Error("Missing process");
    await process.mcp(session.id, "tools/list");
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    const done = session.send("first");
    await vi.waitFor(() => expect(process.turns).toHaveLength(1));
    await process.mcp(session.id, "tools/call", { name: "fixture" });
    const active = signals.at(-1);
    expect(active?.aborted).toBe(false);
    process.exit(1, "failed");
    await acp.exited;
    expect(active?.aborted).toBe(true);
    await expect(done).resolves.toMatchObject({ ok: false });
  });

  it("gives each Buzz tool call its session's context size", async () => {
    const fake = fakeGoose({ hold: true });
    const sizes: (number | undefined)[] = [];
    const handler: ToolServer = async (_conversation, message, _signal, n) => {
      sizes.push(n);
      return { jsonrpc: "2.0", id: message.id, result: {} };
    };
    const acp = await AcpProcess.start(fake.spawn, GOOSE, {
      cwd: "/work",
      serve: fake.serve,
    });
    const session = await acp.open({
      cwd: "/work",
      systemPrompt: "",
      tools: handler,
    });
    const process = fake.geese[0];
    if (!process) throw new Error("Missing process");
    await process.mcp(session.id, "tools/list");
    process.update(session.id, {
      sessionUpdate: "usage_update",
      used: 435_123,
      size: 1_000_000,
    });
    await vi.waitFor(() => expect(session.contextTokens).toBe(435_123));
    await process.mcp(session.id, "tools/list");
    expect(sizes).toEqual([undefined, 435_123]);
  });

  it("keeps the harness's error code on a failed turn", async () => {
    const harness = fakeHarness({
      promptError: { code: -32000, message: "Authentication required" },
    });
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    await expect(session.send("first")).resolves.toEqual({
      ok: false,
      error: "Authentication required",
      code: -32000,
    });
  });

  it("drops an earlier prompt's error code when a later one is refused", async () => {
    const harness = fakeHarness({ rejectPrompts: 1, stopReason: "refusal" });
    const acp = await start(harness);
    const session = await acp.open({ cwd: "/work", systemPrompt: "" });
    void session.send("first");
    // The latest message owns the burst's error.
    await expect(session.send("second")).resolves.toEqual({
      ok: false,
      error: "Harness refused the request",
    });
  });

  it("asks the harness to close a session only when it advertises close", async () => {
    for (const close of [undefined, {}]) {
      const harness = fakeHarness({
        capabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: close ? { close } : {},
        },
      });
      const acp = await start(harness);
      const session = await acp.open({ cwd: "/work", systemPrompt: "" });
      await acp.close(session);
      expect(harness.sent("session/cancel")).toHaveLength(1);
      expect(harness.sent("session/close")).toHaveLength(close ? 1 : 0);
      expect(session.open).toBe(false);
    }
  });

  it("tears down a session resumed under a closed id, though the harness cannot close it", async () => {
    const harness = fakeHarness({
      capabilities: { mcpCapabilities: { http: true }, loadSession: true },
    });
    const servers: HostMcpServer[] = [];
    const acp = await start(harness, {
      serve: async () => {
        const server = await harness.serve();
        servers.push(server);
        return server;
      },
    });
    const closed = (index: number) =>
      Promise.race([
        servers[index]?.closed.then(() => true),
        flush().then(() => false),
      ]);
    const first = await acp.open({ cwd: "/work", systemPrompt: "", tools });
    await acp.close(first);
    expect(await closed(0)).toBe(true);
    const resumed = await acp.open({
      cwd: "/work",
      systemPrompt: "",
      tools,
      resume: first.id,
    });
    await acp.close(resumed);
    expect(await closed(1)).toBe(true);
    expect(resumed.open).toBe(false);
    expect(harness.sent("session/cancel")).toHaveLength(2);
  });
});

describe("the shared server pool", () => {
  it("is used by every agent's sessions unless one is given", async () => {
    const harness = fakeHarness();
    const acp = await start(harness);
    const sessions = new AgentSessions({
      label: "Harness",
      resolveDirectory: async (path) => path,
      tools,
      process: { get: async () => acp },
      launch: async () => ({ workspace: "/work", systemPrompt: "" }),
      choice: () => ({ provider: "", model: "" }),
      fingerprint: () => "",
    });
    const before = SHARED_POOL.size;
    await sessions.deliver("conversation", "hello", 1);
    expect(SHARED_POOL.size).toBe(before + 1);
    sessions.dispose();
    await flush();
    expect(SHARED_POOL.size).toBe(before);
  });

  it("closes the idle session of either plugin to make room for the other", async () => {
    const pool = new ServerPool(1);
    const goose = fakeGoose({ home: "/home/test" });
    const harness = fakeHarness();
    const launch = async () => ({ workspace: "/work", systemPrompt: "" });
    const choice = () => ({ provider: "", model: "" });
    const gooseSessions = new AgentSessions({
      label: "goose",
      resolveDirectory: goose.resolveDirectory,
      tools,
      process: new AgentProcess(goose, goose.serve),
      pool,
      launch,
      choice,
      fingerprint: () => "",
    });
    const acp = await start(harness);
    const genericSessions = new AgentSessions({
      label: "Harness",
      resolveDirectory: async (path) => path,
      tools,
      process: { get: async () => acp },
      pool,
      launch,
      choice,
      fingerprint: () => "",
    });

    await gooseSessions.deliver("goose chat", "hello", 1);
    expect(gooseSessions.snapshot().map((item) => item.key)).toEqual([
      "goose chat",
    ]);
    await genericSessions.deliver("generic chat", "hello", 1);
    expect(gooseSessions.snapshot()).toEqual([]);
    expect(genericSessions.snapshot().map((item) => item.key)).toEqual([
      "generic chat",
    ]);
    expect(goose.geese[0]?.closed).toEqual(["session-1"]);

    await gooseSessions.deliver("goose chat", "again", 2);
    expect(genericSessions.snapshot()).toEqual([]);
    expect(pool.size).toBe(1);
    gooseSessions.dispose();
    genericSessions.dispose();
  });
});

/** A pinned agent's sessions over `harness`: `settings` is what `pin` reads
 * now, and `gates` delays an opening's launch until released. */
function pinnedSessions(
  harness: ReturnType<typeof fakeHarness>,
  o: Readonly<{
    saved?: Record<string, SavedConversation>;
    configOptions?: true;
    hooks?: AcpHooks;
    prompt?: () => string;
  }> = {},
) {
  const settings = { localKey: "a", context: "ctx", generation: 1 };
  const records = new Map(Object.entries(o.saved ?? {}));
  const writes: string[] = [];
  const holds: { generation: number; released: number }[] = [];
  const gates: Promise<void>[] = [];
  const processes = new Map<number, Promise<AcpProcess>>();
  const process = (id: number) => {
    if (!processes.has(id)) processes.set(id, start(harness, {}, o.hooks));
    return processes.get(id) as Promise<AcpProcess>;
  };
  const sessions = new AgentSessions<{ scope: string }>({
    label: "Harness",
    resolveDirectory: async (path) => path,
    tools,
    pool: new ServerPool(),
    process: {
      get: async () => process(0),
      at: async (generation) => process(generation.id),
      hold: (generation) => {
        const hold = { generation: generation.id, released: 0 };
        holds.push(hold);
        return { release: () => void hold.released++ };
      },
    },
    launch: async () => ({ workspace: "/work", systemPrompt: "" }),
    choice: () => ({ provider: "", model: "" }),
    fingerprint: () => "",
    resume: true,
    ...(o.configOptions ? { configOptions: true } : {}),
    store: {
      set: () => undefined,
      get: (key) => records.get(key),
      load: (key) => records.get(key),
      touch: () => undefined,
      advance: (key, commit) => {
        writes.push(`advance ${key} ${commit.id} ${commit.covered.at}`);
        records.set(key, { at: 0, ...commit });
      },
      drop: (key) => {
        writes.push(`drop ${key}`);
        records.delete(key);
      },
    },
    pin: (): Pinned<{ scope: string }> => ({
      snapshot: { scope: settings.localKey },
      context: settings.context,
      localKey: settings.localKey,
      generation: { id: settings.generation, launch: settings.generation },
    }),
    launchFor: async () => {
      await gates.shift();
      return { workspace: "/work", systemPrompt: o.prompt?.() ?? "" };
    },
    pickFor: (_pinned, override) => ({ pick: override ?? {}, source: {} }),
  });
  const gate = () => {
    let open!: () => void;
    gates.push(new Promise<void>((resolve) => (open = resolve)));
    return () => open();
  };
  return { sessions, settings, records, writes, holds, gate };
}

/** The saved context of a session opened on `ctx` with an empty prompt. */
const SAVED = `ctx.${digest("")}`;

/** Lets the fake harness run until `ready` holds. */
async function until(ready: () => boolean) {
  for (let i = 0; i < 50 && !ready(); i++) await flush();
  expect(ready()).toBe(true);
}

const build =
  (at: number) => async (): Promise<{ text: string; through: Mark }> => ({
    text: `through ${at}`,
    through: { at, ids: [`e${at}`] },
  });

describe("a pinned session's record", () => {
  it("is kept by the replacement when a retired opening finishes after it", async () => {
    const harness = fakeHarness({
      holdReopen: true,
      capabilities: { mcpCapabilities: { http: true }, loadSession: true },
    });
    const saved = {
      chat: { at: 0, id: "saved-S", covered: 0, context: SAVED },
    };
    const { sessions, records, writes, holds } = pinnedSessions(harness, {
      saved,
    });
    const a = sessions.deliver("chat", "a", 1, { build: build(1) });
    await until(() => harness.reopens.length === 1);
    sessions.restart();
    expect(await sessions.deliver("chat", "b", 2, { build: build(2) })).toEqual(
      expect.objectContaining({ ok: true }),
    );
    harness.reopens[0]?.();
    expect(await a).toEqual(expect.objectContaining({ ok: true }));
    await flush();
    // B opened new while A still loaded saved-S: they never share it.
    expect(harness.sent("session/new")).toHaveLength(1);
    expect(harness.turns.map((turn) => turn.sessionId)).toEqual([
      "session-1",
      "saved-S",
    ]);
    expect(writes).toEqual(["drop chat", "advance chat session-1 2"]);
    expect(records.get("chat")?.id).toBe("session-1");
    expect(holds[0]).toEqual({ generation: 1, released: 1 });
    sessions.dispose();
  });

  it("resumes a saved session whose context matches, and drops one that doesn't", async () => {
    const saved = { chat: { at: 0, id: "old", covered: 4, context: SAVED } };
    const harness = fakeHarness({
      capabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: { resume: {} },
      },
    });
    const one = pinnedSessions(harness, { saved });
    await one.sessions.deliver("chat", "hi", 5, {
      build: async (from) => ({
        text: `from ${from.at}`,
        through: { at: 5, ids: ["e5"] },
      }),
    });
    expect(harness.sent("session/resume")[0]?.params?.sessionId).toBe("old");
    expect(harness.turns[0]).toEqual(
      expect.objectContaining({ sessionId: "old", text: "from 4" }),
    );
    one.sessions.dispose();

    const other = pinnedSessions(harness, {
      saved: { chat: { ...saved.chat, context: "other" } },
    });
    await other.sessions.deliver("chat", "hi", 5, { build: build(5) });
    expect(other.writes[0]).toBe("drop chat");
    expect(harness.sent("session/new")).toHaveLength(1);
    other.sessions.dispose();
  });
});

describe("a pinned session's launch generation", () => {
  it("opens on the generation pinned before a save, and releases its hold once, after idle", async () => {
    const harness = fakeHarness({ hold: true });
    const { sessions, settings, holds, gate } = pinnedSessions(harness);
    const late = gate();
    const a = sessions.deliver("chat", "a", 1);
    settings.localKey = "b";
    settings.generation = 2;
    sessions.reconfigure();
    late();
    await until(() => harness.turns.length === 1);
    expect(holds).toEqual([{ generation: 1, released: 0 }]);
    // A final Buzz send would settle early; the hold waits for the prompt.
    harness.turns[0]?.finish();
    await a;
    await flush();
    expect(holds).toEqual([{ generation: 1, released: 1 }]);
    const b = sessions.deliver("chat", "b", 2);
    await until(() => harness.turns.length === 2);
    harness.turns[1]?.finish();
    await b;
    expect(harness.started).toHaveLength(2);
    expect(holds[1]?.generation).toBe(2);
    sessions.dispose();
  });
});

it("releases the hold of an opening that fails", async () => {
  const harness = fakeHarness({ silent: [], exitCode: 1 });
  const { sessions, holds } = pinnedSessions(harness);
  const result = await sessions.deliver("chat", "a", 1);
  expect(result.ok).toBe(false);
  expect(holds).toEqual([{ generation: 1, released: 1 }]);
  sessions.dispose();
});

describe("shutdown after a pinned session is retired or not resumed", () => {
  const closing = { resume: {}, close: {} };
  it("opens new rather than resume a retired session whose close is pending", async () => {
    const harness = fakeHarness({
      holdClose: true,
      capabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: closing,
      },
    });
    const { sessions, settings, records } = pinnedSessions(harness);
    await sessions.deliver("chat", "a", 1, { build: build(1) });
    expect(records.get("chat")?.id).toBe("session-1");
    settings.localKey = "b";
    sessions.reconfigure();
    await until(() => harness.closes.length === 1);
    await sessions.deliver("chat", "b", 2, { build: build(2) });
    // Its late close must not unload the session B runs on.
    expect(harness.sent("session/resume")).toEqual([]);
    expect(harness.sent("session/new")).toHaveLength(2);
    harness.closes[0]?.();
    sessions.dispose();
  });

  it("resumes on a new process while the old process's close is pending", async () => {
    const harness = fakeHarness({
      holdClose: true,
      capabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: closing,
      },
    });
    const { sessions, settings, records } = pinnedSessions(harness);
    await sessions.deliver("chat", "a", 1, { build: build(1) });
    expect(records.get("chat")?.id).toBe("session-1");
    settings.localKey = "b";
    settings.generation = 2;
    sessions.reconfigure();
    await until(() => harness.closes.length === 1);
    await sessions.deliver("chat", "b", 2, { build: build(2) });
    // A close pending on the old process can't unload the new one's session.
    expect(harness.sent("session/resume")).toHaveLength(1);
    expect(harness.sent("session/new")).toHaveLength(1);
    harness.closes[0]?.();
    sessions.dispose();
  });

  it("closes a busy retired session at once, releasing its hold once", async () => {
    const harness = fakeHarness({
      hold: true,
      holdClose: true,
      capabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: closing,
      },
    });
    const { sessions, settings, holds } = pinnedSessions(harness);
    const a = sessions.deliver("chat", "a", 1);
    await until(() => harness.turns.length === 1);
    settings.localKey = "b";
    sessions.reconfigure();
    let done = false;
    const shutdown = sessions.shutdown().then(() => (done = true));
    await until(() => harness.closes.length === 1);
    expect(harness.sent("session/cancel")).toHaveLength(1);
    await flush();
    // Unacknowledged: shutdown still waits, and the hold is kept.
    expect(done).toBe(false);
    expect(holds).toEqual([{ generation: 1, released: 0 }]);
    harness.closes[0]?.();
    await shutdown;
    expect(harness.sent("session/close")).toHaveLength(1);
    await a;
    await flush();
    expect(holds).toEqual([{ generation: 1, released: 1 }]);
  });
});

describe("Stop after a pinned session is retired", () => {
  const cancelled = (harness: ReturnType<typeof fakeHarness>) =>
    harness.sent("session/cancel").map((m) => m.params?.sessionId);

  it("cancels both the retired turn and its replacement in a channel-scoped conversation", async () => {
    const harness = fakeHarness({ hold: true });
    const { sessions, settings } = pinnedSessions(harness);
    const a = sessions.deliver("channel", "a", 1);
    await until(() => harness.turns.length === 1);
    settings.localKey = "b";
    sessions.reconfigure();
    const b = sessions.deliver("channel", "b", 2);
    await until(() => harness.turns.length === 2);
    await sessions.interrupt("channel");
    expect(cancelled(harness).sort()).toEqual(["session-1", "session-2"]);
    for (const turn of harness.turns) turn.finish();
    await Promise.all([a, b]);
    sessions.dispose();
  });

  it("stops every message waiting on a session that is still opening", async () => {
    const harness = fakeHarness({ cancels: true });
    const { sessions, holds, gate } = pinnedSessions(harness);
    const opened = gate();
    const a = sessions.deliver("channel", "a", 1);
    await until(() => holds.length === 1);
    const b = sessions.deliver("channel", "b", 2);
    const c = sessions.deliver("channel", "c", 3);
    await flush();
    const stop = sessions.interrupt("channel");
    opened();
    await stop;
    expect(await b).toEqual({ ok: true, stopped: true, undelivered: true });
    expect(await c).toEqual({ ok: true, stopped: true, undelivered: true });
    // Only the opening's own message reached the session.
    expect(harness.turns.map((turn) => turn.text)).toEqual(["a"]);
    for (const turn of harness.turns) turn.finish();
    await a;
    sessions.dispose();
  });
});

describe("routing a pinned message", () => {
  it("keeps a thread's message on its own session after the scope moves to the channel", async () => {
    const harness = fakeHarness();
    const { sessions, settings } = pinnedSessions(harness);
    await sessions.deliver("thread T1", "a", 1);
    settings.localKey = "channel";
    await sessions.deliver("channel", "b", 2);
    // T1's session matches exactly; the channel's matches every thread.
    const match = ({ scope }: { scope: string }) =>
      scope === "a"
        ? { key: "thread T1", exact: true }
        : { key: "channel", exact: false };
    expect(sessions.route(match)?.key).toBe("thread T1");
    sessions.dispose();
  });

  it("prefers a thread's exact route over a channel route", async () => {
    const harness = fakeHarness();
    const { sessions, settings } = pinnedSessions(harness);
    settings.localKey = "channel";
    await sessions.deliver("channel", "a", 1);
    settings.localKey = "a";
    await sessions.deliver("thread T1", "b", 2);
    const match = ({ scope }: { scope: string }) =>
      scope === "a"
        ? { key: "thread T1", exact: true }
        : { key: "channel", exact: false };
    expect(sessions.route(match)?.key).toBe("thread T1");
    sessions.dispose();
  });
});

describe("a pinned session's options", () => {
  const configOptions = () => [
    {
      id: "m",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "fast",
      options: [
        { value: "fast", name: "Fast" },
        { value: "smart", name: "Smart" },
      ],
    },
    {
      id: "e",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: "low",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ];

  it("sets the model, then the effort, before the prompt, and saves both as Buzz's", async () => {
    const harness = fakeHarness({ configOptions: configOptions() });
    const { sessions, records } = pinnedSessions(harness, {
      configOptions: true,
    });
    await sessions.deliver("chat", "a", 1, {
      model: "smart",
      effort: "high",
      build: build(1),
    });
    expect(
      harness.received
        .filter(
          (m) =>
            m.method?.startsWith("session/s") || m.method === "session/prompt",
        )
        .map((m) => `${m.method} ${m.params?.configId ?? ""}`.trim()),
    ).toEqual([
      "session/set_config_option m",
      "session/set_config_option e",
      "session/prompt",
    ]);
    expect(records.get("chat")?.overridden).toEqual({
      model: true,
      effort: true,
    });
    sessions.dispose();
  });
});

describe("a pinned session's queued default", () => {
  const options = () => [
    {
      id: "m",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "fast",
      options: [
        { value: "fast", name: "Fast" },
        { value: "smart", name: "Smart" },
      ],
    },
    {
      id: "e",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: "low",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ];

  for (const pick of [{ model: "smart" }])
    it(`opens new after a running turn on ${JSON.stringify(pick)}`, async () => {
      const harness = fakeHarness({ hold: true, configOptions: options() });
      const { sessions } = pinnedSessions(harness, { configOptions: true });
      const a = sessions.deliver("chat", "a", 1, { ...pick, build: build(1) });
      await until(() => harness.turns.length === 1);
      const b = sessions.deliver("chat", "b", 2, {
        build: async (from) => ({
          text: `from ${from.at}`,
          through: { at: 2, ids: ["e2"] },
        }),
      });
      await flush();
      harness.turns[0]?.finish();
      await until(() => harness.turns.length === 2);
      harness.turns[1]?.finish();
      await Promise.all([a, b]);
      // The default turn ran on a new session, rebuilt from its start.
      expect(harness.sent("session/new")).toHaveLength(2);
      expect(harness.turns[1]).toEqual(
        expect.objectContaining({ sessionId: "session-2", text: "from -1" }),
      );
      expect(harness.sent("session/set_config_option")).toHaveLength(1);
      sessions.dispose();
    });

  it("queues default turns behind a default turn on the same session", async () => {
    const harness = fakeHarness({ hold: true, configOptions: options() });
    const { sessions } = pinnedSessions(harness, { configOptions: true });
    const a = sessions.deliver("chat", "a", 1, { build: build(1) });
    await until(() => harness.turns.length === 1);
    const queued = [2, 3].map((at) =>
      sessions.deliver("chat", `m${at}`, at, { build: build(at) }),
    );
    await flush();
    // Queued without waiting for the running turn to end.
    expect(harness.sent("session/prompt")).toHaveLength(1);
    let done = false;
    const all = Promise.all([a, ...queued]).then(() => (done = true));
    for (let finished = 0; !done; await flush())
      while (finished < harness.turns.length)
        harness.turns[finished++]?.finish();
    await all;
    expect(harness.sent("session/new")).toHaveLength(1);
    expect(harness.sent("session/set_config_option")).toHaveLength(0);
    sessions.dispose();
  });

  it("keeps a message behind the one ahead when the one between leaves", async () => {
    const harness = fakeHarness();
    const { sessions } = pinnedSessions(harness);
    await sessions.deliver("chat", "a", 1, { build: build(1) });
    // The head of the line holds its place while its model is chosen.
    let choose = () => {};
    const route = () =>
      new Promise<{ model: string }>(
        (resolve) => (choose = () => resolve({ model: "m" })),
      );
    const leaving = new AbortController();
    const b = sessions.deliver("chat", "b", 2, { build: build(2), route });
    await flush();
    const c = sessions.deliver("chat", "c", 3, {
      build: build(3),
      signal: leaving.signal,
    });
    const d = sessions.deliver("chat", "d", 4, { build: build(4) });
    await flush();
    leaving.abort();
    await c;
    await flush();
    expect(harness.sent("session/prompt")).toHaveLength(1);
    choose();
    await Promise.all([b, d]);
    expect(harness.sent("session/prompt")).toHaveLength(3);
    sessions.dispose();
  });

  it("says a message stopped while its model is chosen was never delivered", async () => {
    const harness = fakeHarness();
    const { sessions } = pinnedSessions(harness);
    await sessions.deliver("chat", "a", 1, { build: build(1) });
    let choose = () => {};
    const route = () =>
      new Promise<{ model: string }>(
        (resolve) => (choose = () => resolve({ model: "m" })),
      );
    const b = sessions.deliver("chat", "b", 2, { build: build(2), route });
    await flush();
    const stop = sessions.interrupt("chat");
    choose();
    await stop;
    expect(await b).toEqual({ ok: true, stopped: true, undelivered: true });
    sessions.dispose();
  });

  it("says a message stopped while its launch is read was never delivered", async () => {
    const harness = fakeHarness();
    const { sessions, gate } = pinnedSessions(harness);
    await sessions.deliver("chat", "a", 1, { build: build(1) });
    const read = gate();
    const b = sessions.deliver("chat", "b", 2, { build: build(2) });
    await flush();
    const stop = sessions.interrupt("chat");
    read();
    await stop;
    expect(await b).toEqual({ ok: true, stopped: true, undelivered: true });
    // Stopped just after its read, it still never reaches the harness.
    const late = gate();
    const c = sessions.deliver("chat", "c", 3, { build: build(3) });
    await flush();
    late();
    // Two ticks: the read has settled, but the loop hasn't looked again yet.
    await Promise.resolve();
    await Promise.resolve();
    await sessions.interrupt("chat");
    expect(await c).toEqual({ ok: true, stopped: true, undelivered: true });
    expect(harness.turns).toHaveLength(1);
    sessions.dispose();
  });

  it("is cleared by Stop while it waits", async () => {
    const harness = fakeHarness({ hold: true, configOptions: options() });
    const { sessions } = pinnedSessions(harness, { configOptions: true });
    const a = sessions.deliver("chat", "a", 1, {
      model: "smart",
      build: build(1),
    });
    await until(() => harness.turns.length === 1);
    const b = sessions.deliver("chat", "b", 2, { build: build(2) });
    await flush();
    await sessions.interrupt("chat");
    harness.turns[0]?.finish();
    await expect(b).resolves.toEqual({
      ok: true,
      stopped: true,
      undelivered: true,
    });
    await a;
    await flush();
    expect(harness.sent("session/new")).toHaveLength(1);
    expect(harness.turns).toHaveLength(1);
    sessions.dispose();
  });
});

describe("a reopened session's options", () => {
  it.each([
    ["load", { loadSession: true }],
    ["resume", { sessionCapabilities: { resume: {} } }],
  ])(
    "are kept when the %s answers without options, so a pick is set",
    async (method, reopens) => {
      const model = {
        id: "m",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "fast",
        options: [
          { value: "fast", name: "Fast" },
          { value: "smart", name: "Smart" },
        ],
      };
      const harness = fakeHarness({
        capabilities: { mcpCapabilities: { http: true }, ...reopens },
        replay: [
          { sessionUpdate: "config_option_update", configOptions: [model] },
        ],
        reopened: {},
      });
      const { sessions } = pinnedSessions(harness, {
        configOptions: true,
        saved: { chat: { at: 0, id: "old", covered: 0, context: SAVED } },
      });
      await sessions.deliver("chat", "a", 1, {
        model: "smart",
        build: build(1),
      });
      expect(harness.sent(`session/${method}`)).toHaveLength(1);
      expect(
        harness.sent("session/set_config_option").map((m) => m.params?.value),
      ).toEqual(["smart"]);
      sessions.dispose();
    },
  );
});

describe("reading a transcript", () => {
  it("replays a saved session into turns, giving threadOf only the prompt's start", async () => {
    const long = `thread:t1 ${"x".repeat(10_000)}`;
    const harness = fakeHarness({
      capabilities: { mcpCapabilities: { http: true }, loadSession: true },
      replay: [
        {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: long },
        },
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hi" },
        },
      ],
    });
    const prefixes: number[] = [];
    const transcript = await readTranscript({
      start: () => start(harness),
      cwd: "/work",
      sessionId: "old",
      threadOf: (prefix) => {
        prefixes.push(prefix.length);
        return prefix.startsWith("thread:t1") ? "t1" : undefined;
      },
    });
    expect(prefixes).toEqual([4096]);
    expect(transcript?.turns).toHaveLength(1);
    expect(transcript?.turns[0]?.threadRootId).toBe("t1");
    expect(harness.sent("session/prompt")).toEqual([]);
    expect(harness.started[0]?.killed).toBe(true);
  });

  it("reads a replayed request as Buzz framed it, past a long context and across chunks", async () => {
    const id = "e".repeat(64);
    const pubkey = "a".repeat(64);
    const prompt = [
      "<thread-context>",
      `{"content":${JSON.stringify("x".repeat(8_000))}}`,
      "</thread-context>",
      "<buzz-event>",
      JSON.stringify({ id, pubkey, content: "Ship it" }),
      `Request: ${JSON.stringify("Ship it")}`,
      "</buzz-event>",
    ].join("\n");
    const cut = prompt.indexOf("</buzz-event>") + 4;
    const harness = fakeHarness({
      capabilities: { mcpCapabilities: { http: true }, loadSession: true },
      replay: [prompt.slice(0, cut), prompt.slice(cut)].map((text) => ({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
      })),
    });
    const transcript = await readTranscript({
      start: () => start(harness),
      cwd: "/work",
      sessionId: "old",
      threadOf: () => undefined,
    });
    const [turn] = transcript?.turns ?? [];
    expect(turn?.triggeringEventIds).toEqual([id]);
    expect(turn?.items[0]).toMatchObject({
      type: "prompt",
      text: "Ship it",
      authorPubkey: pubkey,
    });
  });

  const read = (replay: Record<string, unknown>[]) => {
    const harness = fakeHarness({
      capabilities: { mcpCapabilities: { http: true }, loadSession: true },
      replay,
    });
    return readTranscript({
      start: () => start(harness),
      cwd: "/work",
      sessionId: "old",
      threadOf: () => undefined,
      limits: { turns: 2, items: 2, bytes: 1024 },
    });
  };
  const said = (text: string, messageId: string) => ({
    sessionUpdate: "agent_message_chunk",
    messageId,
    content: { type: "text", text },
  });

  it("counts a message id and multibyte text in UTF-8 bytes", async () => {
    const long = await read([said("hi", "x".repeat(20_000))]);
    expect(long?.turns.flatMap((turn) => turn.items)).toEqual([]);
    const wide = await read([said("é".repeat(800), "m")]);
    const [item] = wide?.turns.flatMap((turn) => turn.items) ?? [];
    const text = item?.type === "message" ? item.text : "";
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(1024);
    expect(text).toContain("…[elided ");
  });

  const size = (transcript: unknown) =>
    new TextEncoder().encode(JSON.stringify(transcript)).length;
  const tool = (fields: Record<string, unknown>) => ({
    sessionUpdate: "tool_call",
    toolCallId: "t",
    ...fields,
  });

  it("counts a tool's metadata and every diff entry", async () => {
    const kind = await read([tool({ kind: "k".repeat(20_000) })]);
    expect(size(kind)).toBeLessThan(4096);
    const diff = { type: "diff", path: "", newText: "" };
    const diffs = await read([
      tool({ content: Array.from({ length: 20_000 }, () => diff) }),
    ]);
    expect(size(diffs)).toBeLessThan(4096);
  });

  it("keeps a single turn within its item limit", async () => {
    const replay = [...Array(8).keys()].map((i) => said("hi", `m${i}`));
    const transcript = await read(replay);
    expect(transcript?.turns.flatMap((turn) => turn.items)).toHaveLength(2);
  });
});

describe("resuming a saved session", () => {
  const LOADS = {
    mcpCapabilities: { http: true },
    loadSession: true,
    sessionCapabilities: { close: {} },
  };

  it("loads it with fresh tools, never seeing its replay, naming or new-session meta", async () => {
    const names = vi.fn(async () => true);
    const newSessionMeta = vi.fn(() => ({}));
    const systemPrompt = vi.fn(async () => undefined);
    const hooks: AcpHooks = { ...HOOKS, names, newSessionMeta, systemPrompt };
    const harness = fakeHarness({ capabilities: LOADS });
    const acp = await start(harness, {}, hooks);
    const first = await acp.open({
      cwd: "/work",
      systemPrompt: "Be Buzz.",
      tools,
    });
    await acp.close(first);
    names.mockClear();
    newSessionMeta.mockClear();
    systemPrompt.mockClear();
    const updates = vi.spyOn(AcpSession.prototype, "update");
    const seen: unknown[] = [];
    const named = vi.fn();
    try {
      const session = await acp.open({
        cwd: "/work",
        systemPrompt: "Be Buzz.",
        title: "A new title",
        named,
        tools,
        load: first.id,
        onSession: (opened) => {
          opened.observe = (update) => seen.push(update);
        },
      });
      await flush();
      expect(session.id).toBe(first.id);
      expect(updates).not.toHaveBeenCalled();
      expect(seen).toEqual([]);
      expect(harness.sent("session/new")).toHaveLength(1);
      // The first session's server was token-1; its token is never reused.
      expect(harness.sent("session/load")[0]?.params).toEqual({
        sessionId: first.id,
        cwd: "/work",
        mcpServers: [
          {
            type: "http",
            name: TOOL_SERVER,
            url: "http://127.0.0.1:40002/mcp",
            headers: [{ name: "Authorization", value: "Bearer token-2" }],
          },
        ],
      });
      expect(names).not.toHaveBeenCalled();
      expect(newSessionMeta).not.toHaveBeenCalled();
      expect(named).not.toHaveBeenCalled();
      // Set under its key again, which replaces it rather than adding one.
      expect(systemPrompt).toHaveBeenCalledExactlyOnceWith(
        acp,
        first.id,
        "Be Buzz.",
        undefined,
        undefined,
      );
    } finally {
      updates.mockRestore();
    }
  });

  it("leads no prompt with the instructions its conversation already holds", async () => {
    const harness = fakeHarness({ capabilities: LOADS });
    const acp = await start(harness);
    const session = await acp.open({
      cwd: "/work",
      systemPrompt: "Be Buzz.",
      load: "saved-1",
    });
    await session.send("next");
    expect(harness.turns.map((turn) => turn.text)).toEqual(["next"]);
  });

  it("refuses, never opening a new session, without loadSession or when the load fails", async () => {
    const without = fakeHarness();
    const plain = await start(without);
    await expect(
      plain.open({ cwd: "/work", systemPrompt: "", load: "saved-1" }),
    ).rejects.toThrow("This Harness cannot resume a session");
    expect(without.sent("session/load")).toEqual([]);
    expect(without.sent("session/new")).toEqual([]);

    const failing = fakeHarness({
      capabilities: LOADS,
      loadError: { code: -32002, message: "Session not found: saved-1" },
    });
    const acp = await start(failing);
    await expect(
      acp.open({ cwd: "/work", systemPrompt: "", tools, load: "saved-1" }),
    ).rejects.toThrow("Session not found: saved-1");
    expect(failing.sent("session/new")).toEqual([]);
    // Nothing holds the id: a later load may try again.
    failing.sent("session/load").length = 0;
    await expect(
      acp.open({ cwd: "/work", systemPrompt: "", load: "saved-1" }),
    ).rejects.toThrow("Session not found: saved-1");
  });

  it("refuses a system prompt it would have to send with session/new", async () => {
    const harness = fakeHarness({
      capabilities: {
        ...LOADS,
        sessionCapabilities: { close: {}, systemPrompt: {} },
      },
    });
    const acp = await start(harness);
    await expect(
      acp.open({ cwd: "/work", systemPrompt: "Be Buzz.", load: "saved-1" }),
    ).rejects.toThrow(
      "This Harness cannot resume a session with its system prompt",
    );
    expect(harness.sent("session/load")).toEqual([]);
  });

  it("resumes a session whose load answers null, keeping its tools", async () => {
    const harness = fakeHarness({ capabilities: LOADS, loadResult: null });
    const acp = await start(harness);
    const session = await acp.open({
      cwd: "/work",
      systemPrompt: "",
      tools,
      load: "saved-1",
    });
    expect(session.id).toBe("saved-1");
    expect(session.open).toBe(true);
    // Its tools' server stays up with it.
    let stopped = false;
    void session.server?.closed.then(() => (stopped = true));
    await flush();
    expect(stopped).toBe(false);
  });

  it("lets one open own a saved session at a time", async () => {
    const harness = fakeHarness({ capabilities: LOADS });
    const acp = await start(harness);
    const loading = acp.open({
      cwd: "/work",
      systemPrompt: "",
      load: "saved-1",
    });
    await expect(
      acp.open({ cwd: "/work", systemPrompt: "", load: "saved-1" }),
    ).rejects.toThrow("This Harness session is already open");
    const session = await loading;
    await expect(
      acp.open({ cwd: "/work", systemPrompt: "", load: "saved-1" }),
    ).rejects.toThrow("This Harness session is already open");
    expect(harness.sent("session/load")).toHaveLength(1);
    await acp.close(session);
    await expect(
      acp.open({ cwd: "/work", systemPrompt: "", load: "saved-1" }),
    ).resolves.toMatchObject({ id: "saved-1" });
  });

  it("opens untimed without the deadline that stops the harness, for a caller that bounds its own wait", async () => {
    vi.useFakeTimers();
    const harness = fakeHarness({
      capabilities: LOADS,
      silent: ["session/load", "session/new"],
    });
    const acp = await start(harness);
    // Neither is ever answered: the harness stopping later ends them.
    const untimed = Promise.allSettled([
      acp.open({
        cwd: "/work",
        systemPrompt: "",
        load: "saved-1",
        untimed: true,
      }),
      acp.open({ cwd: "/work", systemPrompt: "", untimed: true }),
    ]);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS * 2);
    expect(harness.started[0]?.killed).toBe(false);
    const timed = expect(
      acp.open({ cwd: "/work", systemPrompt: "", load: "saved-2" }),
    ).rejects.toThrow("did not answer session/load");
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await timed;
    expect(harness.started[0]?.killed).toBe(true);
    await untimed;
  });

  it("keeps goose's MCP steps untimed in an untimed open, so a stall in them never stops the harness", async () => {
    vi.useFakeTimers();
    // A stdio server with env, which goose removes the others for.
    const mcp = {
      servers: [
        { name: "probe", command: "probe", env: [{ name: "A", value: "1" }] },
      ],
      enabledInherited: ["native"],
    };
    // The fake harness never answers goose's extension requests.
    const listing = await start(
      fakeHarness(),
      {},
      {
        ...HOOKS,
        inheritedServers: async (process, untimed) =>
          (await GOOSE.inheritedServers?.(process, untimed)) ?? [],
      },
    );
    const removing = await start(
      fakeHarness(),
      {},
      {
        ...HOOKS,
        inheritedServers: async () => [{ name: "native" }, { name: "other" }],
        disableInherited: async (...args) => GOOSE.disableInherited?.(...args),
      },
    );
    // Neither is ever answered: the harness stopping later ends them.
    const untimed = Promise.allSettled(
      [listing, removing].map((acp) =>
        acp.open({ cwd: "/work", systemPrompt: "", untimed: true, mcp }),
      ),
    );
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS * 2);
    expect(listing.running).toBe(true);
    expect(removing.running).toBe(true);
    // Timed, the same stall stops it.
    for (const acp of [listing, removing])
      void acp.open({ cwd: "/work", systemPrompt: "", mcp }).catch(() => {});
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS * 2);
    expect(listing.running).toBe(false);
    expect(removing.running).toBe(false);
    await untimed;
  });

  describe("goose's inherited extensions", () => {
    const GOOSE_MCP: AcpHooks = {
      ...HOOKS,
      newSessionMeta: (...args) => GOOSE.newSessionMeta?.(...args) ?? {},
      inheritedServers: async (...args) =>
        (await GOOSE.inheritedServers?.(...args)) ?? [],
      disableInherited: async (...args) => GOOSE.disableInherited?.(...args),
    };
    const kept = { type: "mcp", server: { name: "kept", command: "kept" } };
    const tom = { type: "platform", name: "tom" };
    const goose = (removeError?: (key: string) => unknown) =>
      fakeHarness({
        answer: (method, params) =>
          method === "_goose/unstable/config/extensions/list"
            ? {
                result: {
                  extensions: [
                    { configKey: "kept", enabled: true, extension: kept },
                    { configKey: "other", enabled: true, extension: {} },
                    { configKey: "extensionmanager", enabled: true },
                    { configKey: "tom", enabled: true, extension: tom },
                    {
                      configKey: "mycustom-srv_1",
                      enabled: true,
                      extension: {},
                    },
                    { configKey: "off", enabled: false },
                  ],
                },
              }
            : method === "_goose/unstable/config/read"
              ? {
                  result: {
                    value: {
                      kept: { cmd: "kept", envs: {} },
                      // Keyed as written, which goose normalizes.
                      "My Custom-Srv.1": { cmd: "local", envs: { MODE: "x" } },
                    },
                  },
                }
              : method === "_goose/unstable/session/extensions/list"
                ? {
                    result: {
                      extensions: [
                        "kept",
                        "other",
                        "docs",
                        "buzz",
                        "Plugin Docs",
                      ].map((name) => ({
                        extensionKey: name.replace(" ", "").toLowerCase(),
                      })),
                    },
                  }
                : method === "_goose/unstable/session/extensions/remove"
                  ? removeError
                    ? { error: removeError(String(params.extensionKey)) }
                    : { result: {} }
                  : undefined,
      });
    const withEnv = {
      name: "docs",
      command: "docs",
      env: [{ name: "TOKEN", value: "t0ken" }],
    };
    const removed = (harness: ReturnType<typeof goose>) =>
      harness
        .sent("_goose/unstable/session/extensions/remove")
        .map((m) => m.params?.extensionKey);

    it("opens a new agent with goose's developer tools alone, never listing goose's config", async () => {
      const harness = goose();
      const acp = await start(harness, {}, GOOSE_MCP);
      await acp.open({
        cwd: "/work",
        systemPrompt: "",
        mcp: { servers: [], enabledInherited: [] },
      });
      const [opened] = harness.sent("session/new");
      expect(opened?.params?._meta).toMatchObject({
        enabledExtensions: [{ type: "platform", name: "developer" }],
      });
      expect(harness.sent("_goose/unstable/config/extensions/list")).toEqual(
        [],
      );
      expect(removed(harness)).toEqual([]);
    });

    it("sends a switched-on goose built-in once, as goose's config has it, and never null", async () => {
      const harness = goose();
      const acp = await start(harness, {}, GOOSE_MCP);
      await acp.open({
        cwd: "/work",
        systemPrompt: "",
        mcp: {
          servers: [{ name: "docs", type: "http", url: "https://docs.test" }],
          enabledInherited: ["todo", "tom", "kept"],
        },
      });
      const [opened] = harness.sent("session/new");
      const listed = (
        opened?.params?._meta as { enabledExtensions?: unknown[] }
      )?.enabledExtensions;
      expect(listed).toContainEqual(kept);
      expect(
        listed?.filter((e) => JSON.stringify(e) === JSON.stringify(tom)),
      ).toHaveLength(1);
      expect(listed).not.toContain(null);
      expect(listed).not.toContain(undefined);
    });

    it("opens with goose's own config for an extension turned on with inline envs, removing the rest", async () => {
      const harness = goose();
      const acp = await start(harness, {}, GOOSE_MCP);
      await acp.open({
        cwd: "/work",
        systemPrompt: "",
        mcp: {
          servers: [{ name: "docs", type: "http", url: "https://docs.test" }],
          enabledInherited: ["mycustom-srv_1", "kept"],
        },
      });
      const [opened] = harness.sent("session/new");
      expect(opened?.params?._meta).not.toHaveProperty("enabledExtensions");
      const gone = removed(harness);
      expect(gone).toContain("other");
      expect(gone).not.toContain("mycustom-srv_1");
      expect(gone).not.toContain("kept");
    });

    it("opens with the config extensions turned on and the agent's servers, never extensionmanager", async () => {
      const harness = goose();
      const acp = await start(harness, {}, GOOSE_MCP);
      await acp.open({
        cwd: "/work",
        systemPrompt: "",
        mcp: {
          servers: [{ name: "docs", type: "http", url: "https://docs.test" }],
          enabledInherited: ["kept", "extensionmanager"],
        },
      });
      const [opened] = harness.sent("session/new");
      expect(
        (opened?.params?._meta as { enabledExtensions?: unknown })
          ?.enabledExtensions,
      ).toEqual([
        { type: "platform", name: "developer" },
        kept,
        {
          type: "mcp",
          server: { name: "docs", type: "http", url: "https://docs.test" },
        },
      ]);
      expect(removed(harness)).toEqual([]);
    });

    it("removes every extension not turned on once it opens, for an agent stdio server with env", async () => {
      const harness = goose();
      const acp = await start(harness, {}, GOOSE_MCP);
      await acp.open({
        cwd: "/work",
        systemPrompt: "",
        mcp: {
          servers: [withEnv],
          enabledInherited: ["kept", "extensionmanager"],
        },
      });
      const [opened] = harness.sent("session/new");
      expect(opened?.params?._meta).not.toHaveProperty("enabledExtensions");
      expect(opened?.params?.mcpServers).toEqual([withEnv]);
      const gone = removed(harness);
      expect(gone).toContain("other");
      expect(gone).toContain("extensionmanager");
      expect(gone).toContain("plugindocs");
      expect(gone).not.toContain("docs");
      expect(gone).not.toContain("buzz");
      expect(gone).not.toContain("kept");
      expect(gone).not.toContain("developer");
      expect(gone).not.toContain("off");
    });

    it("leaves a config extension goose doesn't load to the agent's server of its name", async () => {
      const harness = goose();
      const acp = await start(harness, {}, GOOSE_MCP);
      await acp.open({
        cwd: "/work",
        systemPrompt: "",
        mcp: {
          servers: [
            { name: "off", command: "mine" },
            { name: "kept", command: "mine" },
          ],
          enabledInherited: ["off"],
        },
      });
      const [opened] = harness.sent("session/new");
      expect(opened?.params?.mcpServers).toEqual([
        expect.objectContaining({ name: "off" }),
      ]);
      expect(removed(harness)).toEqual([]);
    });

    it("leaves out an agent server named like the tool server or an inherited one, whatever its case", async () => {
      const harness = goose();
      const acp = await start(
        harness,
        {},
        {
          ...GOOSE_MCP,
          inheritedServers: async () => [{ name: "Native" }],
        },
      );
      await acp.open({
        cwd: "/work",
        systemPrompt: "",
        mcp: {
          servers: [
            { name: TOOL_SERVER.toUpperCase(), command: "mine" },
            { name: "NATIVE", command: "mine" },
            { name: "mine", command: "mine" },
          ],
          enabledInherited: [],
        },
      });
      const [opened] = harness.sent("session/new");
      expect(opened?.params?.mcpServers).toEqual([
        expect.objectContaining({ name: "mine" }),
      ]);
    });

    it("tells the agent and its owner which servers failed to start", async () => {
      const prompts: string[] = [];
      const harness = fakeHarness({
        answer: (method) =>
          method === "session/new"
            ? {
                result: {
                  sessionId: "s-1",
                  _meta: {
                    extensionResults: [
                      { name: "docs", success: false, error: "ENOENT" },
                      { name: "kept", success: true },
                    ],
                  },
                },
              }
            : undefined,
      });
      const acp = await start(
        harness,
        {},
        {
          ...HOOKS,
          systemPrompt: async (_acp, _id, prompt) => void prompts.push(prompt),
        },
      );
      const reported: Record<string, string>[] = [];
      const session = await acp.open({
        cwd: "/work",
        systemPrompt: "Base",
        mcp: {
          servers: [{ name: "docs", command: "docs" }],
          enabledInherited: [],
          onFailures: (failed) => {
            reported.push({ ...failed });
            return failed;
          },
        },
      });
      expect(reported).toEqual([{ docs: "ENOENT" }]);
      await acp.reprompt(session, "Newer");
      expect(prompts).toEqual([
        `Base\n\n${mcpFailureNote({ docs: "ENOENT" })}`,
        `Newer\n\n${mcpFailureNote({ docs: "ENOENT" })}`,
      ]);
    });

    it("opens past goose's refusal to remove a reserved extension the session never loaded", async () => {
      const harness = goose((key) => ({
        code: -32602,
        message: "Invalid params",
        data: `Extension '${key}' not found`,
      }));
      const acp = await start(harness, {}, GOOSE_MCP);
      const session = await acp.open({
        cwd: "/work",
        systemPrompt: "",
        mcp: { servers: [withEnv], enabledInherited: [] },
      });
      expect(session.open).toBe(true);
      expect(removed(harness)).toContain("kept");
    });

    it("fails the open on any other refusal to remove one", async () => {
      const acp = await start(
        goose((key) => ({
          code: -32602,
          message: "Invalid params",
          data: `Extension '${key}' is busy`,
        })),
        {},
        GOOSE_MCP,
      );
      await expect(
        acp.open({
          cwd: "/work",
          systemPrompt: "",
          mcp: { servers: [withEnv], enabledInherited: [] },
        }),
      ).rejects.toThrow();
    });
  });

  it("waits for the harness to acknowledge a close before loading it again", async () => {
    const harness = fakeHarness({
      capabilities: { ...LOADS, sessionCapabilities: {} },
    });
    const acp = await start(harness);
    const session = await acp.open({
      cwd: "/work",
      systemPrompt: "",
      load: "saved-1",
    });
    await acp.close(session);
    await expect(
      acp.open({ cwd: "/work", systemPrompt: "", load: "saved-1" }),
    ).rejects.toThrow("This Harness session has not finished closing");
    expect(harness.sent("session/load")).toHaveLength(1);
  });
});

describe("holding a conversation", () => {
  const CLOSES = {
    mcpCapabilities: { http: true },
    sessionCapabilities: { close: {} },
  };
  function held(
    harness: ReturnType<typeof fakeHarness>,
    acp: AcpProcess,
    launch = async () => ({ workspace: "/work", systemPrompt: "" }),
  ) {
    const saved = new Map<string, SavedConversation>();
    const sessions = new AgentSessions({
      label: "Harness",
      resolveDirectory: async (path) => path,
      tools,
      process: { get: async () => acp },
      launch,
      choice: () => ({ provider: "", model: "" }),
      fingerprint: () => "",
      store: {
        get: (key) => saved.get(key),
        set: (key, value) => saved.set(key, value),
      },
    });
    return { sessions, saved, harness };
  }
  const deferred = <T = void>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  };

  it("starts its work only once the old session's close is acknowledged, and messages wait for it", async () => {
    const harness = fakeHarness({ capabilities: CLOSES, holdClose: true });
    const { sessions } = held(harness, await start(harness));
    await sessions.deliver("chat", "hello", 1);
    const order: string[] = [];
    const holding = sessions.exclusive("chat", async ({ saved }) => {
      order.push(`work ${saved}`);
      return "done";
    });
    await flush();
    const later = sessions
      .deliver("chat", "later", 2)
      .then(() => order.push("later"));
    await flush();
    expect(harness.sent("session/close")).toHaveLength(1);
    expect(order).toEqual([]);
    expect(sessions.active("chat")).toBe(true);
    harness.closes.shift()?.();
    await expect(holding).resolves.toBe("done");
    await later;
    expect(order).toEqual(["work session-1", "later"]);
    expect(harness.turns.map((turn) => turn.text)).toEqual(["hello", "later"]);
    expect(harness.sent("session/delete")).toEqual([]);
  });

  it("never starts its work after a close the harness failed, deleting nothing", async () => {
    const harness = fakeHarness({
      capabilities: CLOSES,
      closeError: { code: -32000, message: "close failed" },
    });
    const { sessions, saved } = held(harness, await start(harness));
    await sessions.deliver("chat", "hello", 1);
    const before = saved.get("chat");
    const work = vi.fn(async () => undefined);
    await expect(sessions.exclusive("chat", work)).rejects.toThrow(
      "close failed",
    );
    // The failed close stays failed: the next hold is refused too.
    await expect(sessions.exclusive("chat", work)).rejects.toThrow(
      "close failed",
    );
    expect(work).not.toHaveBeenCalled();
    expect(sessions.active("chat")).toBe(false);
    expect(saved.get("chat")).toEqual(before);
    expect(harness.sent("session/delete")).toEqual([]);
  });

  it("leaves other conversations alone", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const { sessions } = held(harness, await start(harness));
    await sessions.deliver("other", "hello", 1);
    const working = deferred();
    const holding = sessions.exclusive("chat", () => working.promise);
    await flush();
    await expect(sessions.deliver("other", "again", 2)).resolves.toMatchObject({
      ok: true,
    });
    expect(harness.sent("session/close")).toEqual([]);
    working.resolve();
    await holding;
  });

  it("lets one caller in at a time once an opening session settles", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const launching = deferred();
    const { sessions } = held(harness, await start(harness), async () => {
      await launching.promise;
      return { workspace: "/work", systemPrompt: "" };
    });
    const opening = sessions.deliver("chat", "hello", 1);
    await flush();
    const first = deferred();
    const entered: string[] = [];
    const a = sessions.exclusive("chat", () => {
      entered.push("a");
      return first.promise;
    });
    const b = sessions.exclusive("chat", async () => {
      entered.push("b");
    });
    launching.resolve();
    await opening;
    await flush();
    expect(entered).toEqual(["a"]);
    first.resolve();
    await Promise.all([a, b]);
    expect(entered).toEqual(["a", "b"]);
  });

  it("tells its work of an interrupt at once, without waiting for it", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const { sessions } = held(harness, await start(harness));
    const working = deferred();
    let signal: AbortSignal | undefined;
    const holding = sessions.exclusive("chat", (held) => {
      signal = held.signal;
      return working.promise;
    });
    await flush();
    await sessions.interrupt("chat");
    expect(signal?.aborted).toBe(true);
    expect(sessions.active("chat")).toBe(true);
    working.resolve();
    await holding;
    expect(sessions.active("chat")).toBe(false);
  });

  it("never starts work interrupted while it waits for a close", async () => {
    const harness = fakeHarness({ capabilities: CLOSES, holdClose: true });
    const { sessions } = held(harness, await start(harness));
    await sessions.deliver("chat", "hello", 1);
    const work = vi.fn(async () => undefined);
    const holding = sessions.exclusive("chat", work);
    await flush();
    await sessions.interrupt("chat");
    harness.closes.shift()?.();
    await expect(holding).rejects.toThrow("Harness was stopped");
    expect(work).not.toHaveBeenCalled();
    expect(sessions.active("chat")).toBe(false);
  });

  it("is aborted by dispose, and shutdown waits for its work", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const { sessions } = held(harness, await start(harness));
    const working = deferred();
    let signal: AbortSignal | undefined;
    const holding = sessions.exclusive("chat", (held) => {
      signal = held.signal;
      return working.promise;
    });
    await flush();
    let shut = false;
    const shutting = sessions.shutdown().then(() => (shut = true));
    await flush();
    expect(signal?.aborted).toBe(true);
    expect(shut).toBe(false);
    working.resolve();
    await Promise.all([holding, shutting]);
    await expect(
      sessions.exclusive("chat", async () => undefined),
    ).rejects.toThrow("Harness was stopped");
  });

  it("queues the conversation's holds and messages, not others, until a session its work left running exits", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const { sessions } = held(harness, await start(harness));
    const exited = deferred<number | null>();
    await sessions.exclusive("chat", async ({ outlives }) => {
      outlives(exited.promise);
    });
    const work = vi.fn(async () => undefined);
    const holding = sessions.exclusive("chat", work);
    const waiting = sessions.deliver("chat", "after", 1);
    // A whole turn elsewhere: time enough for an unblocked one to run.
    await expect(
      sessions.deliver("other", "meanwhile", 1),
    ).resolves.toMatchObject({ ok: true });
    expect(sessions.active("chat")).toBe(true);
    expect(work).not.toHaveBeenCalled();
    expect(harness.turns.map((turn) => turn.text)).toEqual(["meanwhile"]);
    exited.resolve(0);
    await holding;
    expect(work).toHaveBeenCalledOnce();
    await expect(waiting).resolves.toMatchObject({ ok: true });
    expect(harness.turns.map((turn) => turn.text)).toEqual([
      "meanwhile",
      "after",
    ]);
  });

  it("keeps both paths refused when a left-running session's exit cannot be observed", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const harness = fakeHarness({ capabilities: CLOSES });
      const { sessions } = held(harness, await start(harness));
      const exited = deferred<number | null>();
      await sessions.exclusive("chat", async ({ outlives }) => {
        outlives(exited.promise);
      });
      const waiting = sessions.deliver("chat", "after", 1);
      exited.reject(new Error("exit unobservable"));
      await expect(waiting).resolves.toMatchObject({
        ok: false,
        error: "Harness could not confirm this conversation's session ended",
        undelivered: true,
      });
      const work = vi.fn(async () => undefined);
      await expect(sessions.exclusive("chat", work)).rejects.toThrow(
        "Harness could not confirm this conversation's session ended",
      );
      expect(work).not.toHaveBeenCalled();
      expect(harness.turns).toEqual([]);
    } finally {
      warned.mockRestore();
    }
  });

  it("waits for every session its work left running, whichever exits last", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const { sessions } = held(harness, await start(harness));
    const first = deferred<number | null>();
    const second = deferred<number | null>();
    await sessions.exclusive("chat", async ({ outlives }) => {
      outlives(first.promise);
      outlives(second.promise);
    });
    const waiting = sessions.deliver("chat", "after", 1);
    second.resolve(0);
    // A whole turn elsewhere: time enough for an unblocked one to run.
    await expect(
      sessions.deliver("other", "meanwhile", 1),
    ).resolves.toMatchObject({ ok: true });
    expect(sessions.active("chat")).toBe(true);
    expect(harness.turns.map((turn) => turn.text)).toEqual(["meanwhile"]);
    first.resolve(0);
    await expect(waiting).resolves.toMatchObject({ ok: true });
    expect(harness.turns.map((turn) => turn.text)).toEqual([
      "meanwhile",
      "after",
    ]);
  });

  it("keeps the conversation refused when an earlier left-running session's exit cannot be observed", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const harness = fakeHarness({ capabilities: CLOSES });
      const { sessions } = held(harness, await start(harness));
      const first = deferred<number | null>();
      const second = deferred<number | null>();
      await sessions.exclusive("chat", async ({ outlives }) => {
        outlives(first.promise);
        outlives(second.promise);
      });
      first.reject(new Error("exit unobservable"));
      second.resolve(0);
      await expect(sessions.deliver("chat", "after", 1)).resolves.toMatchObject(
        {
          ok: false,
          error: "Harness could not confirm this conversation's session ended",
          undelivered: true,
        },
      );
      expect(warned).toHaveBeenCalledOnce();
      expect(harness.turns).toEqual([]);
    } finally {
      warned.mockRestore();
    }
  });

  it("refuses a left-running session named after its work settled", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const { sessions } = held(harness, await start(harness));
    let late: ((done: Promise<unknown>) => void) | undefined;
    await sessions.exclusive("chat", async ({ outlives }) => {
      late = outlives;
    });
    expect(() => late?.(new Promise(() => {}))).toThrow(
      "Harness has released this conversation",
    );
    await expect(sessions.deliver("chat", "after", 1)).resolves.toMatchObject({
      ok: true,
    });
  });

  it("lets a message waiting on a left-running session give up, or stop", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const { sessions } = held(harness, await start(harness));
    await sessions.exclusive("chat", async ({ outlives }) => {
      outlives(new Promise(() => {}));
    });
    const giving = new AbortController();
    const given = sessions.deliver("chat", "abandoned", 1, {
      signal: giving.signal,
    });
    const stopped = sessions.deliver("chat", "stopped", 1);
    await flush();
    giving.abort();
    await expect(given).resolves.toMatchObject({
      ok: false,
      undelivered: true,
    });
    sessions.dispose();
    await expect(stopped).resolves.toMatchObject({
      ok: false,
      error: "Harness was stopped",
      undelivered: true,
    });
    expect(harness.turns).toEqual([]);
  });

  it("counts as the conversation's session for the next message", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const { sessions } = held(harness, await start(harness));
    await sessions.exclusive("chat", async () => undefined);
    const named = vi.fn();
    await sessions.deliver("chat", "stale", 1, {
      fresh: async () => "rebuilt",
      named,
    });
    expect(harness.turns.map((turn) => turn.text)).toEqual(["rebuilt"]);
  });

  it("keeps a session only while it holds the conversation, and releases it on failure", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const { sessions, saved } = held(harness, await start(harness));
    let late: ((id: string, binding: unknown) => boolean) | undefined;
    await sessions.exclusive("chat", async ({ keep }) => {
      expect(keep("saved-1", "b1")).toBe(true);
      late = keep;
    });
    expect(saved.get("chat")).toMatchObject({
      sessions: ["saved-1"],
      binding: { session: "saved-1", value: "b1" },
    });
    expect(late?.("saved-2", "b2")).toBe(false);
    expect(saved.get("chat")?.sessions).toEqual(["saved-1"]);
    await expect(
      sessions.exclusive("chat", async ({ saved: newest }) => {
        throw new Error(`could not load ${newest}`);
      }),
    ).rejects.toThrow("could not load saved-1");
    expect(sessions.active("chat")).toBe(false);
  });

  it("ends a hold queued behind a left-running session on interrupt, never running it", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const { sessions } = held(harness, await start(harness));
    const exited = deferred<number | null>();
    await sessions.exclusive("chat", async ({ outlives }) => {
      outlives(exited.promise);
    });
    const work = vi.fn(async () => undefined);
    const queued = sessions.exclusive("chat", work);
    await flush();
    await sessions.interrupt("chat");
    await expect(queued).rejects.toThrow("Harness was stopped");
    exited.resolve(0);
    await flush();
    expect(work).not.toHaveBeenCalled();
    expect(sessions.active("chat")).toBe(false);
  });

  it("ends a queued hold on its caller's signal, or on dispose", async () => {
    const harness = fakeHarness({ capabilities: CLOSES });
    const { sessions } = held(harness, await start(harness));
    await sessions.exclusive("chat", async ({ outlives }) => {
      outlives(new Promise(() => {}));
    });
    const work = vi.fn(async () => undefined);
    const giving = new AbortController();
    const given = sessions.exclusive("chat", work, giving.signal);
    const stopped = sessions.exclusive("chat", work);
    await flush();
    giving.abort();
    await expect(given).rejects.toThrow("Harness was stopped");
    sessions.dispose();
    await expect(stopped).rejects.toThrow("Harness was stopped");
    expect(work).not.toHaveBeenCalled();
  });

  it("refuses a hold queued behind a left-running session whose exit then cannot be observed", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const harness = fakeHarness({ capabilities: CLOSES });
      const { sessions } = held(harness, await start(harness));
      const exited = deferred<number | null>();
      await sessions.exclusive("chat", async ({ outlives }) => {
        outlives(exited.promise);
      });
      const work = vi.fn(async () => undefined);
      const queued = sessions.exclusive("chat", work);
      await flush();
      exited.reject(new Error("exit unobservable"));
      await expect(queued).rejects.toThrow(
        "Harness could not confirm this conversation's session ended",
      );
      expect(work).not.toHaveBeenCalled();
    } finally {
      warned.mockRestore();
    }
  });
});

describe("saved sessions under holds", () => {
  const CLOSES = {
    mcpCapabilities: { http: true },
    sessionCapabilities: { close: {} },
  };
  const deferred = <T = void>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  };
  const sessionsWith = (
    saved = new Map<string, SavedConversation>(),
    hold = false,
  ) => {
    const harness = fakeHarness({ capabilities: CLOSES, hold });
    const acp = start(harness);
    const sessions = new AgentSessions({
      label: "Harness",
      resolveDirectory: async (path) => path,
      tools,
      process: { get: () => acp },
      launch: async () => ({ workspace: "/work", systemPrompt: "" }),
      choice: () => ({ provider: "", model: "" }),
      fingerprint: () => "",
      store: {
        get: (key) => saved.get(key),
        set: (key, value) => saved.set(key, value),
      },
    });
    return { sessions, saved, harness };
  };
  /** What held work is given for `key`, taking nothing. */
  const read = (sessions: AgentSessions, key = "chat") =>
    sessions.exclusive(key, async (held) => ({
      saved: held.saved,
      reset: held.reset,
      binding: held.binding,
    }));

  it("reads what held work saved only with the session it saved it with", () => {
    const at = 1;
    expect(association(undefined)).toBeUndefined();
    expect(association({ at, sessions: ["s1"] })).toBeUndefined();
    expect(
      association({
        at,
        sessions: ["s1"],
        binding: { session: "s1", value: { v: 1 } },
      }),
    ).toEqual({ value: { v: 1 } });
    // A value that can't be read is still that session's: never none.
    expect(
      association({
        at,
        sessions: ["s1"],
        binding: { session: "s1", value: null },
      }),
    ).toEqual({ value: null });
    expect(
      association({
        at,
        sessions: ["s2", "s1"],
        binding: { session: "s1", value: 1 },
      }),
    ).toBeUndefined();
    for (const binding of [
      null,
      "s1",
      ["s1", 1],
      {},
      { session: "s1" },
      { value: 1 },
      { session: "s1", value: 1, extra: 1 },
      { session: 1, value: 1 },
      { session: "", value: 1 },
      { session: "s".repeat(257), value: 1 },
    ])
      expect(association({ at, sessions: ["s1"], binding })).toBe("malformed");
  });

  it("reads what is stored raw, however damaged, and the reset marker only as written", () => {
    const binding = { session: 7, junk: [1] };
    const read = savedConversation({
      at: 1,
      sessions: ["s1"],
      binding,
      next: "new",
    });
    expect(read).toEqual({ at: 1, sessions: ["s1"], binding, next: "new" });
    expect(read?.binding).toBe(binding);
    expect(savedConversation({ at: 1, binding: null })).toEqual({
      at: 1,
      binding: null,
    });
    expect(savedConversation({ at: 1, next: "other" })).toEqual({ at: 1 });
  });

  it("gives a forwarded session's value back, but a fresh one after an ordinary session replaced it", async () => {
    const { sessions, saved } = sessionsWith();
    await sessions.exclusive("chat", async ({ keep }) => {
      expect(keep("g1", { b: "B" })).toBe(true);
    });
    expect(await read(sessions)).toEqual({
      saved: "g1",
      reset: false,
      binding: { value: { b: "B" } },
    });
    await expect(
      sessions.deliver("chat", "ordinary", 1),
    ).resolves.toMatchObject({ ok: true });
    const ordinary = saved.get("chat")?.sessions?.[0];
    expect(ordinary).not.toBe("g1");
    expect(saved.get("chat")?.binding).toEqual({
      session: "g1",
      value: { b: "B" },
    });
    expect(await read(sessions)).toEqual({
      saved: ordinary,
      reset: false,
      binding: undefined,
    });
  });

  it("gives the same value back after a reload, whatever its turn did", async () => {
    const saved = new Map<string, SavedConversation>();
    const first = sessionsWith(saved).sessions;
    await expect(
      first.exclusive("chat", async ({ keep }) => {
        expect(keep("g1", { b: "B" })).toBe(true);
        throw new Error("the prompt failed");
      }),
    ).rejects.toThrow("the prompt failed");
    first.dispose();
    const reloaded = sessionsWith(
      new Map(JSON.parse(JSON.stringify([...saved]))),
    ).sessions;
    expect(await read(reloaded)).toEqual({
      saved: "g1",
      reset: false,
      binding: { value: { b: "B" } },
    });
  });

  it("does not count a session as saved unless the store reads it back", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { sessions, saved } = sessionsWith();
      const set = vi.spyOn(saved, "set");
      set.mockImplementationOnce(() => saved);
      set.mockImplementationOnce(() => {
        throw new Error("quota");
      });
      await sessions.exclusive("chat", async ({ keep }) => {
        expect(keep("g1", "B")).toBe(false);
        expect(keep("g1", "B")).toBe(false);
        expect(keep("g1", "B")).toBe(true);
      });
    } finally {
      warned.mockRestore();
    }
  });

  it("starts New session over, reading nothing stored, and keeps every session listed until one replaces it", async () => {
    const saved = new Map<string, SavedConversation>([
      ["chat", { at: 1, sessions: ["g1", "g0"], binding: { session: 7 } }],
    ]);
    const { sessions } = sessionsWith(saved);
    expect((await read(sessions)).binding).toBe("malformed");
    await expect(sessions.reset("chat", "new")).resolves.toEqual({ ok: true });
    expect(saved.get("chat")).toEqual({
      at: 1,
      sessions: ["g1", "g0"],
      binding: { session: 7 },
      next: "new",
    });
    expect(await read(sessions)).toEqual({
      saved: undefined,
      reset: true,
      binding: undefined,
    });
    // A replacement that fails to start keeps it all.
    await expect(
      sessions.exclusive("chat", async () => {
        throw new Error("could not start");
      }),
    ).rejects.toThrow("could not start");
    expect(saved.get("chat")?.next).toBe("new");
    await sessions.exclusive("chat", async ({ keep }) => {
      expect(keep("g2", "C")).toBe(true);
    });
    expect(saved.get("chat")).toMatchObject({
      sessions: ["g2", "g1", "g0"],
      binding: { session: "g2", value: "C" },
    });
    expect(saved.get("chat")).not.toHaveProperty("next");
  });

  it("keeps the open session when New session cannot be saved", async () => {
    // A store that keeps the old record once frozen.
    let frozen = false;
    const saved = new (class extends Map<string, SavedConversation> {
      override set(key: string, value: SavedConversation) {
        if (!frozen) super.set(key, value);
        return this;
      }
    })();
    const { sessions, harness } = sessionsWith(saved);
    await expect(sessions.deliver("chat", "first", 1)).resolves.toMatchObject({
      ok: true,
    });
    frozen = true;
    await expect(sessions.reset("chat", "new")).resolves.toEqual({
      ok: false,
      error: "Harness could not save New session",
    });
    // Nothing was closed: the next message runs in the same session.
    expect(harness.sent("session/close")).toEqual([]);
    await expect(sessions.deliver("chat", "again", 2)).resolves.toMatchObject({
      ok: true,
    });
    expect(harness.sent("session/new")).toHaveLength(1);
    expect(harness.turns.map((turn) => turn.text)).toEqual(["first", "again"]);
  });

  it("lets an ordinary session that replaces the newest end New session, and nothing else", async () => {
    const saved = new Map<string, SavedConversation>([
      [
        "chat",
        { at: 1, sessions: ["g1"], binding: { session: "g1", value: "B" } },
      ],
    ]);
    const { sessions } = sessionsWith(saved);
    await sessions.reset("chat", "new");
    await expect(
      sessions.deliver("chat", "ordinary", 1),
    ).resolves.toMatchObject({ ok: true });
    const record = saved.get("chat");
    expect(record?.sessions?.[1]).toBe("g1");
    expect(record).not.toHaveProperty("next");
    expect(record?.binding).toEqual({ session: "g1", value: "B" });
  });

  it("refuses New session, writing nothing, once a left-running session could not be confirmed ended", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const saved = new Map<string, SavedConversation>();
      const { sessions } = sessionsWith(saved);
      const exited = deferred<number | null>();
      await sessions.exclusive("chat", async ({ keep, outlives }) => {
        keep("g1", "B");
        outlives(exited.promise);
      });
      exited.reject(new Error("exit unobservable"));
      await flush();
      const before = saved.get("chat");
      await expect(sessions.reset("chat", "new")).resolves.toEqual({
        ok: false,
        error: "Harness could not confirm this conversation's session ended",
      });
      expect(saved.get("chat")).toBe(before);
    } finally {
      warned.mockRestore();
    }
  });

  it("waits for a held turn before New session marks the conversation", async () => {
    const saved = new Map<string, SavedConversation>();
    const { sessions } = sessionsWith(saved);
    const working = deferred();
    const turn = sessions.exclusive("chat", async ({ keep }) => {
      await working.promise;
      keep("g1", "B");
    });
    await flush();
    const resetting = sessions.reset("chat", "new");
    await flush();
    expect(saved.get("chat")).toBeUndefined();
    working.resolve();
    await turn;
    await expect(resetting).resolves.toEqual({ ok: true });
    expect(saved.get("chat")?.next).toBe("new");
  });

  it("does nothing more once New session or compaction is interrupted while it waits for the turn", async () => {
    for (const action of ["new", "compact"] as const) {
      const saved = new Map<string, SavedConversation>();
      const { sessions, harness } = sessionsWith(saved, true);
      const forwarded = vi.fn(
        async (_held: Exclusive) => ({ ok: true }) as const,
      );
      const delivered = sessions.deliver("chat", "one", 1);
      while (!harness.turns.length) await flush();
      // This harness confirms delivery when it finishes the prompt.
      expect(saved.has("chat")).toBe(false);
      const resetting = sessions.reset("chat", action, forwarded);
      await flush();
      await sessions.interrupt("chat");
      harness.turns[0]?.finish();
      await delivered;
      await expect(resetting).resolves.toEqual({
        ok: false,
        error: "Harness was stopped",
      });
      expect(saved.get("chat")).toEqual({
        at: expect.any(Number),
        sessions: [harness.turns[0]?.sessionId],
      });
      expect(forwarded).not.toHaveBeenCalled();
      expect(harness.turns.map((turn) => turn.text)).toEqual(["one"]);
      // The session it waited on is still the conversation's.
      const again = sessions.deliver("chat", "two", 2);
      while (harness.turns.length < 2) await flush();
      harness.turns[1]?.finish();
      await again;
      expect(harness.turns.map((turn) => turn.sessionId)).toEqual([
        harness.turns[0]?.sessionId,
        harness.turns[0]?.sessionId,
      ]);
      expect(harness.sent("session/new")).toHaveLength(1);
    }
  });

  it("refuses to keep no value at all, writing nothing", async () => {
    const saved = new Map<string, SavedConversation>();
    const { sessions } = sessionsWith(saved);
    await sessions.exclusive("chat", async ({ keep }) => {
      expect(keep("g1", undefined)).toBe(false);
    });
    expect(saved.get("chat")).toBeUndefined();
  });

  it("chooses compaction under the hold: the open session, a forwarded one, or nothing", async () => {
    const saved = new Map<string, SavedConversation>();
    const { sessions } = sessionsWith(saved);
    const forwarded = vi.fn(
      async (_held: Exclusive) => ({ ok: true }) as const,
    );
    // Nothing saved: nothing to do.
    await expect(sessions.reset("chat", "compact", forwarded)).resolves.toEqual(
      {
        ok: true,
      },
    );
    expect(forwarded).not.toHaveBeenCalled();
    await sessions.exclusive("chat", async ({ keep }) => {
      keep("g1", "B");
    });
    await expect(sessions.reset("chat", "compact", forwarded)).resolves.toEqual(
      {
        ok: true,
      },
    );
    expect(forwarded).toHaveBeenCalledOnce();
    expect(forwarded.mock.calls[0]?.[0]).toMatchObject({
      saved: "g1",
      binding: { value: "B" },
    });
    // Damage goes to the forwarded path, which refuses it, never to nothing.
    saved.set("chat", { at: 1, sessions: ["g1"], binding: { session: 7 } });
    await sessions.reset("chat", "compact", forwarded);
    expect(forwarded.mock.calls[1]?.[0]).toMatchObject({
      binding: "malformed",
    });
    // After New session there is nothing to compact.
    await sessions.reset("chat", "new");
    await sessions.reset("chat", "compact", forwarded);
    expect(forwarded).toHaveBeenCalledTimes(2);
  });
});

it("allows a permission prompt once when asked to, else always", () => {
  const always = { optionId: "a", kind: "allow_always" };
  const options = [always, { optionId: "o", kind: "allow_once" }];
  expect(allow({ options }, true)).toEqual({
    outcome: "selected",
    optionId: "o",
  });
  expect(allow({ options })).toEqual({ outcome: "selected", optionId: "a" });
  expect(allow({ options: [always] }, true)).toMatchObject({ optionId: "a" });
});

describe("a turn a final send ends", () => {
  const through: Mark = { at: 5, ids: ["m"] };
  const ended = async (o: Readonly<{ resumed?: boolean; stop?: boolean }>) => {
    const fake = fakeGoose({ hold: true });
    const tools: ToolServer = async (_conversation, message) => ({
      jsonrpc: "2.0",
      id: message.id,
      result: {},
    });
    const acp = await AcpProcess.start(fake.spawn, GOOSE, {
      cwd: "/work",
      serve: fake.serve,
    });
    const session = await acp.open({ cwd: "/work", systemPrompt: "", tools });
    const commit = vi.fn();
    const lost = vi.fn();
    session.parity = {
      pinned: {},
      configOptions: false,
      setting: () => undefined,
      commit,
      lost,
    };
    session.resumed = o.resumed ?? false;
    const process = fake.geese[0];
    if (!process) throw new Error("Missing process");
    const settled = session.send("hi", {}, undefined, undefined, undefined, {
      build: async () => ({ text: "hi", through }),
    });
    await vi.waitFor(() => expect(process.turns).toHaveLength(1));
    await process.mcp(session.id, "tools/call", {
      name: "send",
      arguments: { content: "done", final: true },
      _meta: { "agent-tool-call-request-id": "t1" },
    });
    await settled;
    if (o.stop) session.interrupt();
    // Buzz cancels the turn once goose has the send's result.
    process.update(session.id, {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
    });
    await session.idle();
    return { commit, lost, process };
  };

  it("saves its resume point, keeping a resumed session's pointer", async () => {
    const { commit, lost, process } = await ended({ resumed: true });
    expect(process.cancelled).toHaveLength(1);
    expect(commit).toHaveBeenCalledWith(through);
    expect(lost).not.toHaveBeenCalled();
  });

  it("commits nothing when the owner stops it after the send", async () => {
    const { commit } = await ended({ stop: true });
    expect(commit).not.toHaveBeenCalled();
  });

  it("ignores a delegated subagent's final send on a shared MCP session", async () => {
    const fake = fakeGoose({ hold: true });
    const acp = await AcpProcess.start(fake.spawn, GOOSE, {
      cwd: "/work",
      serve: fake.serve,
    });
    const tools = async (
      _: string | undefined,
      message: { id: string | number },
    ) => ({ jsonrpc: "2.0", id: message.id, result: { content: [] } });
    const session = await acp.open({
      cwd: "/work",
      systemPrompt: "",
      tools,
      subagents: true,
    });
    expect(fake.servers[0]?.sharedSession).toBe(true);
    const process = fake.geese[0];
    if (!process) throw new Error("Missing process");
    let resolved = false;
    const settled = session.send("hi").then((result) => {
      resolved = true;
      return result;
    });
    await vi.waitFor(() => expect(process.turns).toHaveLength(1));

    // A delegated subagent calls `send` with `final: true` using its own
    // session id: the parent's turn stays pending and isn't cancelled.
    await process.mcp(session.id, "tools/call", {
      name: "send",
      arguments: { content: "from subagent", final: true },
      _meta: {
        "agent-session-id": "subagent-session",
        "agent-tool-call-request-id": "sub-t1",
      },
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(process.cancelled).toHaveLength(0);

    // If the parent's turn finishes without its own answer tool, it was not
    // marked answered by the subagent's call.
    process.turns[0]?.finish();
    expect(await settled).toEqual({ ok: true });

    // A call carrying the parent's own session id finishes the turn as usual.
    const second = session.send("again");
    await vi.waitFor(() => expect(process.turns).toHaveLength(2));
    await process.mcp(session.id, "tools/call", {
      name: "send",
      arguments: { content: "from parent", final: true },
      _meta: {
        "agent-session-id": session.id,
        "agent-tool-call-request-id": "parent-t1",
      },
    });
    expect(await second).toEqual({ ok: true, answered: true });
    process.update(session.id, {
      sessionUpdate: "tool_call_update",
      toolCallId: "parent-t1",
      status: "completed",
    });
    await session.idle();
    expect(process.cancelled).toHaveLength(1);
  });
});
