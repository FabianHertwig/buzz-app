import { describe, expect, it } from "vitest";
import {
  FUNCTION_LIMIT,
  ROUTE_LIMIT,
  ROUTING_SCHEMA,
  routingSetOf,
  valueProblem,
  type RoutingValue,
} from "./routing-records";
import { recordProblem } from "./attention-records";
import { attentionD, attentionSet, revision } from "./attention-relay";
import type { RelayEvent } from "../relay/events";

const CHANNEL = "5e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b";
const AGENT = "a".repeat(64);
const OWNER = "b".repeat(64);
const STRANGER = "c".repeat(64);

let counter = 0;
const wrap = (
  revisionEvent: ReturnType<typeof revision>,
  pubkey: string,
): RelayEvent =>
  ({
    ...revisionEvent,
    id: String(++counter).padStart(64, "0"),
    pubkey,
    created_at: 1,
    sig: "",
  }) as RelayEvent;
async function head(
  slug: string,
  value: RoutingValue,
  pubkey = AGENT,
): Promise<RelayEvent> {
  return wrap(
    revision({
      channel: CHANNEL,
      d: await attentionD(CHANNEL, slug),
      slug,
      op: "create",
      value,
    }),
    pubkey,
  );
}
async function attentionRecord(slug: string, value: object) {
  return wrap(
    revision({
      channel: CHANNEL,
      d: await attentionD(CHANNEL, slug),
      slug,
      op: "create",
      value: value as never,
    }),
    AGENT,
  );
}

const fn = {
  type: "function",
  language: "js",
  tools: ["send"],
  source: "async function run() {}",
} as const;

describe("route values", () => {
  it("takes exactly one of to and choice", () => {
    expect(valueProblem("route/mention", { type: "route", to: "turn" })).toBe(
      undefined,
    );
    expect(valueProblem("route/mention", { type: "route" })).toMatch(
      /exactly one/,
    );
    expect(
      valueProblem("route/watch/a", {
        type: "route",
        to: "fn:x",
        choice: { instructions: "i", options: { turn: "a", drop: "b" } },
      }),
    ).toMatch(/exactly one/);
    expect(valueProblem("route/mention", { type: "route", to: "fn:" })).toMatch(
      /turn, drop or fn/,
    );
  });

  it("allows min_confidence, migrated and classifier_hash only with choice", () => {
    const choice = { instructions: "i", options: { turn: "a", drop: "b" } };
    const hash = "0123456789abcdef0123456789abcdef";
    expect(
      valueProblem("route/watch/a", {
        type: "route",
        choice,
        min_confidence: 1,
        migrated: true,
        classifier_hash: hash,
      }),
    ).toBe(undefined);
    for (const extra of [
      { min_confidence: 0.5 },
      { migrated: true },
      { classifier_hash: hash },
    ])
      expect(
        valueProblem("route/mention", { type: "route", to: "drop", ...extra }),
      ).toMatch(/only with choice/);
    for (const min_confidence of [0, 1.1, "1"])
      expect(
        valueProblem("route/mention", {
          type: "route",
          choice,
          min_confidence,
        }),
      ).toMatch(/min_confidence/);
    expect(
      valueProblem("route/mention", { type: "route", choice, migrated: false }),
    ).toMatch(/migrated/);
  });

  it("holds a choice of 2 to 8 options with bounded text", () => {
    const options = (n: number) =>
      Object.fromEntries(
        ["turn", "drop", ...Array.from({ length: 8 }, (_, i) => `fn:f${i}`)]
          .slice(0, n)
          .map((target) => [target, "when"]),
      );
    for (const n of [1, 9])
      expect(
        valueProblem("route/mention", {
          type: "route",
          choice: { instructions: "i", options: options(n) },
        }),
      ).toMatch(/2 to 8/);
    expect(
      valueProblem("route/mention", {
        type: "route",
        choice: {
          instructions: "x".repeat(8_193),
          options: options(2),
        },
      }),
    ).toMatch(/8,192/);
  });
});

describe("function values", () => {
  it("requires language, tools and source, and bounds the rest", () => {
    expect(valueProblem("fn/a", fn)).toBe(undefined);
    expect(valueProblem("fn/a", { ...fn, timeout_secs: 20, name: "N" })).toBe(
      undefined,
    );
    const { language: _, ...noLanguage } = fn;
    expect(valueProblem("fn/a", noLanguage)).toMatch(/language/);
    expect(valueProblem("fn/a", { ...fn, language: "JS" })).toMatch(/language/);
    expect(valueProblem("fn/a", { ...fn, tools: ["a", "a"] })).toMatch(
      /unique/,
    );
    expect(valueProblem("fn/a", { ...fn, timeout_secs: 21 })).toMatch(
      /1 to 20/,
    );
    expect(valueProblem("fn/a", { ...fn, timeout_secs: 0 })).toMatch(/1 to 20/);
    expect(valueProblem("fn/a", { ...fn, source: "x".repeat(49_153) })).toMatch(
      /49,152/,
    );
    expect(
      valueProblem("fn/a", {
        ...fn,
        deployment: { host: "h", app: "a", version: "1" },
      }),
    ).toMatch(/Unknown field deployment/);
    expect(valueProblem("fn/a", { ...fn, other: 1 })).toMatch(/Unknown field/);
  });

  it("checks the slug and the settings", () => {
    expect(valueProblem("fn/a b", fn)).toMatch(/not a routing slug/);
    expect(valueProblem("fn-state/a", fn)).toMatch(/not a routing slug/);
    expect(
      valueProblem("routing/settings", {
        type: "routing-settings",
        telemetry: true,
      }),
    ).toBe(undefined);
    expect(
      valueProblem("routing/settings", { type: "routing-settings" }),
    ).toMatch(/telemetry/);
    expect(valueProblem("fn/a", { type: "route", to: "turn" })).toMatch(/type/);
  });
});

describe("a routing record is an attention record", () => {
  it("has its own schema and slugs, in the attention type", async () => {
    const slug = "route/mention";
    const event = await head(slug, { type: "route", to: "turn" });
    expect(event.tags).toContainEqual(["type", "buzz.agent-attention"]);
    expect(event.tags).toContainEqual(["d", await attentionD(CHANNEL, slug)]);
    expect(JSON.parse(event.content)).toEqual({
      schema: ROUTING_SCHEMA,
      slug,
      value: { type: "route", to: "turn" },
    });
  });

  it("refuses a record with other fields, an unknown schema or a slug that isn't routing's", () => {
    const value = { type: "route", to: "turn" };
    const content = (body: object) => JSON.stringify(body);
    const ok = { schema: ROUTING_SCHEMA, slug: "route/mention", value };
    expect(recordProblem(ok, "route/mention", content(ok))).toBe(undefined);
    expect(
      recordProblem({ ...ok, extra: 1 }, "route/mention", content(ok)),
    ).toMatch(/other fields/);
    expect(
      recordProblem({ ...ok, schema: "agent-routing/v2" }, "route/mention", ""),
    ).toMatch(/Unknown schema/);
    expect(recordProblem(ok, "route/watch/x", content(ok))).toMatch(/slug/);
    // The other schema can't hold a routing slug, nor routing's an Interest's.
    const attentionSchema = { ...ok, schema: "agent-attention/v1" };
    expect(
      recordProblem(attentionSchema, "route/mention", content(attentionSchema)),
    ).toBeDefined();
    const interest = {
      schema: ROUTING_SCHEMA,
      slug: "interest/x",
      value: { type: "interest", instructions: "Help" },
    };
    expect(recordProblem(interest, "interest/x", content(interest))).toMatch(
      /not a routing slug/,
    );
  });
});

describe("an attention set with routing records", () => {
  const trust = { agent: AGENT, owner: OWNER };

  it("applies a roster member's route and settings, and skips a function only another signed", async () => {
    const set = await attentionSet(
      CHANNEL,
      [
        await head("route/mention", { type: "route", to: "turn" }),
        await head("route/watch/a", { type: "route", to: "drop" }, OWNER),
        await head("fn/f", fn, STRANGER),
        // Routes and settings trust the channel's roster, as attention does.
        await head("route/watch/b", { type: "route", to: "drop" }, STRANGER),
        await head(
          "routing/settings",
          { type: "routing-settings", telemetry: true },
          STRANGER,
        ),
        await head("fn/g", { ...fn, timeout_secs: 99 } as never),
      ],
      trust,
    );
    expect(Object.keys(set.routing ?? {}).sort()).toEqual([
      "route/mention",
      "route/watch/a",
      "route/watch/b",
      "routing/settings",
    ]);
    // A routing record is no attention object, but its head counts.
    expect(set.attention).toEqual({});
    expect(set.count).toBe(6);
    expect(set.skipped["fn/f"]).toMatchObject({
      routing: true,
      problem: expect.stringMatching(/signed by the agent or its owner/),
    });
    expect(set.skipped["fn/f"]?.repairable).toBeUndefined();
    expect(set.skipped["fn/g"]?.problem).toMatch(/1 to 20/);
    // A function the agent signed applies.
    const own = await attentionSet(CHANNEL, [await head("fn/f", fn)], trust);
    expect(Object.keys(own.routing ?? {})).toEqual(["fn/f"]);
  });

  it("applies the first records by slug over a group's limit and reports the rest", async () => {
    const events: RelayEvent[] = [];
    for (let i = 0; i < ROUTE_LIMIT + 1; i++)
      events.push(
        await head(`route/watch/r${String(i).padStart(3, "0")}`, {
          type: "route",
          to: "turn",
        }),
      );
    for (let i = 0; i < FUNCTION_LIMIT + 1; i++)
      events.push(await head(`fn/f${String(i).padStart(3, "0")}`, fn));
    const set = await attentionSet(CHANNEL, events, trust);
    const routes = Object.keys(set.routing ?? {}).filter((slug) =>
      slug.startsWith("route/"),
    );
    expect(routes).toHaveLength(ROUTE_LIMIT);
    expect(
      Object.keys(set.routing ?? {}).filter((slug) => slug.startsWith("fn/")),
    ).toHaveLength(FUNCTION_LIMIT);
    expect(set.skipped["route/watch/r250"]).toMatchObject({
      routing: true,
      problem: expect.stringMatching(/Over the limit/),
    });
    expect(set.skipped["fn/f064"]?.repairable).toBeUndefined();
  });

  it("reports a choice or drop for a timer, and leaves it its writer's to repair", async () => {
    // The timer is an attention record of the same set.
    const set = await attentionSet(
      CHANNEL,
      [
        await attentionRecord("interest/t", {
          type: "interest",
          instructions: "Tick",
        }),
        await attentionRecord("watch/tick", {
          type: "timer",
          interest_id: "t",
          prompt: "Tick",
          enabled: true,
          armed_at: 1,
          max_occurrences: null,
          expires_at: null,
          interval_secs: 3600,
        }),
        await head("route/watch/tick", { type: "route", to: "drop" }),
        await head("route/watch/tock", { type: "route", to: "drop" }),
        await head("route/watch/tick2", { type: "route", to: "fn:f" }),
      ],
      trust,
    );
    expect(Object.keys(set.attention).sort()).toEqual([
      "interest/t",
      "watch/tick",
    ]);
    expect(set.skipped["route/watch/tick"]).toMatchObject({
      routing: true,
      repairable: true,
      problem: expect.stringMatching(/timer/),
    });
    expect(Object.keys(set.routing ?? {}).sort()).toEqual([
      "route/watch/tick2",
      "route/watch/tock",
    ]);
  });

  it("keeps a function id that names an inherited key as an ordinary entry", async () => {
    const set = await attentionSet(
      CHANNEL,
      [await head("fn/__proto__", fn), await head("fn/constructor", fn)],
      trust,
    );
    const read = routingSetOf({
      channel: CHANNEL,
      routing: set.routing ?? {},
      skipped: set.skipped,
      heads: set.heads,
    });
    expect(Object.keys(read.functions).sort()).toEqual([
      "__proto__",
      "constructor",
    ]);
    expect(Object.hasOwn(read.functions, "__proto__")).toBe(true);
  });
});
