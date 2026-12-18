import { Context } from "@deepseek-ai/cordis";
import { assert, expect, it, vi } from "vitest";
import { createTelemetryEmitter } from "./emitter";
import { TelemetryService, type Telemetry } from "./service";

type SampleEvent = Readonly<{
  version: 1;
  type: "sample";
  community: string;
  value: number;
}>;

type TestTopics = {
  operational: SampleEvent;
  sensitive: SampleEvent;
};

const COMMUNITY = "https://relay.example.org";
const OTHER_COMMUNITY = "https://other.example.org";

function required<T>(value: T | undefined): T {
  assert.exists(value);
  return value;
}

it("owns plugin subscriptions across dispose and replacement without leaking in-flight work", async () => {
  const root = new Context();
  const emitter = createTelemetryEmitter<TestTopics>();
  new TelemetryService(root, emitter);
  const firstListener = vi.fn();
  const replacementListener = vi.fn();
  const install = (listener: typeof firstListener) =>
    root.plugin((ctx: Context) => {
      const telemetry = required(
        ctx.reflect.get("telemetry") as Telemetry<TestTopics> | undefined,
      );
      expect(telemetry.communityScopes).toBe(true);
      telemetry.subscribe("operational", listener, {
        communities: [COMMUNITY],
      });
    });

  const first = install(firstListener);
  await first.await();
  const inFlight = required(emitter.capture("operational", COMMUNITY));
  // Disposed plugin deliberately kept no disposer.
  await first.dispose();
  const replacement = install(replacementListener);
  await replacement.await();

  inFlight({ version: 1, type: "sample", community: COMMUNITY, value: 1 });
  expect(firstListener).not.toHaveBeenCalled();
  expect(replacementListener).not.toHaveBeenCalled();

  required(emitter.capture("operational", COMMUNITY))({
    version: 1,
    type: "sample",
    community: COMMUNITY,
    value: 2,
  });
  expect(replacementListener).toHaveBeenCalledOnce();
  expect(Object.isFrozen(replacementListener.mock.calls[0]?.[0])).toBe(true);

  await root.fiber.dispose();
  expect(emitter.hasListeners("operational")).toBe(false);
  expect(emitter.capture("operational", COMMUNITY)).toBeUndefined();
});

it("enforces community allowlists before capture and fails closed on empty or malformed lists", () => {
  const emitter = createTelemetryEmitter<TestTopics>();
  const scoped = vi.fn();
  const empty = vi.fn();
  const malformed = vi.fn();

  emitter.subscribe("operational", scoped, { communities: [COMMUNITY] });
  emitter.subscribe("operational", empty, { communities: [] });
  emitter.subscribe("operational", malformed, {
    communities: undefined as unknown as readonly string[],
  });

  expect(emitter.hasListeners("operational", OTHER_COMMUNITY)).toBe(false);
  expect(emitter.capture("operational", OTHER_COMMUNITY)).toBeUndefined();
  expect(emitter.hasListeners("operational", COMMUNITY)).toBe(true);

  required(emitter.capture("operational", COMMUNITY))({
    version: 1,
    type: "sample",
    community: COMMUNITY,
    value: 42,
  });
  expect(scoped).toHaveBeenCalledOnce();
  expect(empty).not.toHaveBeenCalled();
  expect(malformed).not.toHaveBeenCalled();
});

it("blocks unscoped subscriptions when capture requires explicit community scopes", () => {
  const emitter = createTelemetryEmitter<TestTopics>();
  const globalListener = vi.fn();
  const scopedListener = vi.fn();

  emitter.subscribe("sensitive", globalListener);
  expect(
    emitter.hasListeners("sensitive", COMMUNITY, { requireCommunities: true }),
  ).toBe(false);
  expect(
    emitter.capture("sensitive", COMMUNITY, { requireCommunities: true }),
  ).toBeUndefined();

  emitter.subscribe("sensitive", scopedListener, { communities: [COMMUNITY] });
  expect(
    emitter.hasListeners("sensitive", COMMUNITY, { requireCommunities: true }),
  ).toBe(true);
  required(
    emitter.capture("sensitive", COMMUNITY, { requireCommunities: true }),
  )({
    version: 1,
    type: "sample",
    community: COMMUNITY,
    value: 7,
  });
  expect(globalListener).not.toHaveBeenCalled();
  expect(scopedListener).toHaveBeenCalledOnce();
});

it("is inert without subscribers, isolates throwing listeners, and tracks topic revisions", () => {
  const emitter = createTelemetryEmitter<TestTopics>();
  expect(emitter.hasListeners("operational")).toBe(false);
  expect(emitter.capture("operational", COMMUNITY)).toBeUndefined();
  expect(emitter.revision("operational")).toBe(0);

  const stopThrowing = emitter.subscribe("operational", () => {
    throw new Error("broken listener");
  });
  const good = vi.fn();
  const stopGood = emitter.subscribe("operational", good);
  expect(emitter.revision("operational")).toBe(2);

  required(emitter.capture("operational", COMMUNITY))({
    version: 1,
    type: "sample",
    community: COMMUNITY,
    value: 9,
  });
  expect(good).toHaveBeenCalledOnce();

  stopThrowing();
  stopThrowing(); // Idempotent dispose does not double-bump revision.
  expect(emitter.revision("operational")).toBe(3);
  stopGood();
  expect(emitter.revision("operational")).toBe(4);
  expect(emitter.hasListeners("operational")).toBe(false);
});
