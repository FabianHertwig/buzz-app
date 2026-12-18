import { Context } from "@deepseek-ai/cordis";
import { assert, expect, it, vi } from "vitest";
import { PluginRuntime } from "../../plugins/runtime";
import type { PluginInfo } from "../../plugins/types";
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function pluginInfo(id: string, revision: string): PluginInfo {
  return {
    manifest: { id, name: id, apiVersion: 1 },
    source: "external",
    revision,
    enabled: true,
    previous: null,
    reloadable: true,
    error: null,
  };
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

it("invalidates subscriptions on plugin retirement while draining work keeps the old scope alive", async () => {
  const root = new Context();
  const emitter = createTelemetryEmitter<TestTopics>();
  const startGate = deferred();
  const drain = deferred();
  const stopped: string[] = [];
  const revOneListener = vi.fn();
  const revTwoListener = vi.fn();
  let revOneCtx: Context | undefined;

  const runtime = new PluginRuntime(root, async (plugin) => ({
    inject: ["telemetry"],
    async apply(ctx) {
      const telemetry = required(
        ctx.reflect.get("telemetry") as Telemetry<TestTopics> | undefined,
      );
      ctx.effect(() => () => {
        stopped.push(plugin.revision);
      });
      if (plugin.revision === "one") {
        revOneCtx = ctx;
        telemetry.subscribe("operational", revOneListener, {
          communities: [COMMUNITY],
        });
        // Keep revision "one" in "starting" state briefly to ensure startup
        // subscriptions survive until activation.
        await startGate.promise;
        return;
      }
      telemetry.subscribe("operational", revTwoListener, {
        communities: [OTHER_COMMUNITY],
      });
    },
  }));
  new TelemetryService(root, emitter);
  runtime.drainReplaced((id) =>
    id === "example.telemetry" ? drain.promise : undefined,
  );

  const waitActive = (revision: string) =>
    vi.waitFor(() => {
      const state = runtime.snapshot()["example.telemetry"];
      expect(state).toMatchObject({ status: "active", revision });
    });

  try {
    runtime.reconcile([pluginInfo("example.telemetry", "one")]);
    await vi.waitFor(() => {
      expect(revOneCtx).toBeDefined();
      expect(runtime.snapshot()["example.telemetry"]).toMatchObject({
        status: "starting",
        revision: "one",
      });
    });
    startGate.resolve();
    await waitActive("one");

    const inFlight = required(emitter.capture("operational", COMMUNITY));
    runtime.reconcile([pluginInfo("example.telemetry", "two")]);
    await waitActive("two");

    // Revision "one"'s Cordis scope is still draining, not disposed.
    expect(stopped).toEqual([]);

    inFlight({ version: 1, type: "sample", community: COMMUNITY, value: 1 });
    expect(revOneListener).not.toHaveBeenCalled();
    expect(emitter.hasListeners("operational", COMMUNITY)).toBe(false);
    expect(emitter.capture("operational", COMMUNITY)).toBeUndefined();

    // Even a new subscription from the still-draining scope cannot observe.
    const lateDrainingListener = vi.fn();
    required(
      required(revOneCtx).reflect.get("telemetry") as
        | Telemetry<TestTopics>
        | undefined,
    ).subscribe("operational", lateDrainingListener, {
      communities: [COMMUNITY],
    });
    expect(emitter.capture("operational", COMMUNITY)).toBeUndefined();
    expect(lateDrainingListener).not.toHaveBeenCalled();

    required(emitter.capture("operational", OTHER_COMMUNITY))({
      version: 1,
      type: "sample",
      community: OTHER_COMMUNITY,
      value: 2,
    });
    expect(revOneListener).not.toHaveBeenCalled();
    expect(revTwoListener).toHaveBeenCalledOnce();

    drain.resolve();
    await vi.waitFor(() => expect(stopped).toEqual(["one"]));
  } finally {
    startGate.resolve();
    drain.resolve();
    await runtime.dispose();
    await root.fiber.dispose();
  }
});

it("enforces community allowlists including prototype getters, reads once, and fails closed on empty or malformed lists", () => {
  const emitter = createTelemetryEmitter<TestTopics>();
  const scoped = vi.fn();
  const inherited = vi.fn();
  const inheritedMalformed = vi.fn();
  const empty = vi.fn();
  const malformed = vi.fn();

  let getterReads = 0;
  class ScopedOptions {
    get communities(): readonly string[] {
      getterReads += 1;
      return [COMMUNITY];
    }
  }
  class MalformedOptions {
    get communities(): readonly string[] {
      return undefined as unknown as readonly string[];
    }
  }

  emitter.subscribe("operational", scoped, { communities: [COMMUNITY] });
  emitter.subscribe("operational", inherited, new ScopedOptions());
  emitter.subscribe("operational", inheritedMalformed, new MalformedOptions());
  emitter.subscribe("operational", empty, { communities: [] });
  emitter.subscribe("operational", malformed, {
    communities: undefined as unknown as readonly string[],
  });

  expect(getterReads).toBe(1);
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
  expect(inherited).toHaveBeenCalledOnce();
  expect(inheritedMalformed).not.toHaveBeenCalled();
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

it("swallows rejecting async listeners without delaying subsequent subscribers", async () => {
  const emitter = createTelemetryEmitter<TestTopics>();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    emitter.subscribe("operational", async () => {
      throw new Error("immediate async failure");
    });
    emitter.subscribe("operational", async () => {
      await Promise.resolve();
      throw new Error("delayed async failure");
    });
    let thenableRejected = false;
    const thenable: PromiseLike<void> = {
      // biome-ignore lint/suspicious/noThenProperty: intentional thenable test fixture
      then(_onFulfilled, onRejected) {
        thenableRejected = typeof onRejected === "function";
        onRejected?.(new Error("thenable failure"));
        return undefined as never;
      },
    };
    emitter.subscribe("operational", (() => thenable) as () => void);
    const good = vi.fn();
    emitter.subscribe("operational", good);

    required(emitter.capture("operational", COMMUNITY))({
      version: 1,
      type: "sample",
      community: COMMUNITY,
      value: 11,
    });
    // Subsequent synchronous subscribers run immediately without awaiting.
    expect(good).toHaveBeenCalledOnce();

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(thenableRejected).toBe(true);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
