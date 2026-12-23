import { beforeAll, expect, it } from "vitest";
import type {
  Agent,
  SessionUsage,
  UsageObservation,
} from "../../features/agents/service";
import type { EventData } from "../../features/relay/events";
import { turnPrompt } from "../claude-code/prompt";
import { sessionUsage as gooseSessionUsage } from "../goose/usage";
import { estimateCost, loadPrices } from "./pricing";
import {
  dayCount,
  dayStart,
  lastDays,
  merge,
  modelName,
  since,
  stats,
} from "./stats";

beforeAll(loadPrices);

const HOUR = 3_600_000;
const now = new Date(2026, 9, 16, 15).getTime();
const today = dayStart(now);
const agent = (name: string) =>
  ({ pubkey: name.padEnd(64, "0"), name, type: "x/claude" }) as Agent;
const seen = (
  at: number,
  tokens: UsageObservation["tokens"],
  model = "claude-opus-5-5",
  usd?: number,
): UsageObservation => ({
  at,
  model,
  tokens,
  ...(usd === undefined ? {} : { cost: { usd, source: "estimated" } }),
});
const full = (input: number, more = {}) => ({
  input,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  ...more,
});
const session = (
  id: string,
  observations: UsageObservation[],
  more: Partial<SessionUsage> = {},
): SessionUsage => ({
  id,
  revision: id,
  gaps: [],
  startedAt: observations[0]?.at ?? today,
  lastAt: observations.at(-1)?.at ?? today,
  observations,
  ...more,
});

it("prices cache writes by how long they are kept, and dated snapshots", () => {
  // 1M of each at Opus 5.5: $4 in, $20 out, $0.20 read; writes 1.25× and 2×.
  expect(
    estimateCost("claude-opus-5-5", {
      input: 1e6,
      output: 1e6,
      cacheRead: 1e6,
      cacheWrite: 2e6,
      cacheWrite1h: 1e6,
    }),
  ).toEqual({ usd: expect.closeTo(4 + 20 + 0.2 + 5 + 8), partial: false });
  expect(estimateCost("claude-haiku-4-5-20251001", full(1e6))?.usd).toBeCloseTo(
    1,
  );
  expect(
    estimateCost("global.anthropic.claude-opus-5-5", full(1e6))?.usd,
  ).toBeCloseTo(4);
  // An unknown count is not priced as zero tokens.
  expect(estimateCost("claude-opus-5-5", { input: 1e6 })).toEqual({
    usd: expect.closeTo(4),
    partial: true,
  });
  // With no count known there is nothing to price, not $0.
  expect(estimateCost("claude-opus-5-5", {})).toEqual({ partial: true });
  expect(estimateCost("claude-opus-9-9", full(1e6))).toBeUndefined();
  expect(estimateCost("acme-1", full(1e6))).toBeUndefined();
});

it("prices a gateway's endpoint name at the model it names", () => {
  const glm = estimateCost("glm-5.3-flash", full(1e6))?.usd;
  expect(glm).toBeGreaterThan(0);
  // Dotted namespaces, a leading endpoint segment and dashed versions.
  expect(
    estimateCost("example_catalog.serving.gateway-glm-5-3-flash", full(1e6))
      ?.usd,
  ).toBe(glm);
  expect(estimateCost("gateway-gpt-6-luna", full(1e6))?.usd).toBe(
    estimateCost("gpt-6-luna", full(1e6))?.usd,
  );
  // No name of it is listed: unknown, not some other model's price.
  expect(estimateCost("example.serving.acme-7-1", full(1e6))).toBeUndefined();
  // An unknown prefix is part of the name, not a gateway's: an alias that
  // only ends with a listed model's name stays unpriced.
  for (const alias of [
    "azure-openai-gpt-6-luna",
    "custom-endpoint-gpt-6-luna",
    "example.serving.custom-glm-5-3-flash",
  ]) {
    expect(estimateCost(alias, full(1e6))).toBeUndefined();
  }
});

it("prices OpenAI models, at their long-prompt rates past 272K tokens", () => {
  // GPT-6.1 Sol: $2 in, $10 out, $0.10 read, $2.50 write per million.
  expect(
    estimateCost("gpt-6.1-sol", {
      input: 1e5,
      output: 1e5,
      cacheRead: 1e5,
      cacheWrite: 0,
    }),
  ).toEqual({ usd: expect.closeTo(0.2 + 1 + 0.01), partial: false });
  // A 300K prompt: 2× input and cache rates, 1.5× output, for the request.
  expect(
    estimateCost("gpt-6.1-sol", {
      input: 1e5,
      output: 1e6,
      cacheRead: 2e5,
      cacheWrite: 0,
    })?.usd,
  ).toBeCloseTo(0.4 + 15 + 0.04);
  // Codex's coding snapshot is priced as its base model.
  expect(estimateCost("gpt-5.2-codex", full(1e6))?.usd).toBeCloseTo(1.75);
  // GPT-6.3 Astra: $8 in, $40 out, $0.40 read per million (≤272K prompt),
  // 2× input/cache and 1.5× output past 272K, plus dated snapshots.
  expect(
    estimateCost("gpt-6.3-astra", {
      input: 1e5,
      output: 1e5,
      cacheRead: 1e5,
      cacheWrite: 0,
    }),
  ).toEqual({ usd: expect.closeTo(0.8 + 4 + 0.04), partial: false });
  expect(
    estimateCost("gpt-6.3-astra", {
      input: 1e5,
      output: 1e5,
      cacheRead: 2e5,
      cacheWrite: 0,
    }),
  ).toEqual({ usd: expect.closeTo(1.6 + 6 + 0.16), partial: false });
  expect(
    estimateCost("gpt-6.3-astra-2026-12-11", {
      input: 5e4,
      output: 1e3,
      cacheRead: 5e4,
      cacheWrite: 0,
    }),
  ).toEqual({ usd: expect.closeTo(0.4 + 0.04 + 0.02), partial: false });
});

it("attributes GPT-6.3 Astra spend and model alongside mixed and unknown models", () => {
  const result = stats(
    [
      {
        agent: agent("astra"),
        harness: "x/codex",
        sessions: [
          session("astra-session", [
            seen(
              today + 9 * HOUR,
              { input: 1e5, output: 1e5, cacheRead: 1e5, cacheWrite: 0 },
              "gpt-6.3-astra",
            ),
            seen(
              today + 10 * HOUR,
              { input: 1e5, output: 1e5, cacheRead: 2e5, cacheWrite: 0 },
              "gpt-6.3-astra",
            ),
          ]),
        ],
      },
      {
        agent: agent("mixed"),
        harness: "x/codex",
        sessions: [
          session("mixed-session", [
            seen(
              today + 11 * HOUR,
              { input: 5e4, output: 1e3, cacheRead: 5e4, cacheWrite: 0 },
              "gpt-6.3-astra",
            ),
            seen(today + 12 * HOUR, full(1e4), "acme-unknown"),
          ]),
        ],
      },
      {
        agent: agent("unknown"),
        harness: "x/codex",
        sessions: [
          session("unknown-session", [
            seen(today + 13 * HOUR, full(1e4), "acme-unknown"),
          ]),
        ],
      },
    ],
    lastDays(now, 1),
  );
  expect(
    result.agents.map((entry) => [entry.agent.name, entry.model, entry.cost]),
  ).toEqual([
    [
      "astra",
      "gpt-6.3-astra",
      { value: expect.closeTo(4.84 + 7.76), partial: false },
    ],
    ["mixed", "gpt-6.3-astra", { value: expect.closeTo(0.46), partial: true }],
    ["unknown", undefined, { partial: true }],
  ]);
  expect(result.cost).toEqual({
    value: expect.closeTo(4.84 + 7.76 + 0.46),
    partial: true,
  });
  expect(result.days.at(-1)?.costs.get("x/codex")).toEqual({
    value: expect.closeTo(4.84 + 7.76 + 0.46),
    partial: true,
  });
});

it("prices Goose replies without cacheWriteTokens without dropping uncached input, while preserving harness cost precedence and unknown-model controls", () => {
  const pubkey = "b".repeat(64);
  const atSec = Math.floor((today + 9 * HOUR) / 1000);
  const mention = {
    id: "2".repeat(64),
    pubkey: "a".repeat(64),
    kind: 9,
    created_at: atSec,
    content: "@Worker check pricing",
    tags: [["h", "chan"]],
    sig: "",
  } as EventData;
  const userMessage = {
    role: "user",
    created: atSec,
    content: [
      {
        type: "text",
        text: turnPrompt({
          agent: pubkey,
          event: mention,
          channel: { id: "chan", name: "general" },
          scope: "thread",
          context: [],
          total: 1,
        }),
      },
    ],
    metadata: { userVisible: true },
  };
  const gooseReply = (
    offsetSec: number,
    model: string,
    usage: Record<string, unknown>,
  ) => ({
    role: "assistant",
    created: atSec + offsetSec,
    content: [{ type: "text", text: "Done." }],
    metadata: {
      userVisible: true,
      inference: { requestedModel: model, resolvedModel: model },
      usage,
    },
  });
  const toSession = (
    id: string,
    replies: ReturnType<typeof gooseReply>[],
  ): SessionUsage => {
    const read = gooseSessionUsage(id, [userMessage, ...replies]);
    if (!read) throw new Error("expected Buzz session usage");
    return { ...read, revision: id };
  };

  // Model without cache_write_mtok: 200K uncached ($0.06) + 800K cacheRead
  // ($0.024) + 1M output ($1.20) = $1.284 complete, not $1.224 partial.
  const deepseek = toSession("deepseek", [
    gooseReply(1, "system.ai.deepseek-v4-1-flash", {
      inputTokens: 1e6,
      outputTokens: 1e6,
      cacheReadTokens: 8e5,
    }),
  ]);
  // Harness-recorded cost always takes precedence over estimateCost.
  const actualCost = toSession("actual", [
    gooseReply(2, "system.ai.deepseek-v4-1-flash", {
      inputTokens: 1e6,
      outputTokens: 1e6,
      cacheReadTokens: 8e5,
      cost: 2.5,
      costSource: "provider_reported",
    }),
  ]);
  // Model with cache_write_mtok keeps cost partial when cacheWrite is absent,
  // without assuming cacheWrite === 0 or losing total tokens / cacheHit.
  const claudeMissingWrite = toSession("claude-missing-write", [
    gooseReply(3, "claude-opus-5-5", {
      inputTokens: 1e6,
      outputTokens: 1e5,
      cacheReadTokens: 8e5,
    }),
  ]);
  // Model with no cache pricing at all prices the whole prompt without either
  // cache count.
  const uncachedModel = toSession("gemma", [
    gooseReply(4, "databricks-gemma-3-12b", {
      inputTokens: 1e6,
      outputTokens: 1e6,
    }),
  ]);
  // Unknown-model control stays unpriced (partial with no value) while still
  // reporting total tokens and cacheHit.
  const unknown = toSession("unknown", [
    gooseReply(5, "system.ai.example-unknown-flash", {
      inputTokens: 1e6,
      outputTokens: 1e6,
      cacheReadTokens: 8e5,
    }),
  ]);

  const knownStats = stats(
    [{ agent: agent("flash"), harness: "x/goose", sessions: [deepseek] }],
    lastDays(now, 1),
  );
  expect(knownStats.cost).toEqual({
    value: expect.closeTo(1.284),
    partial: false,
  });
  expect(knownStats.tokens).toEqual({ value: 2e6, partial: false });
  expect(knownStats.cacheHit).toEqual({ value: 0.8, partial: false });

  const actualStats = stats(
    [{ agent: agent("actual"), harness: "x/goose", sessions: [actualCost] }],
    lastDays(now, 1),
  );
  expect(actualStats.cost).toEqual({ value: 2.5, partial: false });
  expect(actualStats.tokens).toEqual({ value: 2e6, partial: false });
  expect(actualStats.cacheHit).toEqual({ value: 0.8, partial: false });

  const claudeStats = stats(
    [
      {
        agent: agent("claude"),
        harness: "x/goose",
        sessions: [claudeMissingWrite],
      },
    ],
    lastDays(now, 1),
  );
  expect(claudeStats.cost).toEqual({
    value: expect.closeTo(0.8 * 0.2 + 0.1 * 20),
    partial: true,
  });
  expect(claudeStats.tokens).toEqual({ value: 1.1e6, partial: false });
  expect(claudeStats.cacheHit).toEqual({ value: 0.8, partial: false });

  const gemmaStats = stats(
    [{ agent: agent("gemma"), harness: "x/goose", sessions: [uncachedModel] }],
    lastDays(now, 1),
  );
  expect(gemmaStats.cost).toEqual({
    value: expect.closeTo(0.15 + 0.5),
    partial: false,
  });

  const unknownStats = stats(
    [{ agent: agent("unknown"), harness: "x/goose", sessions: [unknown] }],
    lastDays(now, 1),
  );
  expect(unknownStats.cost).toEqual({ partial: true });
  expect(unknownStats.tokens).toEqual({ value: 2e6, partial: false });
  expect(unknownStats.cacheHit).toEqual({ value: 0.8, partial: false });

  // Missing cacheRead on a model with cache_read_mtok must not overestimate
  // prompt tokens as uncached input.
  expect(
    estimateCost("system.ai.deepseek-v4-1-flash", {
      prompt: 1e6,
      output: 1e6,
    }),
  ).toEqual({ usd: expect.closeTo(1.2), partial: true });

  // Without an inclusive prompt total, uncached input excludes unknown cache
  // buckets, so missing cacheWrite still leaves the estimate partial.
  expect(
    estimateCost("system.ai.deepseek-v4-1-flash", {
      input: 2e5,
      output: 1e6,
      cacheRead: 8e5,
    }),
  ).toEqual({ usd: expect.closeTo(1.284), partial: true });

  // Cache-only counts on a model without a separate cache-read rate keep
  // their known input-rate subtotal instead of dropping usd.
  expect(
    estimateCost("databricks-gemma-3-12b", {
      cacheRead: 8e5,
    }),
  ).toEqual({ usd: expect.closeTo(0.12), partial: true });
});

it("totals the period, compares the previous one and ranks agents and sessions", () => {
  const pixel = agent("pixel");
  const relay = agent("relay");
  const result = stats(
    [
      {
        agent: pixel,
        harness: "x/claude",
        sessions: [
          session("big", [
            seen(
              today + 9 * HOUR,
              full(1e6, { cacheRead: 3e6, cacheWrite: 1e5 }),
            ),
            seen(
              today + 10 * HOUR,
              { ...full(0), output: 1e5 },
              "claude-sonnet-5-5",
            ),
          ]),
          // Only the previous period: compared, not counted.
          session("old", [seen(dayStart(now, 9), full(5e5))]),
        ],
      },
      {
        agent: relay,
        harness: "x/codex",
        sessions: [
          session("recorded", [
            seen(dayStart(now, 2), full(10), "acme-1", 1.5),
            seen(dayStart(now, 2) + HOUR, full(10), "acme-1"),
          ]),
        ],
      },
    ],
    lastDays(now, 7),
  );
  // Pixel: $4 + $0.60 cache reads + $0.50 cache writes + $1 Sonnet output.
  // Relay: its recorded $1.50, and a reply from a model with no rates, not counted.
  expect(result.cost).toEqual({ value: expect.closeTo(7.6), partial: true });
  expect(result.previousCost).toEqual({
    value: expect.closeTo(2),
    partial: false,
  });
  expect(result.sessions).toBe(2);
  expect(result.tokens).toEqual({
    value: 1e6 + 3e6 + 1e5 + 1e5 + 20,
    partial: false,
  });
  expect(result.output).toEqual({ value: 1e5, partial: false });
  expect(result.cacheHit).toEqual({
    value: expect.closeTo(3e6 / (4e6 + 20 + 1e5)),
    partial: false,
  });
  expect(
    result.agents.map((entry) => [entry.agent.name, entry.model, entry.cost]),
  ).toEqual([
    [
      "pixel",
      "claude-opus-5-5",
      { value: expect.closeTo(6.1), partial: false },
    ],
    ["relay", "acme-1", { value: 1.5, partial: true }],
  ]);
  expect(result.costliest.map((entry) => entry.session.id)).toEqual([
    "big",
    "recorded",
  ]);
  expect(result.days).toHaveLength(7);
  expect(result.days.at(-1)).toMatchObject({ start: today });
  expect(result.days.at(-1)?.costs.get("x/claude")).toEqual({
    value: expect.closeTo(6.1),
    partial: false,
  });
  // The day's unpriced reply leaves its cost partial, not complete.
  expect(result.days.at(-3)?.costs.get("x/codex")).toEqual({
    value: 1.5,
    partial: true,
  });
  // A period reads as many days before it too, to compare them.
  expect(since(lastDays(now, 30))).toBe(dayStart(now, 59));
  expect(stats([], lastDays(now, 30)).previousCost).toEqual({
    value: 0,
    partial: false,
  });
});

it("counts only the period's days, its last one included, by week past a month", () => {
  const sessions = [
    session("s", [
      seen(dayStart(now, 20), full(1e6)),
      seen(dayStart(now, 10), full(1e6)),
      seen(dayStart(now, 9) - 1, full(1e6)),
      seen(dayStart(now, 2), full(1e6)),
    ]),
  ];
  const usage = [{ agent: agent("pixel"), harness: "x/claude", sessions }];
  // Ten days to the end of the day ten days ago.
  const period = { start: dayStart(now, 19), end: dayStart(now, 9) };
  const result = stats(usage, period);
  expect(result.days).toHaveLength(10);
  expect(result.weekly).toBe(false);
  expect(result.cost).toEqual({ value: expect.closeTo(8), partial: false });
  expect(result.previousCost).toEqual({
    value: expect.closeTo(4),
    partial: false,
  });
  const months = stats(usage, lastDays(now, 90));
  expect(months.weekly).toBe(true);
  expect(months.days).toHaveLength(13);
  expect(months.days[1]?.start).toBe(dayStart(now, 82));
  expect(months.cost).toEqual({ value: expect.closeTo(16), partial: false });
});

it("counts a day of a daylight saving change as one day", () => {
  // Days, not hours: a 23- or 25-hour day is still one.
  const period = { start: dayStart(now, 400), end: dayStart(now, -1) };
  expect(dayCount(period)).toBe(401);
  expect(dayCount(lastDays(now, 1))).toBe(1);
});

it("keeps unknown usage unknown, and counts sessions without any", () => {
  const result = stats(
    [
      {
        agent: agent("sol"),
        harness: "x/codex",
        sessions: [
          // Recorded no usage at all.
          session("quiet", [], { startedAt: today, lastAt: today + HOUR }),
          session("priced-nowhere", [seen(today, { output: 5 }, "acme-1")]),
        ],
      },
    ],
    lastDays(now, 7),
  );
  expect(result.sessions).toBe(2);
  expect(result.agents).toHaveLength(1);
  expect(result.cost).toEqual({ partial: true });
  expect(result.tokens).toEqual({ value: 5, partial: true });
  expect(result.output).toEqual({ value: 5, partial: false });
  expect(result.cacheHit).toEqual({ partial: true });
  // No usage in the period is a true zero, not an unknown.
  const empty = stats(
    [{ agent: agent("sol"), harness: "x/codex", sessions: [] }],
    lastDays(now, 7),
  );
  expect(empty.cost).toEqual({ value: 0, partial: false });
  expect(empty.cacheHit).toBeUndefined();
});

it("marks the totals of a session it could not fully read as partial", () => {
  const result = stats(
    [
      {
        agent: agent("pixel"),
        harness: "x/claude",
        sessions: [
          session("whole", [seen(today, full(1e6))]),
          session("gapped", [seen(today, full(1e6))], {
            gaps: ["A subagent’s transcript is gone"],
            startedAt: dayStart(now, 2) + HOUR,
          }),
        ],
      },
    ],
    lastDays(now, 7),
  );
  expect(result.cost).toEqual({ value: expect.closeTo(8), partial: true });
  expect(result.tokens.partial).toBe(true);
  expect(
    result.costliest.map((entry) => [entry.session.id, entry.cost.partial]),
  ).toEqual([
    ["whole", false],
    ["gapped", true],
  ]);
  // What it missed may be on any day since the session started.
  expect(result.days.map((day) => day.costs.get("x/claude"))).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    { partial: true },
    { partial: true },
    { value: expect.closeTo(8), partial: true },
  ]);
});

it("marks the previous period partial when a gapped session began in it", () => {
  const result = stats(
    [
      {
        agent: agent("pixel"),
        harness: "x/claude",
        sessions: [
          session("earlier", [seen(dayStart(now, 9), full(1e6))]),
          session("gapped", [seen(today, full(1e6))], {
            gaps: ["A subagent’s transcript is gone"],
            startedAt: dayStart(now, 10),
          }),
        ],
      },
    ],
    lastDays(now, 7),
  );
  expect(result.previousCost).toEqual({
    value: expect.closeTo(4),
    partial: true,
  });
});

it("marks every day of a harness whose read failed as partial", () => {
  const result = stats(
    [
      {
        agent: agent("pixel"),
        harness: "x/claude",
        sessions: [session("s", [seen(today, full(1e6))])],
      },
    ],
    lastDays(now, 7),
    new Set(["x/codex"]),
  );
  expect(result.cost).toEqual({ value: expect.closeTo(4), partial: true });
  expect(result.days.at(-1)?.costs.get("x/claude")).toEqual({
    value: expect.closeTo(4),
    partial: false,
  });
  expect(result.days.map((day) => day.costs.get("x/codex"))).toEqual(
    Array(7).fill({ partial: true }),
  );
});

it("marks what falls before the first day a harness can still read as partial, and only that", () => {
  const usage = [
    {
      agent: agent("pixel"),
      harness: "x/claude",
      sessions: [session("s", [seen(today, full(1e6))])],
    },
    // Read nothing of what is left, and still counted.
    { agent: agent("relay"), harness: "x/claude", sessions: [] },
  ];
  const readable = new Map([["x/claude", dayStart(today, 29)]]);
  const month = stats(usage, lastDays(now, 30), new Set(), readable);
  expect(month.cost.partial).toBe(false);
  expect(month.previousCost.partial).toBe(true);
  const quarter = stats(usage, lastDays(now, 90), new Set(), readable);
  for (const total of [
    quarter.cost,
    quarter.tokens,
    quarter.output,
    quarter.agents[0]?.cost,
  ])
    expect(total?.partial).toBe(true);
  const days = quarter.days.map(
    (day) => day.costs.get("x/claude")?.partial ?? false,
  );
  expect(days.at(0)).toBe(true);
  expect(days.at(-1)).toBe(false);
  // Another harness keeps everything.
  const other = stats(
    usage.map((entry) => ({ ...entry, harness: "x/goose" })),
    lastDays(now, 90),
    new Set(),
    readable,
  );
  expect(other.cost.partial).toBe(false);
  expect(other.previousCost.partial).toBe(false);
});

it("marks Other partial when an agent whose harness lost sessions read none", () => {
  const priced = (id: string, more: Partial<SessionUsage> = {}) =>
    session(id, [seen(today + HOUR, full(1), "acme-1", 1)], more);
  const result = stats(
    [
      { agent: agent("pixel"), harness: "x/claude", sessions: [] },
      {
        agent: agent("relay"),
        harness: "x/goose",
        sessions: [priced("a", { wake: "timer/daily" }), priced("b")],
      },
    ],
    lastDays(now, 90),
    new Set(),
    new Map([["x/claude", dayStart(today, 29)]]),
  );
  const partial = (wake?: string) =>
    result.routines.find((routine) => routine.wake === wake)?.cost.partial;
  expect(partial(undefined)).toBe(true);
  expect(partial("timer/daily")).toBe(false);
});

it("replaces a session's snapshot only with a complete one, and keeps sessions a read missed", () => {
  const kept = [
    session("a", [seen(today, full(1))]),
    session("b", [seen(today, full(2))]),
    session("c", [seen(today, full(3))]),
  ];
  const gap = ["A subagent’s transcript is gone"];
  const merged = merge(kept, [
    session("a", [seen(today, full(10))], { revision: "a2" }),
    session("b", [seen(today, full(20))], { revision: "b2", gaps: gap }),
    session("d", [seen(today, full(4))], { gaps: gap }),
  ]);
  expect(
    merged.map((entry) => [
      entry.id,
      entry.revision,
      entry.observations[0]?.tokens.input,
      entry.gaps,
    ]),
  ).toEqual([
    ["a", "a2", 10, []],
    // The earlier snapshot stands, with the gap reported.
    ["b", "b", 2, gap],
    ["c", "c", 3, []],
    ["d", "d", 4, gap],
  ]);
});

it("names Claude models", () => {
  expect(modelName("claude-opus-5-5")).toBe("Claude Opus 5.5");
  expect(modelName("claude-haiku-4-5-20251001")).toBe("Claude Haiku 4.5");
  expect(modelName("claude-sonnet-5")).toBe("Claude Sonnet 5");
  expect(modelName("databricks-claude-sonnet-5-5")).toBe("Claude Sonnet 5.5");
  expect(modelName("global.anthropic.claude-opus-4-8")).toBe("Claude Opus 4.8");
  expect(modelName("gpt-6.1-sol")).toBe("gpt-6.1-sol");
});

it("keeps costs unknown when nothing priced was known, on each day too", () => {
  const result = stats(
    [
      {
        agent: agent("pixel"),
        harness: "x/claude",
        sessions: [session("counts unknown", [seen(today + HOUR, {})])],
      },
      {
        agent: agent("relay"),
        harness: "x/codex",
        sessions: [
          session("unpriced", [seen(dayStart(now, 1), full(10), "acme-1")]),
        ],
      },
    ],
    lastDays(now, 7),
  );
  expect(result.cost).toEqual({ partial: true });
  expect(result.days.at(-1)?.costs.get("x/claude")).toEqual({ partial: true });
  expect(result.days.at(-2)?.costs.get("x/codex")).toEqual({ partial: true });
  // A day without sessions spent nothing.
  expect(result.days.at(-3)?.costs.size).toBe(0);
});

it("groups the period's cost by the timer or watch that started each session, the rest under Other", () => {
  const pixel = agent("pixel");
  const relay = agent("relay");
  const priced = (id: string, usd: number, more: Partial<SessionUsage> = {}) =>
    session(id, [seen(today + 9 * HOUR, full(1), "acme-1", usd)], more);
  const result = stats(
    [
      {
        agent: pixel,
        harness: "x/claude",
        sessions: [
          priced("a", 1, { wake: "timer/daily" }),
          priced("b", 2, { wake: "timer/daily" }),
          priced("c", 10, { wake: "watch/pulls" }),
          priced("d", 4),
          // Before the period: not counted in it.
          session("e", [seen(dayStart(now, 9), full(1), "acme-1", 100)], {
            wake: "timer/daily",
          }),
        ],
      },
      {
        // A harness that does not say which turn started its sessions.
        agent: relay,
        harness: "x/codex",
        sessions: [priced("f", 3)],
      },
    ],
    lastDays(now, 7),
  );
  expect(result.routines).toEqual([
    {
      agent: pixel,
      wake: "watch/pulls",
      cost: { value: 10, partial: false },
      sessions: 1,
    },
    {
      agent: pixel,
      wake: "timer/daily",
      cost: { value: 3, partial: false },
      sessions: 2,
    },
    { cost: { value: 7, partial: false }, sessions: 2 },
  ]);
  expect(result.cost.value).toBe(20);
});

it("counts a watch's catch-up turns under that watch", () => {
  const pixel = agent("pixel");
  const priced = (id: string, usd: number, wake: string) =>
    session(id, [seen(today + 9 * HOUR, full(1), "acme-1", usd)], { wake });
  const result = stats(
    [
      {
        agent: pixel,
        harness: "x/claude",
        sessions: [
          priced("live", 2, "watch/pulls"),
          // What the watch matched while the agent was offline.
          priced("missed", 5, "catch-up/pulls"),
        ],
      },
    ],
    lastDays(now, 7),
  );
  expect(result.routines).toEqual([
    {
      agent: pixel,
      wake: "watch/pulls",
      cost: { value: 7, partial: false },
      sessions: 2,
    },
  ]);
});

it("keeps each agent's routines apart when two agents name a timer alike", () => {
  const pixel = agent("pixel");
  const relay = agent("relay");
  const daily = (id: string, usd: number) =>
    session(id, [seen(today + 9 * HOUR, full(1), "acme-1", usd)], {
      wake: "timer/daily",
    });
  const result = stats(
    [
      { agent: pixel, harness: "x/claude", sessions: [daily("a", 3)] },
      { agent: relay, harness: "x/claude", sessions: [daily("b", 7)] },
    ],
    lastDays(now, 7),
  );
  expect(result.routines).toEqual([
    {
      agent: relay,
      wake: "timer/daily",
      cost: { value: 7, partial: false },
      sessions: 1,
    },
    {
      agent: pixel,
      wake: "timer/daily",
      cost: { value: 3, partial: false },
      sessions: 1,
    },
  ]);
});

it("counts a community-session agent's timers and watches under Other, with the total still right", () => {
  const pixel = agent("pixel");
  const shared = agent("shared");
  const at = (hour: number, usd: number) =>
    seen(today + hour * HOUR, full(1), "acme-1", usd);
  const result = stats(
    [
      {
        agent: pixel,
        harness: "x/claude",
        sessions: [session("a", [at(9, 2)], { wake: "timer/daily" })],
      },
      {
        // One session per community: its timer and watch turns run in the
        // shared session, among its conversations, so none says which started.
        agent: shared,
        harness: "x/pi",
        sessions: [session("community", [at(9, 4), at(10, 5), at(11, 1)])],
      },
    ],
    lastDays(now, 7),
  );
  expect(result.routines).toEqual([
    {
      agent: pixel,
      wake: "timer/daily",
      cost: { value: 2, partial: false },
      sessions: 1,
    },
    { cost: { value: 10, partial: false }, sessions: 1 },
  ]);
  expect(result.cost.value).toBe(12);
  expect(
    result.routines.reduce((sum, { cost }) => sum + (cost.value ?? 0), 0),
  ).toBe(result.cost.value);
  expect(result.agents.map(({ agent, cost }) => [agent, cost.value])).toEqual([
    [shared, 10],
    [pixel, 2],
  ]);
});

it("shows no routines when no session says which timer or watch started it", () => {
  const result = stats(
    [
      {
        agent: agent("pixel"),
        harness: "x/codex",
        sessions: [
          session("a", [seen(today + 9 * HOUR, full(1), "acme-1", 1)]),
        ],
      },
    ],
    lastDays(now, 7),
  );
  expect(result.routines).toEqual([]);
});

it("marks a routine's cost partial when its session was not fully read or a read failed", () => {
  const priced = (id: string, more: Partial<SessionUsage>) =>
    session(id, [seen(today + 9 * HOUR, full(1), "acme-1", 1)], more);
  const usage = [
    {
      agent: agent("pixel"),
      harness: "x/claude",
      sessions: [
        priced("a", { wake: "timer/daily", gaps: ["a subagent's file"] }),
        priced("b", { wake: "timer/hourly" }),
        priced("c", {}),
      ],
    },
  ];
  expect(
    stats(usage, lastDays(now, 7)).routines.map(({ wake, cost }) => [
      wake,
      cost.partial,
    ]),
  ).toEqual([
    ["timer/daily", true],
    ["timer/hourly", false],
    [undefined, false],
  ]);
  expect(
    stats(usage, lastDays(now, 7), new Set(["x/claude"])).routines.map(
      ({ cost }) => cost.partial,
    ),
  ).toEqual([true, true, true]);
});
