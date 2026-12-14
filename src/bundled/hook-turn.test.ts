import { describe, expect, it } from "vitest";
import { claudeTurn, codexTurn, hookTurn } from "./hook-turn";

const host = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  return {
    stat: async () => ({ size: bytes.length }) as never,
    readFilePage: async (_: string, start: number, end: number) => ({
      bytes: bytes.subarray(start, end),
      size: bytes.length,
    }),
  };
};
const jsonl = (...records: unknown[]) =>
  `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
const turnOf = (text: string, session: string, parse: typeof codexTurn) =>
  hookTurn(
    host(text),
    { transcript_path: "/t.jsonl" },
    session,
    parse,
  ).turn?.();

describe("codexTurn", () => {
  const item = (payload: unknown) => ({ type: "response_item", payload });
  const rollout = jsonl(
    { type: "session_meta", payload: { id: "thread" } },
    { type: "event_msg", payload: { type: "task_started" } },
    item({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Old request" }],
    }),
    { type: "event_msg", payload: { type: "task_started" } },
    item({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Fix the bug" }],
    }),
    item({ type: "function_call", name: "shell", arguments: '{"cmd":"ls"}' }),
    item({ type: "function_call_output", output: "src" }),
    item({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "I'll fix it next." }],
    }),
  );

  it("reads the current turn of the session's rollout", async () => {
    expect(await turnOf(rollout, "thread", codexTurn)).toEqual([
      { role: "user", text: "Fix the bug" },
      {
        role: "tool_call",
        text: '{"name":"shell","input":"{\\"cmd\\":\\"ls\\"}"}',
      },
      { role: "tool_result", text: "src" },
      { role: "assistant", text: "I'll fix it next." },
    ]);
  });

  it("reads nothing from another thread's rollout", async () => {
    expect(await turnOf(rollout, "other", codexTurn)).toBeUndefined();
  });
});

describe("claudeTurn", () => {
  const record = (type: string, content: unknown, extra = {}) => ({
    type,
    sessionId: "s",
    message: { role: type, content },
    ...extra,
  });
  const transcript = jsonl(
    record("user", "Old request"),
    record("assistant", [{ type: "text", text: "Done." }]),
    record("user", [{ type: "text", text: "Ship it" }]),
    record("assistant", [
      { type: "thinking", thinking: "…" },
      { type: "tool_use", name: "Bash", input: { command: "make" } },
    ]),
    record("user", [
      { type: "tool_result", content: [{ type: "text", text: "ok" }] },
    ]),
    record("assistant", [{ type: "text", text: "Side" }], {
      isSidechain: true,
    }),
    record("assistant", [{ type: "text", text: "Building now." }]),
  );

  it("reads the turn from the latest prompt", async () => {
    expect(await turnOf(transcript, "s", claudeTurn)).toEqual([
      { role: "user", text: "Ship it" },
      { role: "tool_call", text: '{"name":"Bash","input":{"command":"make"}}' },
      { role: "tool_result", text: "ok" },
      { role: "assistant", text: "Building now." },
    ]);
  });

  it("reads nothing from another session's transcript", async () => {
    expect(await turnOf(transcript, "t", claudeTurn)).toBeUndefined();
  });
});

describe("hookTurn", () => {
  it("is absent without a transcript or file access", () => {
    expect(hookTurn(host(""), {}, "s", claudeTurn).turn).toBeUndefined();
    expect(
      hookTurn({}, { transcript_path: "/t" }, "s", claudeTurn).turn,
    ).toBeUndefined();
  });

  it("keeps the prompt and the latest entries within the bound", async () => {
    const lines = [
      { type: "user", sessionId: "s", message: { content: "Go" } },
    ];
    for (let i = 0; i < 150; i++)
      lines.push({
        type: "assistant",
        sessionId: "s",
        message: { content: `${i} ${"x".repeat(9000)}` },
      });
    const turn = (await turnOf(jsonl(...lines), "s", claudeTurn)) ?? [];
    expect(turn[0]).toEqual({ role: "user", text: "Go" });
    expect(turn.at(-1)?.text).toBe(`149 ${"x".repeat(9000)}`.slice(-8000));
    expect(
      new TextEncoder().encode(JSON.stringify(turn)).length,
    ).toBeLessThanOrEqual(50_000);
  });

  it("reads a long transcript's end, checking its header", async () => {
    const filler = {
      type: "event_msg",
      payload: { type: "token_count", pad: "y".repeat(1000) },
    };
    const text = jsonl(
      { type: "session_meta", payload: { id: "thread" } },
      ...Array.from({ length: 2500 }, () => filler),
      { type: "event_msg", payload: { type: "task_started" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Late" }],
        },
      },
    );
    expect(await turnOf(text, "thread", codexTurn)).toEqual([
      { role: "assistant", text: "Late" },
    ]);
    expect(await turnOf(text, "other", codexTurn)).toBeUndefined();
  });
});
