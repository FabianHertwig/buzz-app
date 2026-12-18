import { Context } from "@deepseek-ai/cordis";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createTelemetryEmitter } from "./emitter";
import type { TelemetrySubscriptionOptions } from "./events";
import { createSearchTelemetry } from "./search";
import { TelemetryService } from "./service";
import type { SearchEvent } from "./search-events";

const context = { community: "https://relay.test", scope: "global" } as const;
const info = {
  queryText: "from:me secret words",
  filters: { from: "me" },
  sort: "relevance",
} as const;
afterEach(() => vi.restoreAllMocks());

const scoped = { communities: [context.community] } as const;

it("does no ID, clock or timer work without search consumers, even with other listeners", () => {
  const emitter = createTelemetryEmitter<{
    search: SearchEvent;
    other: unknown;
  }>();
  emitter.subscribe("other", () => {});
  const observer = createSearchTelemetry(emitter);
  const uuid = vi.spyOn(crypto, "randomUUID"),
    now = vi.spyOn(performance, "now"),
    timer = vi.spyOn(globalThis, "setTimeout");
  observer.update("one", context, info);
  expect(observer.observe("one")).toBeUndefined();
  observer.results("one", "ok", []);
  observer.close("closed");
  expect(uuid).not.toHaveBeenCalled();
  expect(now).not.toHaveBeenCalled();
  expect(timer).not.toHaveBeenCalled();
});

it("joins raw lifecycle, request attempts, displayed groups and activation with frozen payloads", () => {
  const emitter = createTelemetryEmitter();
  emitter.subscribe(
    "search",
    () => {
      throw new Error("consumer failed");
    },
    scoped,
  );
  const events: SearchEvent[] = [];
  emitter.subscribe("search", (event) => events.push(event), scoped);
  const observer = createSearchTelemetry(emitter);
  observer.update("one", context, info);
  const read = observer.observe("one");
  assert.exists(read);
  const first = read.request();
  assert.exists(first);
  expect(read.request()).toEqual(first); // Pagination stays in the same logical attempt.
  const retry = observer.observe("one");
  assert.exists(retry);
  const second = retry.request();
  assert.exists(second);
  expect(second).toEqual({ queryId: first.queryId, attempt: 2 });
  expect(read.request()).toBeUndefined();
  expect(observer.matches(first)).toBe(false);
  expect(observer.matches(second)).toBe(true);
  const result = {
    key: "hit",
    kind: "message",
    eventId: "hit",
    relayRank: 3,
    source: "relay",
  } as const;
  observer.results("one", "ok", [{ group: "Messages", results: [result] }]);
  observer.results("one", "ok", [{ group: "Messages", results: [result] }]); // Same committed view, not another update.
  observer.activate("one", {
    ...result,
    group: "Messages",
    position: 1,
    belowMessages: false,
  });
  observer.close("closed");
  expect(events.map((event) => event.type)).toEqual([
    "sessionStart",
    "queryIssued",
    "queryIssued",
    "resultsUpdated",
    "resultActivated",
    "sessionEnd",
  ]);
  expect(
    events
      .filter((event) => "queryId" in event)
      .every((event) => event.queryId === first.queryId),
  ).toBe(true);
  const update = events.find((event) => event.type === "resultsUpdated");
  assert.exists(update);
  expect(update.attempt).toBe(2);
  expect(update.durationMs).toBeGreaterThanOrEqual(0);
  expect(Object.isFrozen(update)).toBe(true);
  expect(Object.isFrozen(update.groups)).toBe(true);
  expect(Object.isFrozen(update.groups[0]?.results[0])).toBe(true);
  const issued = events.find((event) => event.type === "queryIssued");
  assert.exists(issued);
  expect(issued.queryText).toBe(info.queryText);
  expect(Object.isFrozen(issued.filters)).toBe(true);
  expect(read.request()).toBeUndefined();
});

it("fences stale query handles and listener cohorts across query edits and disable/re-enable", async () => {
  const emitter = createTelemetryEmitter();
  const root = new Context();
  new TelemetryService(root, emitter);
  const events = vi.fn();
  const plugin = root.plugin((ctx: Context) => {
    assert.exists(ctx.telemetry);
    ctx.telemetry.subscribe("search", events, scoped);
  });
  await plugin.await();
  const observer = createSearchTelemetry(emitter);
  observer.update("one", context, info);
  const old = observer.observe("one");
  assert.exists(old);
  observer.update("two", context, { ...info, queryText: "changed" });
  expect(old.request()).toBeUndefined();
  const second = observer.observe("two");
  assert.exists(second);
  await plugin.dispose(); // Forgetful consumer retained no disposer.
  expect(second.request()).toBeUndefined();
  const replacement = vi.fn();
  emitter.subscribe("search", replacement, scoped);
  expect(second.request()).toBeUndefined();
  observer.update("two", context, info);
  const fresh = observer.observe("two");
  assert.exists(fresh);
  expect(fresh.request()).toBeDefined();
  expect(replacement.mock.calls.map(([event]) => event.type)).toEqual([
    "sessionStart",
    "queryIssued",
  ]);
  observer.update("three", { ...context, scope: "conversation" }, info);
  expect(fresh.request()).toBeUndefined();
  expect(replacement.mock.calls.at(-3)?.[0]).toMatchObject({
    type: "sessionEnd",
    reason: "scope_changed",
  });
  await root.fiber.dispose();
});

it.each(["added", "replacement", "first"])(
  "does not rebind an in-flight completion to an added/replacement cohort (%s)",
  (replace) => {
    const emitter = createTelemetryEmitter();
    const a: SearchEvent[] = [],
      b: SearchEvent[] = [];
    const offA =
      replace === "first"
        ? () => {}
        : emitter.subscribe("search", (event) => a.push(event), scoped);
    const observer = createSearchTelemetry(emitter);
    observer.update("one", context, info);
    const old = observer.observe("one");
    const wire = old?.request();
    if (replace !== "first") assert.exists(wire);
    if (replace === "replacement") {
      offA();
      observer.update("one", context, info); // Also cover a render with zero listeners.
    }
    emitter.subscribe("search", (event) => b.push(event), scoped);
    observer.update("one", context, info); // Layout effect before the old response's commit.
    const hit = {
      key: "hit",
      kind: "message",
      eventId: "hit",
      relayRank: 1,
      source: "relay",
    } as const;
    observer.results("one", "ok", [{ group: "Messages", results: [hit] }]);
    observer.activate("one", {
      ...hit,
      group: "Messages",
      position: 1,
      belowMessages: false,
    });
    expect(
      b.some(
        (event) =>
          event.type === "resultsUpdated" || event.type === "resultActivated",
      ),
    ).toBe(false);
    expect(old?.request()).toBeUndefined();
    const fresh = observer.observe("one");
    assert.exists(fresh);
    const nextWire = fresh.request();
    assert.exists(nextWire);
    expect(nextWire.queryId).not.toBe(wire?.queryId);
    expect(observer.matches(nextWire)).toBe(true);
    expect(observer.matches(wire)).toBe(false);
    observer.results("one", "ok", [{ group: "Messages", results: [hit] }]);
    observer.activate("one", {
      ...hit,
      group: "Messages",
      position: 1,
      belowMessages: false,
    });
    expect(
      b.filter(
        (event) =>
          event.type === "resultsUpdated" || event.type === "resultActivated",
      ),
    ).toEqual([
      expect.objectContaining({
        type: "resultsUpdated",
        queryId: nextWire.queryId,
        attempt: nextWire.attempt,
      }),
      expect.objectContaining({
        type: "resultActivated",
        queryId: nextWire.queryId,
        attempt: nextWire.attempt,
      }),
    ]);
  },
);

it.each([false, true])(
  "a fresh observer reports local opening rows but fences an already-running message evaluation (%s)",
  (evaluatesMessages) => {
    const emitter = createTelemetryEmitter();
    const observer = createSearchTelemetry(emitter); // No earlier update/close path.
    const events: SearchEvent[] = [];
    emitter.subscribe("search", (event) => events.push(event), scoped);
    observer.update(
      "opening",
      context,
      { ...info, queryText: evaluatesMessages ? "in flight" : "" },
      evaluatesMessages,
    );
    const row = {
      key: "recent",
      kind: "channel",
      eventId: null,
      relayRank: null,
      source: "local",
    } as const;
    const report = () => {
      observer.results("opening", "ok", [{ group: "Recents", results: [row] }]);
      observer.activate("opening", {
        ...row,
        group: "Recents",
        position: 1,
        belowMessages: false,
      });
    };
    report();
    expect(events.map((event) => event.type)).toEqual(
      evaluatesMessages
        ? ["sessionStart", "queryIssued"]
        : ["sessionStart", "queryIssued", "resultsUpdated", "resultActivated"],
    );
    if (evaluatesMessages) {
      expect(observer.observe("opening")?.request()).toBeDefined();
      report();
      expect(events.map((event) => event.type)).toEqual([
        "sessionStart",
        "queryIssued",
        "resultsUpdated",
        "resultActivated",
      ]);
    }
  },
);

it("does not observe or correlate searches outside a subscription's community allowlist", () => {
  const emitter = createTelemetryEmitter();
  const events = vi.fn();
  const communities: string[] = [context.community];
  emitter.subscribe("search", events, { communities });
  communities.push("https://external.test"); // Caller mutation cannot expand authority.
  const observer = createSearchTelemetry(emitter);
  const uuid = vi.spyOn(crypto, "randomUUID");
  observer.update(
    "external",
    { ...context, community: "https://external.test" },
    info,
  );
  expect(observer.observe("external")?.request()).toBeUndefined();
  expect(uuid).not.toHaveBeenCalled();
  expect(events).not.toHaveBeenCalled();
  observer.update("allowed", context, info);
  expect(observer.observe("allowed")?.request()).toBeDefined();
  expect(events).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "queryIssued",
      community: context.community,
    }),
  );
});

it.each([undefined, null, "https://relay.test", 42, {}])(
  "a malformed present community allowlist observes none (%s)",
  (communities) => {
    const emitter = createTelemetryEmitter();
    const listener = vi.fn();
    emitter.subscribe("search", listener, {
      communities,
    } as unknown as TelemetrySubscriptionOptions);
    expect(emitter.hasListeners("search", context.community)).toBe(false);
    const observer = createSearchTelemetry(emitter);
    observer.update("one", context, info);
    expect(observer.observe("one")?.request()).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
  },
);

it("ignores unscoped search subscriptions without an explicit community allowlist", () => {
  const emitter = createTelemetryEmitter();
  const listener = vi.fn();
  emitter.subscribe("search", listener);
  const observer = createSearchTelemetry(emitter);
  observer.update("one", context, info);
  expect(observer.observe("one")?.request()).toBeUndefined();
  expect(listener).not.toHaveBeenCalled();
});

it("does not deliver to a consumer removed by an earlier listener during the same event", () => {
  const emitter = createTelemetryEmitter();
  let off = () => {};
  emitter.subscribe("search", () => off(), scoped);
  const removed = vi.fn();
  off = emitter.subscribe("search", removed, scoped);
  createSearchTelemetry(emitter).update("one", context, info);
  expect(removed).not.toHaveBeenCalled();
});
