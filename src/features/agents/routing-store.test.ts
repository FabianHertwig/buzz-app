import { describe, expect, it } from "vitest";
import { applyRouting, diagnosticTemplate } from "./routing-store";
import {
  FUNCTION_LIMIT,
  type FunctionValue,
  type RouteValue,
  type RoutingEntry,
  routingSetOf,
  type RoutingValue,
} from "./routing-records";
import type { AgentRecord, SkippedObject } from "./store";
import type { RelayEvent } from "../relay/events";
import { attentionD, attentionSet, revision } from "./attention-relay";

const route = (to: string): RouteValue => ({ type: "route", to });
const fn: FunctionValue = {
  type: "function",
  language: "js",
  tools: [],
  source: "async function run() {}",
};
const entry = (slug: string, value: RoutingValue): RoutingEntry => ({
  slug,
  value,
  head: "h".repeat(64),
  signer: "a".repeat(64),
  modifiedAt: 1,
});
const timer = {
  type: "timer",
  interest_id: "t",
  prompt: "Tick",
  enabled: true,
  armed_at: 1,
  max_occurrences: null,
  expires_at: null,
  interval_secs: 3600,
} as const;
const record = (
  parts: {
    routing?: Record<string, RoutingEntry>;
    skipped?: Record<string, SkippedObject>;
    timers?: readonly string[];
  } = {},
): AgentRecord => ({
  pubkey: "a".repeat(64),
  config: {},
  attentionStorage: "relay",
  attention: Object.fromEntries(
    (parts.timers ?? []).map((slug) => [
      slug,
      { slug, value: timer, modifiedAt: 1 },
    ]),
  ),
  ...(parts.routing && { routing: parts.routing }),
  ...(parts.skipped && { skipped: parts.skipped }),
});
const skip = (
  slug: string,
  value: RoutingValue,
  problem: string,
  repairable = false,
): SkippedObject => ({
  slug,
  value,
  modifiedAt: 1,
  problem,
  routing: true,
  ...(repairable && { repairable: true as const }),
});

describe("a change to a routing record", () => {
  it("saves a value over what it read, removes it, and leaves it alone", () => {
    const base = record({
      routing: { "route/mention": entry("route/mention", route("turn")) },
    });
    const saved = applyRouting(base, "route/mention", (current) => {
      expect(current?.value).toEqual(route("turn"));
      return route("drop");
    });
    expect(saved.write).toMatchObject({ changed: true });
    expect(saved.record.routing?.["route/mention"]?.value).toEqual(
      route("drop"),
    );
    const added = applyRouting(base, "fn/a", () => fn);
    expect(Object.keys(added.record.routing ?? {}).sort()).toEqual([
      "fn/a",
      "route/mention",
    ]);
    const removed = applyRouting(base, "route/mention", () => null);
    expect(removed.record.routing).toEqual({});
    // Nothing to do, and nothing to remove, is no change.
    expect(applyRouting(base, "route/mention", () => undefined).record).toBe(
      base,
    );
    expect(applyRouting(base, "fn/none", () => null).write.changed).toBe(false);
  });

  it("refuses an invalid value, and a new record over its group's limit", () => {
    expect(() =>
      applyRouting(
        record(),
        "fn/a",
        () => ({ ...fn, timeout_secs: 30 }) as never,
      ),
    ).toThrow(/1 to 20/);
    const full = Object.fromEntries(
      Array.from({ length: FUNCTION_LIMIT }, (_, i) => {
        const slug = `fn/f${i}`;
        return [slug, entry(slug, fn)];
      }),
    );
    expect(() =>
      applyRouting(record({ routing: full }), "fn/over", () => fn),
    ).toThrow(/already has 64/);
    // An existing one still changes.
    expect(
      applyRouting(record({ routing: full }), "fn/f1", () => ({
        ...fn,
        name: "N",
      })).write.changed,
    ).toBe(true);
  });

  it("refuses a choice or drop for a timer", () => {
    expect(() =>
      applyRouting(record({ timers: ["watch/tick"] }), "route/watch/tick", () =>
        route("drop"),
      ),
    ).toThrow(/timer's route is turn or fn/);
    expect(
      applyRouting(record({ timers: ["watch/tick"] }), "route/watch/tick", () =>
        route("fn:f"),
      ).write.changed,
    ).toBe(true);
  });

  it("never writes over or removes a record it can't read, or one over a limit, leaving them to the owner's Remove", () => {
    const planted = record({
      skipped: {
        "fn/planted": skip(
          "fn/planted",
          fn,
          "A function must be signed by the agent or its owner",
        ),
      },
    });
    for (const change of [() => fn, () => null])
      expect(() => applyRouting(planted, "fn/planted", change)).toThrow(
        /Attention tab/,
      );
  });

  it("treats a record of an unknown schema at a routing slug as one it can't read, whoever asks", async () => {
    const channel = "5e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b";
    const slug = "fn/test";
    const event = {
      ...revision({
        channel,
        d: await attentionD(channel, slug),
        slug,
        op: "create",
        value: fn,
      }),
      content: JSON.stringify({ schema: "agent-routing/v2", slug, value: fn }),
      id: "1".repeat(64),
      pubkey: "a".repeat(64),
      created_at: 1,
      sig: "",
    } as unknown as RelayEvent;
    const set = await attentionSet(channel, [event], {
      agent: "a".repeat(64),
      owner: "b".repeat(64),
    });
    expect(set.skipped[slug]).toMatchObject({
      routing: true,
      problem: expect.stringMatching(/Unknown schema/),
    });
    // The controller's read lists it, and the tools can neither save over it
    // nor remove it.
    const read = routingSetOf({
      channel,
      routing: {},
      skipped: set.skipped,
      heads: set.heads,
    });
    expect(Object.keys(read.skipped)).toEqual([slug]);
    for (const change of [() => fn, () => null])
      expect(() =>
        applyRouting({ ...record(), skipped: set.skipped }, slug, change),
      ).toThrow(/Attention tab/);
  });

  it("lets its writer repair or remove a route its wake can't take", () => {
    const unfit = record({
      timers: ["watch/tick"],
      skipped: {
        "route/watch/tick": skip(
          "route/watch/tick",
          route("drop"),
          "A timer's route is turn or fn:<id>",
          true,
        ),
      },
    });
    const repaired = applyRouting(unfit, "route/watch/tick", (current) => {
      expect(current?.value).toEqual(route("drop"));
      return route("turn");
    });
    expect(repaired.record.routing?.["route/watch/tick"]?.value).toEqual(
      route("turn"),
    );
    expect(repaired.record.skipped?.["route/watch/tick"]).toBeUndefined();
    const removed = applyRouting(unfit, "route/watch/tick", () => null);
    expect(removed.record.routing).toEqual({});
    expect(removed.record.skipped?.["route/watch/tick"]).toBeUndefined();
  });
});

describe("diagnostics", () => {
  const diagnostic = {
    outcome: "drop",
    route: "watch/pr",
    option: "drop",
    reason: "chose drop at 0.92",
    event: "e".repeat(64),
    link: "https://example.org/channels/c/messages/1",
  } as const;

  it("carries the spec's tags and no wake content", () => {
    expect(diagnosticTemplate("chan", diagnostic).tags).toEqual([
      ["h", "chan"],
      ["outcome", "drop"],
      ["route", "watch/pr"],
      ["option", "drop"],
      ["reason", "chose drop at 0.92"],
      ["event", "e".repeat(64)],
      ["link", "https://example.org/channels/c/messages/1"],
    ]);
    const { event: _e, link: _l, ...bare } = diagnostic;
    expect(diagnosticTemplate("chan", bare).tags.map(([name]) => name)).toEqual(
      ["h", "outcome", "route", "option", "reason"],
    );
  });

  it("refuses what the spec's tags can't hold", () => {
    for (const bad of [
      { outcome: "turn" },
      { route: "timer" },
      { option: "fn:" },
      { reason: "" },
      { event: "abc" },
      { link: "not a url" },
    ])
      expect(() =>
        diagnosticTemplate("chan", { ...diagnostic, ...bad } as never),
      ).toThrow();
  });
});
