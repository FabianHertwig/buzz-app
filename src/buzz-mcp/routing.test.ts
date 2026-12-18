import { expect, it } from "vitest";
import { routingSetOf } from "../features/agents/routing-records";
import {
  applyRouting,
  type RoutingStore,
} from "../features/agents/routing-store";
import type { AgentRecord, SkippedObject } from "../features/agents/store";
import type { BuzzClient } from "./client";
import { ROUTING_TOOLS } from "./routing";
import { respond } from "./rpc";
import { sessionTools } from "./session-tools";

/** A routing store over one agent's record, as the host keeps it: each change
 * goes through `applyRouting`, as the agent's Attention change does. */
function agent(timers: readonly string[] = []) {
  let record: AgentRecord = {
    pubkey: "a".repeat(64),
    config: {},
    attentionStorage: "relay",
    attention: Object.fromEntries(
      timers.map((slug) => [
        slug,
        {
          slug,
          modifiedAt: 1,
          value: {
            type: "timer",
            interest_id: "t",
            prompt: "Tick",
            enabled: true,
            armed_at: 1,
            max_occurrences: null,
            expires_at: null,
            interval_secs: 3600,
          },
        },
      ]),
    ),
  };
  const writes: string[] = [];
  const store: RoutingStore = {
    read: async () =>
      routingSetOf({
        channel: "c",
        routing: record.routing ?? {},
        skipped: record.skipped ?? {},
        heads: {},
      }),
    update: async (slug, change) => {
      const applied = applyRouting(record, slug, change);
      record = applied.record;
      if (applied.write.changed) writes.push(slug);
      return applied.write;
    },
  };
  const client = { routing: store } as unknown as BuzzClient;
  let id = 0;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const answer = (await respond(
      client,
      {},
      { id: ++id, method: "tools/call", params: { name, arguments: args } },
    )) as { result: { content: { text: string }[]; isError?: true } };
    const text = answer.result.content[0]?.text ?? "";
    if (answer.result.isError) throw new Error(text);
    return JSON.parse(text);
  };
  return {
    call,
    writes,
    /** Puts a row the app skipped into the record, as its set shows it. */
    skip(row: SkippedObject) {
      record = {
        ...record,
        skipped: { ...record.skipped, [row.slug]: row },
      };
    },
  };
}

const source = "async function run(input, tools) { return 'done'; }";

it("lists the routing tools to a client that has routing, and to no other", async () => {
  const list = async (client: object) => {
    const answer = (await respond(
      client as BuzzClient,
      {},
      {
        id: 1,
        method: "tools/list",
      },
    )) as { result: { tools: { name: string }[] } };
    return answer.result.tools.map(({ name }) => name);
  };
  const store = {} as unknown as RoutingStore;
  expect(await list({ routing: store })).toEqual(
    expect.arrayContaining(ROUTING_TOOLS.map(({ name }) => name)),
  );
  // No client, as a process started ahead of need has none, lists none.
  const none = (await respond(
    undefined,
    {},
    {
      id: 2,
      method: "tools/list",
    },
  )) as { result: { tools: { name: string }[] } };
  for (const { name } of ROUTING_TOOLS)
    expect(none.result.tools.map((tool) => tool.name)).not.toContain(name);
  const without = await list({});
  for (const { name } of ROUTING_TOOLS) expect(without).not.toContain(name);
  expect(without).toContain("watch_add");
  expect(
    sessionTools([], { routing: false }).map(({ name }) => name),
  ).not.toContain("attn_route_set");
  expect(sessionTools().map(({ name }) => name)).toContain("attn_route_set");
});

it("lists the routing tools by name", () => {
  expect(ROUTING_TOOLS.map(({ name }) => name)).toEqual([
    "attn_route_list",
    "attn_route_set",
    "attn_route_remove",
    "attn_fn_list",
    "attn_fn_show",
    "attn_fn_set",
    "attn_fn_remove",
    "attn_telemetry",
  ]);
});

it("sets, lists and removes a route", async () => {
  const { call } = agent();
  expect(await call("attn_route_list")).toMatchObject({
    routes: {},
    telemetry: false,
  });
  // A route the agent writes is its own: never marked as migrated.
  expect(
    await call("attn_route_set", {
      key: "watch/pr",
      route: {
        choice: { instructions: "Pick", options: { turn: "a", "fn:f": "b" } },
        min_confidence: 0.6,
        migrated: true,
        classifier_hash: "0".repeat(32),
      },
    }),
  ).toMatchObject({
    result: "saved",
    note: expect.stringContaining("No function f"),
  });
  await call("attn_route_set", { key: "mention", route: { to: "turn" } });
  expect((await call("attn_route_list")).routes).toEqual({
    mention: { to: "turn" },
    "watch/pr": {
      choice: { instructions: "Pick", options: { turn: "a", "fn:f": "b" } },
      min_confidence: 0.6,
    },
  });
  expect(await call("attn_route_remove", { key: "mention" })).toEqual({
    result: "removed",
  });
  expect(await call("attn_route_remove", { key: "mention" })).toEqual({
    result: "absent",
  });
});

it("refuses a bad route, and a drop or choice for a timer", async () => {
  const { call } = agent(["watch/tick"]);
  await expect(
    call("attn_route_set", { key: "pr", route: { to: "turn" } }),
  ).rejects.toThrow(/key is/);
  await expect(
    call("attn_route_set", { key: "watch/a", route: { to: "stop" } }),
  ).rejects.toThrow(/turn, drop or fn/);
  await expect(
    call("attn_route_set", {
      key: "watch/a",
      route: { to: "turn", choice: {} },
    }),
  ).rejects.toThrow(/exactly one/);
  await expect(
    call("attn_route_set", { key: "watch/tick", route: { to: "drop" } }),
  ).rejects.toThrow(/timer's route is turn or fn/);
  await call("attn_route_set", { key: "watch/tick", route: { to: "fn:f" } });
});

it("saves, shows and removes functions", async () => {
  const { call } = agent();
  await call("attn_fn_set", {
    id: "f",
    function: { tools: ["send"], source, name: "F" },
  });
  expect(await call("attn_fn_list")).toEqual({
    functions: [{ id: "f", name: "F", language: "js", tools: ["send"] }],
  });
  expect(await call("attn_fn_show", { id: "f" })).toMatchObject({
    language: "js",
    timeout_secs: 15,
    source,
  });
  await expect(
    call("attn_fn_set", {
      id: "f",
      function: { tools: [], source, timeout_secs: 99 },
    }),
  ).rejects.toThrow(/1 to 20/);
  await expect(
    call("attn_fn_set", {
      id: "f",
      function: {
        tools: [],
        source,
        deployment: { host: "h", app: "a", version: "1" },
      },
    }),
  ).rejects.toThrow(/Unknown field deployment/);
  await expect(call("attn_fn_show", { id: "none" })).rejects.toThrow(
    /not-found/,
  );
  expect(await call("attn_fn_remove", { id: "f" })).toEqual({
    result: "removed",
  });
});

it("turns telemetry on and off", async () => {
  const { call, writes } = agent();
  expect(await call("attn_telemetry", { on: true })).toEqual({
    telemetry: true,
  });
  expect((await call("attn_route_list")).telemetry).toBe(true);
  const written = writes.length;
  await call("attn_telemetry", { on: true });
  expect(writes).toHaveLength(written);
  await call("attn_telemetry", { on: false });
  expect((await call("attn_route_list")).telemetry).toBe(false);
  await expect(call("attn_telemetry", { on: "yes" })).rejects.toThrow(
    /true or false/,
  );
});

it("answers that routing isn't kept where the host has none", async () => {
  const answer = (await respond(
    {} as BuzzClient,
    {},
    {
      id: 1,
      method: "tools/call",
      params: { name: "attn_route_list", arguments: {} },
    },
  )) as { result: { content: { text: string }[]; isError?: true } };
  expect(answer.result.isError).toBe(true);
  expect(answer.result.content[0]?.text).toMatch(/isn't kept here/);
});

it("leaves a record it can't read for its owner to remove", async () => {
  const { call, skip } = agent();
  skip({
    slug: "fn/planted",
    value: { type: "function", language: "js", tools: [], source },
    modifiedAt: 1,
    problem: "A function must be signed by the agent or its owner",
    routing: true,
  });
  await expect(call("attn_fn_remove", { id: "planted" })).rejects.toThrow(
    /Attention tab/,
  );
  await expect(
    call("attn_fn_set", { id: "planted", function: { tools: [], source } }),
  ).rejects.toThrow(/Attention tab/);
  expect((await call("attn_route_list")).skipped).toHaveLength(1);
});

it("lets the agent rewrite or remove a route that sits on a timer", async () => {
  const { call, skip } = agent(["watch/tick"]);
  // Saved while the slug was a watch's, then the slug became a timer.
  const row: SkippedObject = {
    slug: "route/watch/tick",
    value: { type: "route", to: "drop" },
    modifiedAt: 1,
    problem: "A timer's route is turn or fn:<id>",
    routing: true,
    repairable: true,
  };
  skip(row);
  expect((await call("attn_route_list")).skipped).toEqual([
    { slug: "route/watch/tick", problem: expect.stringMatching(/timer/) },
  ]);
  await call("attn_route_set", { key: "watch/tick", route: { to: "turn" } });
  expect((await call("attn_route_list")).routes).toEqual({
    "watch/tick": { to: "turn" },
  });
  skip(row);
  expect(await call("attn_route_remove", { key: "watch/tick" })).toEqual({
    result: "removed",
  });
});

it("keeps function ids that name inherited keys", async () => {
  const { call } = agent();
  for (const id of ["__proto__", "constructor"])
    await call("attn_fn_set", { id, function: { tools: [], source } });
  expect((await call("attn_route_list")).functions.sort()).toEqual([
    "__proto__",
    "constructor",
  ]);
  expect(await call("attn_fn_show", { id: "__proto__" })).toMatchObject({
    id: "__proto__",
    source,
  });
  expect((await call("attn_fn_list")).functions).toHaveLength(2);
  expect(await call("attn_fn_remove", { id: "constructor" })).toEqual({
    result: "removed",
  });
});
