import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  onUsageReport,
  withRevision,
} from "../../features/agents/session-usage";
import {
  type HostProcessOptions,
  PROCESS_LIMIT,
} from "../../features/host/service";
import manifest from "./manifest.json";
import type { Wire } from "./rpc";
import { readUsage, reportResponse, rolloutUsage } from "./usage";

const agent = "a".repeat(64);
/** The agent in its home community, where its key is its pubkey. */
const sol = { key: agent, pubkey: agent };
const other = "b".repeat(64);
const root = "c".repeat(64);
const HOUR = 3_600_000;
const hour = Date.UTC(2026, 9, 16, 9);
const line = (ms: number, type: string, payload: Record<string, unknown>) =>
  JSON.stringify({
    timestamp: new Date(hour + ms).toISOString(),
    type,
    payload,
  });
const message = (ms: number, role: string, text: string) =>
  line(ms, "response_item", {
    type: "message",
    role,
    content: [{ type: "input_text", text }],
  });
const instructions = (who = agent, teammate = other) =>
  message(
    0,
    "developer",
    `You are Sol (pubkey ${who}), a coding agent in Buzz.\nTeam:\n- Relay (pubkey ${teammate})`,
  );
const prompt = message(
  1,
  "user",
  `<context>\n{"channel_id":"chan","session_scope":"thread","session_thread":"${root}"}\n</context>\n<buzz-event>\n{"id":"e"}\nRequest: "fix the \\u003ctests\\u003e\\nand lint"\n</buzz-event>`,
);
const model = (ms: number, name: string) =>
  line(ms, "turn_context", { model: name });
const record = (ms: number, input: number, cached: number, output: number) =>
  line(ms, "token_usage_record", {
    response_id: `resp-${ms}`,
    usage: {
      input_tokens: input,
      cached_input_tokens: cached,
      cache_write_input_tokens: 0,
      output_tokens: output,
      reasoning_output_tokens: 1,
      total_tokens: input + output,
    },
  });

const subagent = [
  line(1500, "session_meta", { id: "review" }),
  model(1500, "gpt-6-luna"),
  record(1500, 20, 10, 2),
].join("\n");

it("observes each model response once, its input less the cached part, with its subagents", () => {
  const file = [
    line(0, "session_meta", { id: "t" }),
    instructions(),
    model(2, "gpt-6.1-sol"),
    prompt,
    record(1000, 100, 0, 10),
    // Running totals restate the record; they are not counted again.
    line(1001, "event_msg", {
      type: "token_count",
      info: { last_token_usage: { input_tokens: 100 } },
    }),
    record(2000, 300, 250, 20),
    model(HOUR, "gpt-6-luna"),
    // Without the cache write count, keep the prompt total instead of dropping input.
    line(HOUR + 5, "token_usage_record", {
      usage: { input_tokens: 50, cached_input_tokens: 40, output_tokens: 5 },
    }),
    '{"partial',
  ].join("\n");
  expect(rolloutUsage("t", file, [subagent], sol)).toEqual({
    id: "t",
    channelId: "chan",
    root,
    title: "fix the <tests>",
    startedAt: hour,
    lastAt: hour + HOUR + 5,
    gaps: [],
    observations: [
      {
        requestId: "resp-1000",
        at: hour + 1000,
        model: "gpt-6.1-sol",
        tokens: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
      },
      {
        requestId: "resp-2000",
        at: hour + 2000,
        model: "gpt-6.1-sol",
        tokens: { input: 50, output: 20, cacheRead: 250, cacheWrite: 0 },
      },
      {
        at: hour + HOUR + 5,
        model: "gpt-6-luna",
        tokens: { prompt: 50, output: 5, cacheRead: 40 },
      },
      // The review subagent Codex spawned for the thread.
      {
        requestId: "resp-1500",
        at: hour + 1500,
        model: "gpt-6-luna",
        tokens: { input: 10, output: 2, cacheRead: 10, cacheWrite: 0 },
      },
    ],
  });
  // A subagent's rollout gone, or a finished line unreadable, is a gap.
  expect(
    rolloutUsage("t", file.replace(prompt, `{x\n${prompt}`), [undefined], sol)
      ?.gaps,
  ).toEqual(["A subagent’s rollout is gone", "1 rollout line unreadable"]);
});

it("reports a running response with the tokens its rollout will record", () => {
  const reported = vi.fn();
  const stop = onUsageReport(reported);
  reportResponse(agent, "gpt-6.1-sol", {
    totalTokens: 320,
    inputTokens: 300,
    cachedInputTokens: 250,
    cacheWriteInputTokens: 0,
    outputTokens: 20,
    reasoningOutputTokens: 1,
  });
  stop();
  const file = [instructions(), prompt, record(2000, 300, 250, 20)].join("\n");
  // Codex gives no response id here: equal tokens tell it is the same one.
  expect(JSON.stringify(reported.mock.calls[0]?.[1].tokens)).toBe(
    JSON.stringify(rolloutUsage("t", file, [], sol)?.observations[0]?.tokens),
  );
});

it("titles a thread by its event's content when the turn has no Request line", () => {
  const exact = message(
    1,
    "user",
    `<context>\n{"channel_id":"chan","session_scope":"thread","session_thread":"${root}"}\n</context>\n<buzz-event>\n{"id":"e","pubkey":"a","kind":9,"content":"fix the \\u003ctests\\u003e\\nand lint"}\n</buzz-event>`,
  );
  const file = [
    line(0, "session_meta", { id: "t" }),
    instructions(),
    exact,
  ].join("\n");
  expect(rolloutUsage("t", file, [], sol)?.title).toBe("fix the <tests>");
});

it("keeps only threads Buzz started for this agent", () => {
  const work = record(1000, 1, 0, 1);
  for (const header of ["", "[Buzz turn context abc, part 1 of 2]\n"]) {
    const context = message(
      0,
      "developer",
      `<buzz.instructions>${header}You are Sol (pubkey ${agent}).\n</buzz.instructions>`,
    );
    expect(
      rolloutUsage("t", [context, prompt, work].join("\n"), [], sol),
    ).toBeDefined();
  }
  // A teammate's thread names the agent only in its team section.
  expect(
    rolloutUsage(
      "t",
      [instructions(other, agent), prompt, work].join("\n"),
      [],
      sol,
    ),
  ).toBeUndefined();
  // The person's own Codex thread has no Buzz context.
  expect(
    rolloutUsage(
      "t",
      [instructions(), message(1, "user", "hi"), work].join("\n"),
      [],
      sol,
    ),
  ).toBeUndefined();
  // Each community's threads are its membership's; one from before agents
  // joined several communities is its home's.
  const there = { key: `${agent}@other.example`, pubkey: agent };
  const scoped = [
    instructions(),
    message(
      1,
      "user",
      `<context>\n{"agent":"${there.key}","channel_id":"chan"}\n</context>\nRequest: "hi"`,
    ),
    work,
  ].join("\n");
  const unscoped = [instructions(), prompt, work].join("\n");
  expect(rolloutUsage("t", scoped, [], there)?.channelId).toBe("chan");
  expect(rolloutUsage("t", scoped, [], sol)).toBeUndefined();
  expect(rolloutUsage("t", unscoped, [], sol)?.channelId).toBe("chan");
  expect(rolloutUsage("t", unscoped, [], there)).toBeUndefined();
});

let home: string | undefined;
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

it("finds the agent's threads by name, reads their rollouts, and later only those Codex updated", async () => {
  home = mkdtempSync(join(tmpdir(), "codex-usage-"));
  const rollout = (
    name: string,
    who: string,
    content = [
      instructions(who),
      model(2, "gpt-6.1-sol"),
      prompt,
      record(1000, 4, 0, 2),
    ].join("\n"),
  ) => {
    const path = join(home ?? "", `${name}.jsonl`);
    writeFileSync(path, content);
    return path;
  };
  const updatedAt = (hour + 1000) / 1000;
  const threads = [
    {
      id: "mine",
      name: "Buzz #dev · Sol · buzz:1",
      path: rollout("mine", agent),
      updatedAt,
    },
    // Another agent named Sol, in another build.
    {
      id: "theirs",
      name: "Buzz #dev · Sol",
      path: rollout("theirs", other),
      updatedAt,
    },
    {
      id: "gone",
      name: "Buzz #dev · Sol",
      path: join(home, "gone.jsonl"),
      updatedAt,
    },
    {
      id: "old",
      name: "Buzz #old · Sol",
      path: rollout("old", agent),
      updatedAt: updatedAt - 86_400,
    },
    {
      id: "unrelated",
      name: "Fix the build",
      path: rollout("unrelated", agent),
      updatedAt,
    },
    // Subagents the thread spawned, unnamed, and one of theirs.
    {
      id: "review",
      parentThreadId: "mine",
      name: "",
      path: rollout("review", agent, subagent),
      updatedAt,
    },
    {
      id: "nested",
      parentThreadId: "review",
      name: "",
      path: rollout("nested", agent, subagent),
      updatedAt,
    },
  ];
  const searches: unknown[] = [];
  let scans = 0;
  const spawn = processes((params) => {
    // As Codex does, list only the default provider's threads, here none,
    // unless asked for every provider's.
    const every =
      Array.isArray(params.modelProviders) && !params.modelProviders.length;
    if (!every) return { data: [], nextCursor: null };
    searches.push(params.searchTerm ?? params.parentThreadId);
    // Answered from Codex's thread database, not a scan of every rollout.
    if (params.useStateDbOnly !== true) scans += 1;
    // One thread a page.
    const start = Number(params.cursor ?? 0);
    const found = threads.filter((thread) =>
      params.parentThreadId
        ? thread.parentThreadId === params.parentThreadId
        : thread.name.includes(String(params.searchTerm)),
    );
    return {
      data: found.slice(start, start + 1),
      nextCursor: start + 1 < found.length ? String(start + 1) : null,
    };
  });
  const reads: string[] = [];
  const host = {
    spawn,
    readFile: async (path: string) => {
      reads.push(basename(path));
      return new Uint8Array(await readFile(path));
    },
  };
  const read = () =>
    readUsage(
      host,
      { ...sol, name: "Sol" },
      hour - HOUR,
      new AbortController().signal,
    );
  const sessions = await read();
  expect(sessions.map((session) => session.id)).toEqual(["mine"]);
  expect(scans).toBe(0);
  // The thread's own response, and one from each of its subagents.
  expect(
    sessions[0]?.observations.map((entry) => [entry.model, entry.tokens]),
  ).toEqual([
    ["gpt-6.1-sol", { input: 4, output: 2, cacheRead: 0, cacheWrite: 0 }],
    ["gpt-6-luna", { input: 10, output: 2, cacheRead: 10, cacheWrite: 0 }],
    ["gpt-6-luna", { input: 10, output: 2, cacheRead: 10, cacheWrite: 0 }],
  ]);
  // Each name match in the period, and each subagent, is asked for its own.
  expect(searches.sort()).toEqual(
    [
      "· Sol",
      "· Sol",
      "· Sol",
      "· Sol",
      "gone",
      "mine",
      "nested",
      "review",
      "theirs",
    ].sort(),
  );
  expect(reads.sort()).toEqual(
    ["gone", "mine", "nested", "review", "theirs"].map(
      (name) => `${name}.jsonl`,
    ),
  );

  // Again: only the thread whose subagent Codex updated is read, and the one
  // whose rollout was gone.
  reads.length = 0;
  const review = threads.find((thread) => thread.id === "review");
  if (review) review.updatedAt += 60;
  expect((await read()).map((session) => session.id)).toEqual(["mine"]);
  expect(reads.sort()).toEqual(
    ["gone", "mine", "nested", "review"].map((name) => `${name}.jsonl`),
  );
  reads.length = 0;
  await read();
  expect(reads).toEqual(["gone.jsonl"]);
});

it("remembers settled threads across restarts in the usage cache", async () => {
  const base = mkdtempSync(join(tmpdir(), "codex-usage-"));
  home = base;
  const path = join(base, "mine.jsonl");
  writeFileSync(
    path,
    [
      instructions(),
      model(2, "gpt-6.1-sol"),
      prompt,
      record(1000, 4, 0, 2),
    ].join("\n"),
  );
  const thread = {
    id: "mine",
    name: "Buzz #dev · Sol",
    path,
    updatedAt: (hour + 1000) / 1000,
  };
  const spawn = processes((params) => {
    const every =
      Array.isArray(params.modelProviders) && !params.modelProviders.length;
    const found =
      every &&
      !params.parentThreadId &&
      thread.name.includes(String(params.searchTerm));
    return { data: found ? [thread] : [], nextCursor: null };
  });
  const saved = new Map<string, { stamp: string; value: unknown }>();
  const usage = {
    load: async <T>(_harness: string, prefix: string) =>
      new Map(
        [...saved]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, entry]) => [key, entry as { stamp: string; value: T }]),
      ),
    save: (_harness: string, key: string, stamp: string, value: unknown) => {
      saved.set(key, { stamp, value });
    },
  };
  const run = async (reads: string[]) => {
    vi.resetModules();
    const fresh = await import("./usage");
    return fresh.readUsage(
      {
        spawn,
        usage,
        readFile: async (file: string) => {
          reads.push(basename(file));
          return new Uint8Array(await readFile(file));
        },
      },
      { ...sol, name: "Sol" },
      hour - HOUR,
      new AbortController().signal,
    );
  };
  const first: string[] = [];
  expect((await run(first)).map((session) => session.id)).toEqual(["mine"]);
  expect(first).toEqual(["mine.jsonl"]);
  const second: string[] = [];
  const sessions = await run(second);
  expect(second).toEqual([]);
  expect(sessions[0]?.observations).toHaveLength(1);
});

it("upgrades a settled cached thread missing prompt once, and preserves cached subagent usage when a child rollout is gone across restart", async () => {
  const base = mkdtempSync(join(tmpdir(), "codex-usage-"));
  home = base;
  const promptOnlyRecord = (
    ms: number,
    input: number,
    cached: number,
    output: number,
  ) =>
    JSON.stringify({
      timestamp: new Date(hour + ms).toISOString(),
      type: "token_usage_record",
      payload: {
        usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: output,
        },
      },
    });
  const presentPath = join(base, "present.jsonl");
  writeFileSync(
    presentPath,
    [
      instructions(),
      model(2, "gpt-6.1-sol"),
      prompt,
      promptOnlyRecord(1000, 100, 80, 10),
    ].join("\n"),
  );
  const parentPath = join(base, "parent.jsonl");
  writeFileSync(
    parentPath,
    [
      instructions(),
      model(2, "gpt-6.1-sol"),
      prompt,
      promptOnlyRecord(1000, 100, 80, 10),
    ].join("\n"),
  );
  const outputOnlyPath = join(base, "output-only.jsonl");
  const outputOnlyText = [
    instructions(),
    model(2, "gpt-6.1-sol"),
    prompt,
    JSON.stringify({
      timestamp: new Date(hour + 1000).toISOString(),
      type: "token_usage_record",
      payload: { usage: { output_tokens: 10 } },
    }),
  ].join("\n");
  writeFileSync(outputOnlyPath, outputOnlyText);
  const updatedAt = (hour + 1000) / 1000;
  const presentThread = {
    id: "present",
    name: "Buzz #dev · Sol",
    path: presentPath,
    updatedAt,
  };
  const parentThread = {
    id: "parent",
    name: "Buzz #dev · Sol",
    path: parentPath,
    updatedAt,
  };
  const goneChild = {
    id: "child",
    name: "Buzz #dev · Sol",
    path: join(base, "gone-child.jsonl"),
    updatedAt,
  };
  const outputOnlyThread = {
    id: "output-only",
    name: "Buzz #dev · Sol",
    path: outputOnlyPath,
    updatedAt,
  };
  const stampOf = (
    threads: readonly { id: string; path: string; updatedAt: number }[],
  ) =>
    JSON.stringify(
      threads.map(({ id, path, updatedAt: at }) => [id, path, at]),
    );
  const presentStamp = stampOf([presentThread]);
  const parentStamp = stampOf([parentThread, goneChild]);
  const outputOnlyStamp = stampOf([outputOnlyThread]);
  const prefix = `${sol.key}/`;
  const parentCachedSession = {
    id: "parent",
    revision: "legacy-parent",
    channelId: "c",
    root: "e".repeat(64),
    title: "@Sol check the build",
    startedAt: hour + 1,
    lastAt: hour + 2000,
    gaps: [],
    observations: [
      {
        at: hour + 1000,
        model: "gpt-6.1-sol",
        tokens: { output: 10, cacheRead: 80 },
      },
      {
        at: hour + 2000,
        model: "gpt-6-luna",
        tokens: { input: 10, output: 2, cacheRead: 10, cacheWrite: 0 },
      },
    ],
  };
  const outputOnlyUsage = rolloutUsage("output-only", outputOnlyText, [], sol);
  if (!outputOnlyUsage) throw new Error("expected output-only usage");
  const outputOnlySession = await withRevision(outputOnlyUsage);
  const saved = new Map<string, { stamp: string; value: unknown }>([
    [
      `${prefix}present`,
      {
        stamp: presentStamp,
        value: {
          ...parentCachedSession,
          id: "present",
          revision: "legacy-present",
          lastAt: hour + 1000,
          observations: [parentCachedSession.observations[0]],
        },
      },
    ],
    [`${prefix}parent`, { stamp: parentStamp, value: parentCachedSession }],
    [
      `${prefix}output-only`,
      { stamp: outputOnlyStamp, value: outputOnlySession },
    ],
  ]);
  const usage = {
    load: async <T>(_harness: string, keyPrefix: string) =>
      new Map(
        [...saved]
          .filter(([key]) => key.startsWith(keyPrefix))
          .map(([key, entry]) => [key, entry as { stamp: string; value: T }]),
      ),
    save: vi.fn(
      (_harness: string, key: string, stamp: string, value: unknown) => {
        saved.set(key, { stamp, value });
      },
    ),
  };
  const spawn = processes((params) => {
    if (params.parentThreadId === "parent")
      return { data: [goneChild], nextCursor: null };
    if (params.parentThreadId) return { data: [], nextCursor: null };
    const every =
      Array.isArray(params.modelProviders) && !params.modelProviders.length;
    return {
      data: every ? [presentThread, parentThread, outputOnlyThread] : [],
      nextCursor: null,
    };
  });
  const run = async (reads: string[]) => {
    vi.resetModules();
    const fresh = await import("./usage");
    return fresh.readUsage(
      {
        spawn,
        usage,
        readFile: async (file: string) => {
          reads.push(basename(file));
          return new Uint8Array(await readFile(file));
        },
      },
      { ...sol, name: "Sol" },
      hour - HOUR,
      new AbortController().signal,
    );
  };

  const firstReads: string[] = [];
  const first = await run(firstReads);
  // Present upgrades to include prompt and saves once under the same stamp.
  expect(
    first.find((session) => session.id === "present")?.observations,
  ).toEqual([
    {
      at: hour + 1000,
      model: "gpt-6.1-sol",
      tokens: { prompt: 100, output: 10, cacheRead: 80 },
    },
  ]);
  // Missing subagent rollout keeps both saved observations, surfaces the gap,
  // and leaves the complete cache entry untouched.
  const parentFirst = first.find((session) => session.id === "parent");
  expect(parentFirst?.observations).toEqual(parentCachedSession.observations);
  expect(parentFirst?.gaps).toEqual(["A subagent’s rollout is gone"]);
  expect(saved.get(`${prefix}parent`)?.value).toEqual(parentCachedSession);
  // Only `present` was saved: `parent` kept its complete cache entry and
  // `output-only` did not rewrite an identical snapshot.
  expect(usage.save).toHaveBeenCalledTimes(1);
  expect(usage.save).toHaveBeenCalledWith(
    "codex",
    `${prefix}present`,
    presentStamp,
    expect.objectContaining({ id: "present" }),
  );

  // After restart, upgraded `present` is not reread, and `parent` still keeps
  // both cached observations and surfaces the missing-subagent gap without
  // overwriting the cache.
  usage.save.mockClear();
  const secondReads: string[] = [];
  const second = await run(secondReads);
  expect(secondReads).not.toContain("present.jsonl");
  const parentSecond = second.find((session) => session.id === "parent");
  expect(parentSecond?.observations).toEqual(parentCachedSession.observations);
  expect(parentSecond?.gaps).toEqual(["A subagent’s rollout is gone"]);
  expect(saved.get(`${prefix}parent`)?.value).toEqual(parentCachedSession);
  expect(usage.save).not.toHaveBeenCalled();
});

it("reads a growing rollout on from where it stopped, and whole again once rewritten", async () => {
  home = mkdtempSync(join(tmpdir(), "codex-usage-"));
  const path = join(home, "mine.jsonl");
  const thread = {
    id: "mine",
    name: "Buzz #dev · Sol",
    path,
    updatedAt: Date.now() / 1000,
  };
  const spawn = processes((params) => ({
    data: params.parentThreadId ? [] : [thread],
    nextCursor: null,
  }));
  const whole: string[] = [];
  const host = {
    spawn,
    readFile: async (file: string) => {
      whole.push(basename(file));
      return new Uint8Array(await readFile(file));
    },
    readFilePage: async (
      file: string,
      start: number,
      end: number,
      prefix?: string,
    ) => {
      const contents = await readFile(file);
      const hash = createHash("sha256").update(contents.subarray(0, start));
      if (hash.copy().digest("hex") !== prefix)
        throw new Error("Transcript prefix changed");
      const bytes = contents.subarray(start, end);
      return {
        bytes,
        size: contents.length,
        prefixSha256: hash
          .update(bytes.subarray(0, bytes.lastIndexOf(10) + 1))
          .digest("hex"),
      };
    },
  };
  // Each write moves the thread's update time, as Codex reports a change.
  const write = (change: () => void) => {
    change();
    thread.updatedAt += 60;
  };
  const read = async (fileHost: Parameters<typeof readUsage>[0] = host) => {
    const [session] = await readUsage(
      fileHost,
      { ...sol, name: "Sol" },
      hour - HOUR,
      new AbortController().signal,
    );
    const expected = rolloutUsage(
      "mine",
      await readFile(path, "utf8"),
      [],
      sol,
    );
    // The same as a read of the whole file, revision included.
    expect(session).toEqual(expected && (await withRevision(expected)));
    return session;
  };
  write(() =>
    writeFileSync(
      path,
      [
        instructions(),
        model(2, "gpt-6.1-sol"),
        prompt,
        record(1000, 4, 0, 2),
        '{"partial',
      ].join("\n"),
    ),
  );
  await read();
  // Its partial line finished, a response under the model already set, a
  // model change, a line that is not JSON, and a partial line again.
  write(() =>
    appendFileSync(
      path,
      `":1}\n${record(2000, 5, 0, 1)}\n${model(3000, "gpt-6-luna")}\n${record(4000, 9, 3, 1)}\n{oops\n${record(5000, 1, 0, 1).slice(0, 20)}`,
    ),
  );
  const grown = await read();
  expect(whole).toEqual(["mine.jsonl"]);
  expect(grown?.observations.map((entry) => entry.model)).toEqual([
    "gpt-6.1-sol",
    "gpt-6.1-sol",
    "gpt-6-luna",
  ]);
  expect(grown?.gaps).toEqual(["1 rollout line unreadable"]);
  expect(await read()).toBe(grown);
  // Rewritten: read whole.
  write(() =>
    writeFileSync(
      path,
      [instructions(), prompt, record(1000, 7, 0, 7)].join("\n"),
    ),
  );
  expect((await read())?.observations).toHaveLength(1);
  expect(whole).toEqual(["mine.jsonl", "mine.jsonl"]);

  const pad = `${JSON.stringify({ text: "x".repeat(8192) })}\n`;
  const middle = record(2000, 6, 0, 2);
  const history = `${instructions()}\n${prompt}\n${pad}${middle}\n${pad}`;
  write(() => writeFileSync(path, history));
  await read();
  const beforeRewrite = whole.length;
  write(() =>
    writeFileSync(path, history.replace(middle, record(2000, 6, 0, 8))),
  );
  expect((await read())?.observations[0]?.tokens.output).toBe(8);
  expect(whole).toHaveLength(beforeRewrite + 1);

  write(() => appendFileSync(path, `${record(3000, 9, 0, 7)}\n`));
  expect(
    (await read({ spawn, readFile: host.readFile }))?.observations,
  ).toHaveLength(2);
  expect(whole).toHaveLength(beforeRewrite + 2);
});

it("counts records across pages of a large rollout, including a split UTF-8 model name, and rescans when changed", async () => {
  const size = 51 << 20;
  const thread = { id: "large", path: "/large.jsonl", updatedAt: hour / 1000 };
  const spawn = processes(({ parentThreadId }) => ({
    data: parentThreadId ? [] : [thread],
    nextCursor: null,
  }));
  const encoder = new TextEncoder();
  let file = new Uint8Array(size).fill(32);
  let fileId = "large";
  // Leave one long record spanning the first page, split inside the name.
  const turn = encoder.encode(model(2, "🌐"));
  file.set(
    encoder.encode(
      [instructions(), prompt, record(1, 12, 0, 1), ""].join("\n"),
    ),
  );
  file.set(turn, (4 << 20) - turn.indexOf(0xf0) - 1);
  for (let i = 6; i < 51; i++) file[i << 20] = 10;
  const tail = encoder.encode(`\n${record(3, 8, 0, 2)}`);
  file.set(tail, size - tail.length);
  let mtimeMs = 100;
  let wholeReads = 0;
  const pageRanges: [number, number][] = [];
  const host = {
    spawn,
    readFile: async (path: string) => {
      wholeReads += 1;
      throw new Error(`${path} is larger than 50 MB`);
    },
    stat: async () => ({
      fileId,
      size: file.length,
      mtimeMs,
      ctimeMs: mtimeMs,
    }),
    readFilePage: async (_path: string, start: number, end: number) => {
      if (end - start > 32 << 20) throw new Error("A page is at most 32 MiB");
      pageRanges.push([start, end]);
      return { bytes: file.subarray(start, end), size: file.length };
    },
  };
  const read = () =>
    readUsage(
      host,
      { ...sol, name: "Sol" },
      hour - HOUR,
      new AbortController().signal,
    );
  const [first] = await read();
  expect(first?.gaps).toEqual([]);
  expect(
    first?.observations.map(({ model, tokens }) => [model, tokens.input]),
  ).toEqual([
    ["codex", 12],
    ["🌐", 8],
  ]);
  expect(wholeReads).toBe(1);
  expect(pageRanges[0]?.[0]).toBe(0);

  // Refreshing an unchanged file reuses the snapshot without reading pages or readFile.
  pageRanges.length = 0;
  thread.updatedAt += 60;
  const [again] = await read();
  expect(again).toBe(first);
  expect(wholeReads).toBe(1);
  expect(pageRanges).toEqual([]);

  // Appending rescans from byte 0 without hitting readFile again.
  const appended = encoder.encode(`\n${record(4, 15, 0, 3)}\n`);
  const grown = new Uint8Array(file.length + appended.length);
  grown.set(file);
  grown.set(appended, file.length);
  file = grown;
  mtimeMs += 1000;
  pageRanges.length = 0;
  thread.updatedAt += 60;
  const [continued] = await read();
  expect(continued?.gaps).toEqual([]);
  expect(
    continued?.observations.map(({ model, tokens }) => [model, tokens.input]),
  ).toEqual([
    ["codex", 12],
    ["🌐", 8],
    ["🌐", 15],
  ]);
  expect(wholeReads).toBe(1);
  expect(pageRanges[0]?.[0]).toBe(0);
  expect(pageRanges.at(-1)?.[1]).toBe(file.length);

  // A same-inode, same-size rewrite invalidates the cached snapshot via timestamps.
  const rewrittenSameSize = new Uint8Array(file.length).fill(32);
  rewrittenSameSize.set(
    encoder.encode(
      [instructions(), prompt, record(5, 19, 0, 4), ""].join("\n"),
    ),
  );
  for (let i = 1; i < 51; i++) rewrittenSameSize[i << 20] = 10;
  file = rewrittenSameSize;
  mtimeMs += 1000;
  pageRanges.length = 0;
  thread.updatedAt += 60;
  const [sameSize] = await read();
  expect(sameSize?.observations.map(({ tokens }) => tokens.input)).toEqual([
    19,
  ]);
  expect(pageRanges[0]?.[0]).toBe(0);

  // Rewriting a middle record to the same width while leaving the opening and closing
  // 4 KiB windows and fileId intact, then appending, matches a cold read on every refresh.
  const midOffset = 25 << 20;
  const midInitial = encoder.encode(`\n${record(6, 1200, 0, 5)}\n`);
  const midUpdated = encoder.encode(`\n${record(6, 9900, 0, 5)}\n`);
  expect(midUpdated.length).toBe(midInitial.length);
  const withMiddle = new Uint8Array(file.length);
  withMiddle.set(file);
  withMiddle.set(midInitial, midOffset);
  const closing = encoder.encode(`\n${record(7, 2000, 0, 6)}\n`);
  withMiddle.set(closing, withMiddle.length - closing.length);
  file = withMiddle;
  mtimeMs += 1000;
  thread.updatedAt += 60;
  const [beforeMiddleRewrite] = await read();
  expect(
    beforeMiddleRewrite?.observations.map(({ tokens }) => tokens.input),
  ).toEqual([19, 1200, 2000]);

  const appendOne = encoder.encode(`${record(8, 3000, 0, 7)}\n`);
  const middleRewritten = new Uint8Array(file.length + appendOne.length);
  middleRewritten.set(file);
  middleRewritten.set(midUpdated, midOffset);
  middleRewritten.set(appendOne, file.length);
  file = middleRewritten;
  mtimeMs += 1000;
  pageRanges.length = 0;
  thread.updatedAt += 60;
  const [afterMiddleRewrite] = await read();
  const coldRead = async () => {
    const coldSpawn = processes(({ parentThreadId }) => ({
      data: parentThreadId ? [] : [{ ...thread }],
      nextCursor: null,
    }));
    const [cold] = await readUsage(
      { ...host, spawn: coldSpawn },
      { ...sol, name: "Sol" },
      hour - HOUR,
      new AbortController().signal,
    );
    return cold?.observations.map(({ tokens }) => tokens.input);
  };
  expect(
    afterMiddleRewrite?.observations.map(({ tokens }) => tokens.input),
  ).toEqual([19, 9900, 2000, 3000]);
  expect(
    afterMiddleRewrite?.observations.map(({ tokens }) => tokens.input),
  ).toEqual(await coldRead());
  expect(pageRanges[0]?.[0]).toBe(0);

  const appendTwo = encoder.encode(`${record(9, 4000, 0, 8)}\n`);
  const secondRefreshFile = new Uint8Array(file.length + appendTwo.length);
  secondRefreshFile.set(file);
  secondRefreshFile.set(appendTwo, file.length);
  file = secondRefreshFile;
  mtimeMs += 1000;
  pageRanges.length = 0;
  thread.updatedAt += 60;
  const [secondRefresh] = await read();
  expect(secondRefresh?.observations.map(({ tokens }) => tokens.input)).toEqual(
    [19, 9900, 2000, 3000, 4000],
  );
  expect(secondRefresh?.observations.map(({ tokens }) => tokens.input)).toEqual(
    await coldRead(),
  );
  expect(pageRanges[0]?.[0]).toBe(0);

  // Replacing the file with the same size and timestamps resets the paged snapshot via fileId alone.
  const replacement = new Uint8Array(file.length).fill(32);
  replacement.set(
    encoder.encode(
      [instructions(), prompt, record(10, 21, 0, 9), ""].join("\n"),
    ),
  );
  for (let i = 1; i < 51; i++) replacement[i << 20] = 10;
  file = replacement;
  fileId = "large-v2";
  pageRanges.length = 0;
  thread.updatedAt += 60;
  const [replaced] = await read();
  expect(
    replaced?.observations.map(({ model, tokens }) => [model, tokens.input]),
  ).toEqual([["codex", 21]]);
  expect(pageRanges[0]?.[0]).toBe(0);
});

it("switches between warm and paged checkpoints across 50 MiB, preserving unrelated errors", async () => {
  const limit = 50 << 20;
  const encoder = new TextEncoder();
  let file = encoder.encode(
    [instructions(), prompt, record(1000, 4, 0, 1), record(2000, 5, 0, 1)].join(
      "\n",
    ),
  );
  const thread = {
    id: "crossing",
    path: "/crossing.jsonl",
    updatedAt: hour / 1000,
  };
  const spawn = processes(({ parentThreadId }) => ({
    data: parentThreadId ? [] : [thread],
    nextCursor: null,
  }));
  let wholeReads = 0;
  let statCalls = 0;
  let unverifiedPages = 0;
  let readError: Error | undefined;
  let statError: Error | undefined;
  const host = {
    spawn,
    readFile: async (path: string) => {
      wholeReads += 1;
      if (readError) throw readError;
      if (file.length > limit) throw new Error(`${path} is larger than 50 MB`);
      return file;
    },
    stat: async () => {
      statCalls += 1;
      if (statError) throw statError;
      return { fileId: "crossing", size: file.length, mtimeMs: 0, ctimeMs: 0 };
    },
    readFilePage: async (
      _path: string,
      start: number,
      end: number,
      prefix?: string,
    ) => {
      if (prefix !== undefined) {
        if (start > file.length || file.length > limit)
          throw new Error("Transcript size changed");
        const hash = createHash("sha256").update(file.subarray(0, start));
        if (hash.copy().digest("hex") !== prefix)
          throw new Error("Transcript prefix changed");
        const bytes = file.subarray(start, end);
        return {
          bytes,
          size: file.length,
          prefixSha256: hash
            .update(bytes.subarray(0, bytes.lastIndexOf(10) + 1))
            .digest("hex"),
        };
      }
      unverifiedPages += 1;
      return { bytes: file.subarray(start, end), size: file.length };
    },
  };
  const read = () =>
    readUsage(
      host,
      { ...sol, name: "Sol" },
      hour - HOUR,
      new AbortController().signal,
    );
  const [initial] = await read();
  expect(initial?.observations.map(({ tokens }) => tokens.input)).toEqual([
    4, 5,
  ]);
  expect(wholeReads).toBe(1);

  // Small append stays on the verified incremental path without a whole read.
  const smallAppend = encoder.encode(`\n${record(3000, 6, 0, 1)}\n`);
  const grownSmall = new Uint8Array(file.length + smallAppend.length);
  grownSmall.set(file);
  grownSmall.set(smallAppend, file.length);
  file = grownSmall;
  thread.updatedAt += 60;
  const [incremental] = await read();
  expect(incremental?.observations.map(({ tokens }) => tokens.input)).toEqual([
    4, 5, 6,
  ]);
  expect(wholeReads).toBe(1);

  // Crossing 50 MiB from the live warm checkpoint falls back to pages and counts an unterminated final record once.
  const oversized = new Uint8Array(51 << 20).fill(32);
  oversized.set(file);
  for (let i = 1; i < 51; i++) oversized[i << 20] = 10;
  const tail = encoder.encode(`\n${record(4000, 9, 0, 2)}`);
  oversized.set(tail, oversized.length - tail.length);
  file = oversized;
  thread.updatedAt += 60;
  const [crossed] = await read();
  expect(crossed?.gaps).toEqual([]);
  expect(crossed?.observations.map(({ tokens }) => tokens.input)).toEqual([
    4, 5, 6, 9,
  ]);
  const wholeAfterCross = wholeReads;
  const pagesAfterCross = unverifiedPages;
  thread.updatedAt += 60;
  const [refreshed] = await read();
  expect(refreshed).toBe(crossed);
  expect(wholeReads).toBe(wholeAfterCross);
  expect(unverifiedPages).toBe(pagesAfterCross);

  // Unrelated stat errors on a paged checkpoint propagate and clear the checkpoint.
  statError = new Error("Could not stat /crossing.jsonl: Permission denied");
  thread.updatedAt += 60;
  await expect(read()).rejects.toThrow("Permission denied");
  statError = undefined;

  // Rewriting back below 50 MiB returns to the verified whole/incremental path.
  thread.updatedAt += 60;
  await read();
  file = encoder.encode(
    [instructions(), prompt, record(5000, 11, 0, 1)].join("\n"),
  );
  const wholeBeforeShrink = wholeReads;
  thread.updatedAt += 60;
  const [shrunk] = await read();
  expect(shrunk?.observations.map(({ tokens }) => tokens.input)).toEqual([11]);
  expect(wholeReads).toBe(wholeBeforeShrink + 1);

  // Unrelated readFile errors propagate without falling back to unverified pages.
  file = encoder.encode("rewritten\n");
  const statBeforeReadError = statCalls;
  const pagesBeforeReadError = unverifiedPages;
  readError = new Error("Could not read /crossing.jsonl: Permission denied");
  thread.updatedAt += 60;
  await expect(read()).rejects.toThrow("Permission denied");
  expect(statCalls).toBe(statBeforeReadError);
  expect(unverifiedPages).toBe(pagesBeforeReadError);
  readError = undefined;
});

it("does not cache a partial oversized rollout or combine pages from different files", async () => {
  const size = 51 << 20;
  const thread = {
    id: "growing",
    path: "/growing.jsonl",
    updatedAt: hour / 1000,
  };
  const spawn = processes(({ parentThreadId }) => ({
    data: parentThreadId ? [] : [thread],
    nextCursor: null,
  }));
  const encoder = new TextEncoder();
  const build = (tokens: number) => {
    const buf = new Uint8Array(size).fill(32);
    buf.set(
      encoder.encode(
        [instructions(), prompt, record(1, 12, 0, 1), ""].join("\n"),
      ),
    );
    for (let i = 1; i < 51; i++) buf[i << 20] = 10;
    const tail = encoder.encode(`\n${record(2, tokens, 0, 2)}\n`);
    buf.set(tail, size - tail.length);
    return buf;
  };
  const original = build(8);
  const replacement = build(80);
  let fileId = "original";
  let mtimeMs = 100;
  let failure = "abort";
  const controller = new AbortController();
  const host = {
    spawn,
    readFile: async (path: string) => {
      throw new Error(`${path} is larger than 50 MB`);
    },
    stat: async () => ({ fileId, size, mtimeMs, ctimeMs: mtimeMs }),
    readFilePage: async (_path: string, start: number, end: number) => {
      if (end - start > 32 << 20) throw new Error("A page is at most 32 MiB");
      if (!start) {
        if (failure === "abort") controller.abort();
        return { bytes: original.subarray(start, end), size };
      }
      if (failure === "short")
        return { bytes: original.subarray(start, end - 1), size };
      if (failure === "replace") {
        fileId = "replacement";
        return { bytes: replacement.subarray(start, end), size };
      }
      if (failure === "rewrite") {
        mtimeMs += 1000;
        return { bytes: replacement.subarray(start, end), size };
      }
      return { bytes: original.subarray(start, end), size };
    },
  };
  const read = (signal = new AbortController().signal) =>
    readUsage(host, { ...sol, name: "Sol" }, hour - HOUR, signal);
  await expect(read(controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  failure = "short";
  await expect(read()).rejects.toThrow(/shrank/);
  failure = "replace";
  await expect(read()).rejects.toThrow(/changed/);
  failure = "rewrite";
  await expect(read()).rejects.toThrow(/changed/);
  failure = "";
  const [session] = await read();
  expect(session?.observations.map(({ tokens }) => tokens.input)).toEqual([
    12, 8,
  ]);
});

it("skips a single JSONL line over 50 MiB as unreadable while keeping later records", async () => {
  const encoder = new TextEncoder();
  const header = encoder.encode(
    [instructions(), prompt, record(1, 12, 0, 1), ""].join("\n"),
  );
  const oversizedRecord = encoder.encode(record(2, 99, 0, 2));
  const trailer = encoder.encode(`\n${record(3, 17, 0, 3)}\n`);
  const hugeLineBytes = (50 << 20) + 1024;
  const file = new Uint8Array(header.length + hugeLineBytes + trailer.length);
  file.set(header);
  file.fill(32, header.length, header.length + hugeLineBytes);
  file.set(oversizedRecord, header.length);
  file.set(trailer, header.length + hugeLineBytes);
  const thread = {
    id: "huge-line",
    path: "/huge-line.jsonl",
    updatedAt: hour / 1000,
  };
  const spawn = processes(({ parentThreadId }) => ({
    data: parentThreadId ? [] : [thread],
    nextCursor: null,
  }));
  const host = {
    spawn,
    readFile: async (path: string) => {
      throw new Error(`${path} is larger than 50 MB`);
    },
    stat: async () => ({
      fileId: "huge-line",
      size: file.length,
      mtimeMs: 100,
      ctimeMs: 100,
    }),
    readFilePage: async (_path: string, start: number, end: number) => ({
      bytes: file.subarray(start, end),
      size: file.length,
    }),
  };
  const [session] = await readUsage(
    host,
    { ...sol, name: "Sol" },
    hour - HOUR,
    new AbortController().signal,
  );
  expect(session?.gaps).toEqual(["1 rollout line unreadable"]);
  expect(session?.observations.map(({ tokens }) => tokens.input)).toEqual([
    12, 17,
  ]);
});

it("lists the agent's threads by update, stopping at the first page past the period", async () => {
  const day = 86_400;
  const recent = (hour + 1000) / 1000;
  // Newest update first, as Codex sorts them when asked.
  const threads = [
    { id: "now", updatedAt: recent },
    { id: "again", updatedAt: recent - 30 },
    { id: "yesterday", updatedAt: recent - day },
    { id: "week", updatedAt: recent - 7 * day },
  ].map((thread) => ({ ...thread, name: "Buzz #dev · Sol", path: null }));
  const asked: Record<string, unknown>[] = [];
  const spawn = processes((params) => {
    if (params.parentThreadId) return { data: [], nextCursor: null };
    asked.push(params);
    const start = Number(params.cursor ?? 0);
    return {
      data: threads.slice(start, start + 1),
      nextCursor: start + 1 < threads.length ? String(start + 1) : null,
    };
  });
  await readUsage(
    { spawn, readFile: async () => new Uint8Array() },
    { ...sol, name: "Sol" },
    hour - HOUR,
    new AbortController().signal,
  );
  // The third page ends before the period; the fourth is never asked for.
  expect(asked).toHaveLength(3);
  expect(asked[0]).toMatchObject({ sortKey: "updated_at" });
});

it("reads at most four rollouts at once, across agents and their subagents", async () => {
  const updatedAt = (hour + 1000) / 1000;
  const threads = [
    { who: agent, name: "Sol" },
    { who: other, name: "Ra" },
  ].flatMap(({ who, name }) => [
    {
      id: name,
      parentThreadId: undefined as string | undefined,
      name: `Buzz #dev · ${name}`,
      who,
      updatedAt,
    },
    ...[1, 2, 3].map((index) => ({
      id: `${name}-${index}`,
      parentThreadId: name,
      name: "",
      who,
      updatedAt,
    })),
  ]);
  const spawn = processes((params) => ({
    data: threads
      .filter((thread) =>
        params.parentThreadId
          ? thread.parentThreadId === params.parentThreadId
          : thread.name.includes(String(params.searchTerm)),
      )
      .map((thread) => ({ ...thread, path: `/${thread.id}.jsonl` })),
    nextCursor: null,
  }));
  let open = 0;
  let most = 0;
  const readFile = async (path: string) => {
    const thread = threads.find(({ id }) => path === `/${id}.jsonl`);
    open += 1;
    most = Math.max(most, open);
    await new Promise((resolve) => setTimeout(resolve));
    open -= 1;
    return new TextEncoder().encode(
      thread?.parentThreadId
        ? subagent
        : [instructions(thread?.who), prompt, record(1000, 4, 0, 2)].join("\n"),
    );
  };
  const found = await Promise.all(
    [
      { ...sol, name: "Sol" },
      { key: other, pubkey: other, name: "Ra" },
    ].map((who) =>
      readUsage(
        { spawn, readFile },
        who,
        hour - HOUR,
        new AbortController().signal,
      ),
    ),
  );
  expect(
    found.map((sessions) => sessions.map((session) => session.id)),
  ).toEqual([["Sol"], ["Ra"]]);
  expect(most).toBe(4);
});

/** `thread/list` as `list` answers it, from a fake app-server, and the
 * manifest's `read` for real. */
function processes(list: (params: Record<string, unknown>) => unknown) {
  return async (id: string, options: HostProcessOptions = {}) => {
    let exit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      exit = resolve;
    });
    if (id === "read") {
      const declared = manifest.host.processes.find(
        (process) => process.id === id,
      );
      if (!declared) throw new Error(`undeclared process ${id}`);
      const child = execFile(
        declared.program,
        [...(declared.args ?? []), ...(options.args ?? [])],
        { cwd: options.cwd, maxBuffer: 1 << 26 },
        (error) => exit(error ? Number(error.code) || 1 : 0),
      );
      child.stdout?.on("data", (data) => options.onStdout?.(String(data)));
      child.stderr?.on("data", (data) => options.onStderr?.(String(data)));
    } else if (id !== "app-server") throw new Error(`unexpected process ${id}`);
    return {
      write: async (text: string) => {
        const wire: Wire = JSON.parse(text);
        if (wire.id == null) return;
        const result =
          wire.method === "thread/list"
            ? list(wire.params as Record<string, unknown>)
            : {};
        options.onStdout?.(`${JSON.stringify({ id: wire.id, result })}\n`);
      },
      end: async () => exit(0),
      kill: async () => exit(1),
      exited,
    };
  };
}

it("keeps a rootless community wake as the usage origin before later channel work", () => {
  const wake = message(
    1,
    "user",
    `<context>\n${JSON.stringify({ agent, session_scope: "community" })}\n</context>\ncheck`,
  );
  const initial = [instructions(), wake, record(1000, 100, 0, 10)];
  const first = rolloutUsage("shared", initial.join("\n"), [], sol);
  expect(first?.observations).toHaveLength(1);
  expect(first?.channelId).toBeUndefined();
  const later = rolloutUsage(
    "shared",
    [...initial, prompt, record(2000, 100, 0, 10)].join("\n"),
    [],
    sol,
  );
  expect(later?.observations).toHaveLength(2);
  expect(later?.channelId).toBeUndefined();
  expect(later?.root).toBeUndefined();
});

/** A host at its process limit: only a start that makes room gets a Codex,
 * one with no threads. */
function full() {
  let options: HostProcessOptions | undefined;
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    exit = resolve;
  });
  const spawn = vi.fn(async (_: string, value?: HostProcessOptions) => {
    if (!value?.makeRoom) throw PROCESS_LIMIT;
    options = value;
    return {
      write: async (text: string) => {
        const { id, method }: Wire = JSON.parse(text);
        if (id == null) return;
        const result =
          method === "thread/list" ? { data: [], nextCursor: null } : {};
        options?.onStdout?.(`${JSON.stringify({ id, result })}\n`);
      },
      end: async () => exit(0),
      kill: async () => exit(1),
      exited,
    };
  });
  return { spawn, readFile: vi.fn() };
}

it("makes room at the process limit only while someone waits", async () => {
  const named = { ...sol, name: "Sol" };
  const signal = new AbortController().signal;
  const background = full();
  await expect(readUsage(background, named, 0, signal)).rejects.toBe(
    PROCESS_LIMIT,
  );
  expect(background.spawn.mock.calls[0]?.[1]).not.toHaveProperty("makeRoom");

  const waited = full();
  await expect(readUsage(waited, named, 0, signal, true)).resolves.toEqual([]);
});

it("stops one idle chat for reads that hit the limit together", async () => {
  // A full host, where a place comes free only when its process exits.
  const codex = processes(() => ({ data: [], nextCursor: null }));
  let free = 0;
  let stopped = 0;
  const spawn = async (id: string, options?: HostProcessOptions) => {
    if (!free) {
      if (!options?.makeRoom) throw PROCESS_LIMIT;
      stopped += 1;
      free += 1;
    }
    free -= 1;
    const process = await codex(id, options);
    void process.exited.then(() => {
      free += 1;
    });
    return process;
  };
  const signal = new AbortController().signal;
  const host = { spawn, readFile: vi.fn() };
  await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      readUsage(
        host,
        { ...sol, key: `${index}`.repeat(64), name: "Sol" },
        0,
        signal,
        true,
      ),
    ),
  );
  expect(stopped).toBe(1);
});
