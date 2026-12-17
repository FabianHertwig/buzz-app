import { afterEach, expect, it, vi } from "vitest";
import type { Context } from "@deepseek-ai/cordis";
import type {
  ArtifactStorageService,
  OpenArtifactCollection,
} from "../artifact-storage/service";
import type { ArtifactBatch } from "../artifact-storage/types";
import { provideArtifactStoreSync } from "./artifact-store-sync";
import {
  ArtifactIncrementalError,
  createArtifactIncrementalReader,
  type ArtifactIncrementalReader,
  type ArtifactIncrementalRequest,
} from "./artifact-incremental-reader";
import {
  reconcileArtifactDelta,
  reconcileArtifactCurrent,
} from "./artifact-reconcile";
import { keypair, signed, verifyTestSignatures } from "./testing";
import * as yielding from "./yield";
import {
  eventDto,
  SIGNATURE_CHECK_TIMEOUT_MS,
  type EventData,
  type RelayEvent,
} from "./events";
vi.mock("./artifact-reconcile", async (original) => ({
  ...(await original<typeof import("./artifact-reconcile")>()),
  reconcileArtifactDelta: vi.fn(async () => {}),
  reconcileArtifactCurrent: vi.fn(async () => {}),
}));
const stops: (() => void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await vi.advanceTimersByTimeAsync(0);
  vi.mocked(reconcileArtifactDelta).mockReset().mockResolvedValue(undefined);
  vi.mocked(reconcileArtifactCurrent).mockReset().mockResolvedValue(undefined);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function setup(reader?: ArtifactIncrementalReader) {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.stubGlobal("navigator", {
    locks: { request: vi.fn(async (_key, _options, callback) => callback()) },
  });
  const listeners = new Set<() => void>();
  const liveListeners = new Set<() => void>();
  type LiveListener = (value: { events: readonly RelayEvent[] }) => void;
  const receivers = new Set<LiveListener>();
  let accepted: (event: EventData) => void = () => {};
  let opened: (entry: OpenArtifactCollection) => void = () => {};
  let online = true;
  let scoped = true;
  const session = {
    artifactIncremental: reader ?? {},
    live: {
      snapshot: () => ({ status: online ? "connected" : "retrying" }),
      subscribe: (listener: () => void) => {
        liveListeners.add(listener);
        return () => {
          liveListeners.delete(listener);
        };
      },
    },
    subscribeLive: (listener: LiveListener) => {
      receivers.add(listener);
      return () => receivers.delete(listener);
    },
    outbox: {
      observeSend: (
        listener: (
          event: EventData,
        ) => ((pending: readonly EventData[]) => void) | undefined,
      ) => {
        accepted = (event) => listener(event)?.([]);
        return () => {
          accepted = () => {};
        };
      },
    },
  };
  const ctx = {
    relay: {
      snapshot: () => ({
        ...(scoped ? { viewer: "viewer", origin: "https://relay.test" } : {}),
        status: scoped ? "ready" : "connecting",
        cached: false,
        session,
      }),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    effect: (effect: () => () => void) => {
      stops.push(effect());
    },
  };
  provideArtifactStoreSync(
    ctx as unknown as Context,
    {
      onOpen: (listener: typeof opened) => {
        opened = listener;
        return () => {};
      },
    } as unknown as ArtifactStorageService,
  );
  const add = (
    version = 1,
    storage?: object,
    name = "tasks",
    type = "test.task",
  ) => {
    const controller = new AbortController();
    const collection = { applyBatch: vi.fn(async () => {}), ...storage };
    opened({
      viewer: "viewer",
      relay: "https://relay.test",
      owner: "test.plugin",
      definition: { name, type, version },
      collection,
      signal: controller.signal,
      retain: () => () => {},
    } as unknown as OpenArtifactCollection);
    return { controller, collection };
  };
  return {
    add,
    scope: (value: boolean) => {
      scoped = value;
      for (const listener of listeners) listener();
    },
    confirmed: (event: RelayEvent) => {
      for (const receive of receivers) receive({ events: [event] });
    },
    accepted: (event: EventData) => accepted(event),
    connection: (value: boolean) => {
      online = value;
      for (const listener of liveListeners) listener();
    },
  };
}
it("coalesces collection repair and retires closed collections", async () => {
  const h = setup();
  const entry = h.add();
  await vi.advanceTimersByTimeAsync(0);
  expect(navigator.locks.request).toHaveBeenCalledTimes(1);
  expect(reconcileArtifactDelta).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(2);
  entry.controller.abort();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(2);
});

it.each(["delta", "current"] as const)(
  "cancels an ordinary %s read when the last handle closes",
  async (read) => {
    const actual = await vi.importActual<typeof import("./artifact-reconcile")>(
      "./artifact-reconcile",
    );
    vi.mocked(reconcileArtifactDelta).mockImplementation(
      actual.reconcileArtifactDelta,
    );
    vi.mocked(reconcileArtifactCurrent).mockImplementation(
      actual.reconcileArtifactCurrent,
    );
    const page = { startedAt: "2026-10-21T12:00:00Z", changes: [] };
    let receivedSignal: AbortSignal | undefined;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const delta: ArtifactIncrementalReader["delta"] = async (
      _query,
      position,
      signal,
    ) => {
      if (read === "delta" && !position.cursor) {
        receivedSignal = signal;
        await held;
        return {
          ...page,
          overlapSeconds: 120,
          nextCursor: "more",
          checkpoint: null,
        };
      }
      return {
        ...page,
        overlapSeconds: 120,
        nextCursor: null,
        checkpoint: "new",
      };
    };
    const reader: ArtifactIncrementalReader = {
      delta: vi.fn(delta),
      async current(_query, _ids, signal) {
        receivedSignal = signal;
        await held;
        return {
          ...page,
          changes: [{ type: "remove", artifactId: "task" }],
        };
      },
    };
    const h = setup(reader);
    const completeRefresh = vi.fn(async () => {});
    const { controller, collection } = h.add(1, {
      checkpoint: async () =>
        JSON.stringify({ protocol: "incremental-v1", checkpoint: "old" }),
      beginRefresh: async (source: string) => ({ source, generation: "test" }),
      get: async () => ({ record: { current: null } }),
      completeRefresh,
    });
    await vi.advanceTimersByTimeAsync(0);
    if (read === "current") {
      h.confirmed(
        eventDto(
          signed(keypair(), {
            kind: 45010,
            content: "{}",
            tags: [
              ["type", "test.task"],
              ["d", "task"],
            ],
          }),
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(completeRefresh).toHaveBeenCalledOnce();
      completeRefresh.mockClear();
    }
    expect(receivedSignal?.aborted).toBe(false);
    controller.abort();
    expect(receivedSignal?.aborted).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(reader.delta).toHaveBeenCalledOnce();
    expect(completeRefresh).not.toHaveBeenCalled();
    expect(collection.applyBatch).not.toHaveBeenCalled();
  },
);

it("hands off reset recovery in order and keeps an active capture through reopen", async () => {
  const actual = await vi.importActual<typeof import("./artifact-reconcile")>(
    "./artifact-reconcile",
  );
  vi.mocked(reconcileArtifactDelta).mockImplementation(
    actual.reconcileArtifactDelta,
  );
  vi.mocked(reconcileArtifactCurrent).mockImplementation(
    actual.reconcileArtifactCurrent,
  );
  let releaseFirstCapture = () => {};
  const firstCapture = new Promise<void>((resolve) => {
    releaseFirstCapture = resolve;
  });
  const requests: string[] = [];
  let policy = 0;
  const reader: ArtifactIncrementalReader = {
    async delta(query, position, signal) {
      const name = query["#type"][0];
      requests.push(`${name}:${position.checkpoint ?? "full"}`);
      if (
        position.checkpoint === "old" ||
        position.checkpoint === `policy-${policy - 1}`
      )
        throw new ArtifactIncrementalError(
          "incremental_reset",
          "Checkpoint rejected",
          "policy_changed",
          409,
        );
      if (name === "first" && policy === 0) await firstCapture;
      signal?.throwIfAborted();
      return {
        startedAt: "2026-10-21T12:00:00Z",
        changes: [],
        overlapSeconds: 120,
        nextCursor: null,
        checkpoint: `policy-${policy}`,
      };
    },
    async current(query, ids) {
      requests.push(`${query["#type"][0]}:current:${ids.join(",")}`);
      return { startedAt: "2026-10-21T12:00:00Z", changes: [] };
    },
  };
  const h = setup(reader);
  const rawCheckpoint = (checkpoint: string) =>
    JSON.stringify({ protocol: "incremental-v1", checkpoint });
  const saved = new Map<string, string>();
  const open = (name: string) =>
    h.add(
      1,
      {
        checkpoint: async () => saved.get(name) ?? rawCheckpoint("old"),
        beginRefresh: async (source: string) => ({
          source,
          generation: "test",
        }),
        knownIds: async () => ({ ids: [] }),
        completeRefresh: async (
          _refresh: unknown,
          { expected, next }: { expected: string; next: string },
        ) => {
          expect(expected).toBe(saved.get(name) ?? rawCheckpoint("old"));
          saved.set(name, next);
        },
      },
      name,
      name,
    ).controller;
  const first = open("first");
  const closed = open("closed");
  open("next");
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toEqual([
    "first:old",
    "closed:old",
    "next:old",
    "first:full",
  ]);

  const event = eventDto(
    signed(keypair(), {
      kind: 45010,
      content: "{}",
      tags: [
        ["type", "next"],
        ["d", "task"],
      ],
    }),
  );
  h.confirmed(event);
  await vi.advanceTimersByTimeAsync(0);
  expect(requests.slice(4)).toEqual(["next:current:task"]);

  closed.abort();
  first.abort();
  const reopened = open("first");
  releaseFirstCapture();
  await vi.advanceTimersByTimeAsync(0);
  expect(requests.slice(5)).toEqual(["next:full"]);
  expect(saved.get("first")).toBe(rawCheckpoint("policy-0"));
  expect(saved.get("next")).toBe(rawCheckpoint("policy-0"));
  expect(saved.has("closed")).toBe(false);

  open("closed");
  await vi.advanceTimersByTimeAsync(0);
  expect(requests.slice(6)).toEqual(["closed:full"]);
  expect(saved.get("closed")).toBe(rawCheckpoint("policy-0"));

  policy++;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(requests.slice(7).sort()).toEqual([
    "closed:policy-0",
    "first:policy-0",
    "next:policy-0",
  ]);
  reopened.abort();
  open("first");
  h.confirmed(event);
  await vi.advanceTimersByTimeAsync(539_999);
  expect(requests.slice(10)).toEqual(["next:current:task"]);
  expect(saved.get("first")).toBe(rawCheckpoint("policy-0"));
  await vi.advanceTimersByTimeAsync(1);
  expect(requests.slice(11).sort()).toEqual([
    "closed:full",
    "first:full",
    "next:full",
  ]);
  expect(saved.get("first")).toBe(rawCheckpoint("policy-1"));
});
it("aborts reconciliation on disconnect and starts a new capture on reconnect", async () => {
  const h = setup();
  vi.mocked(reconcileArtifactDelta).mockImplementationOnce(
    async (_reader, _collection, _type, signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  );
  h.add();
  await vi.advanceTimersByTimeAsync(0);
  const signal = vi.mocked(reconcileArtifactDelta).mock.calls[0]?.[3];
  h.connection(false);
  expect(signal?.aborted).toBe(true);
  h.connection(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(2);
});
it.each(["disconnect", "timeout"] as const)(
  "retries from the saved checkpoint after a host signature check ends on %s",
  async (interruption) => {
    const actual = await vi.importActual<typeof import("./artifact-reconcile")>(
      "./artifact-reconcile",
    );
    vi.mocked(reconcileArtifactDelta).mockImplementation(
      actual.reconcileArtifactDelta,
    );
    const artifactId = "11111111-1111-4111-8111-111111111111";
    const event = signed(keypair(), {
      kind: 45010,
      content: "{}",
      tags: [
        ["ar", "1"],
        ["d", artifactId],
        ["h", "22222222-2222-4222-8222-222222222222"],
        ["type", "test.task"],
        ["op", "create"],
      ],
    });
    let release: ((results: readonly boolean[]) => void) | undefined;
    const verify = vi.fn(verifyTestSignatures).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    let count = 0;
    const request = vi.fn(async (_filter: ArtifactIncrementalRequest) =>
      Response.json({
        version: 1,
        startedAt: "2026-10-21T22:00:01Z",
        overlapSeconds: 120,
        changes: [{ type: "upsert", artifactId, event }],
        nextCursor: null,
        checkpoint: `next-${++count}`,
      }),
    );
    const h = setup(createArtifactIncrementalReader(request, verify));
    const old = JSON.stringify({
      protocol: "incremental-v1",
      checkpoint: "old",
    });
    const completeRefresh = vi.fn(async () => {});
    const { collection } = h.add(1, {
      checkpoint: async () => old,
      beginRefresh: async (source: string) => ({ source, generation: "test" }),
      get: async () => undefined,
      completeRefresh,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toBeTypeOf("function");
    expect(collection.applyBatch).not.toHaveBeenCalled();
    expect(completeRefresh).not.toHaveBeenCalled();
    if (interruption === "disconnect") {
      h.connection(false);
      h.connection(true);
      await vi.advanceTimersByTimeAsync(0);
    } else {
      await vi.advanceTimersByTimeAsync(SIGNATURE_CHECK_TIMEOUT_MS - 1);
      expect(request).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(completeRefresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(request.mock.calls.map(([filter]) => filter)).toEqual(
      Array.from({ length: 2 }, () =>
        expect.objectContaining({ checkpoint: "old" }),
      ),
    );
    expect(collection.applyBatch).toHaveBeenCalledOnce();
    expect(completeRefresh).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      {
        expected: old,
        next: JSON.stringify({
          protocol: "incremental-v1",
          checkpoint: "next-2",
        }),
      },
      expect.any(AbortSignal),
    );
    release?.([true]);
    await vi.advanceTimersByTimeAsync(0);
    expect(collection.applyBatch).toHaveBeenCalledOnce();
    expect(completeRefresh).toHaveBeenCalledOnce();
  },
);
it("keeps an open collection through a reconnect without relay scope", async () => {
  const h = setup();
  vi.mocked(reconcileArtifactDelta).mockImplementationOnce(
    async (_reader, _collection, _type, signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  );
  const entry = h.add();
  await vi.advanceTimersByTimeAsync(0);
  const signal = vi.mocked(reconcileArtifactDelta).mock.calls[0]?.[3];
  h.scope(false);
  expect(signal?.aborted).toBe(true);
  expect(entry.controller.signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reconcileArtifactDelta).toHaveBeenCalledOnce();
  h.scope(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(2);
  const event = eventDto(
    signed(keypair(), {
      kind: 45010,
      content: "{}",
      tags: [
        ["d", "task"],
        ["type", "test.task"],
      ],
    }),
  );
  h.confirmed(event);
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcileArtifactCurrent).toHaveBeenCalledOnce();
  h.accepted(event);
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcileArtifactCurrent).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(3);
  expect(navigator.locks.request).toHaveBeenCalledOnce();
});
it("releases an expired version so a current collection can own sync", async () => {
  const h = setup();
  vi.mocked(reconcileArtifactDelta).mockRejectedValueOnce(
    new Error("Artifact collection version changed"),
  );
  const old = h.add();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reconcileArtifactDelta).toHaveBeenCalledOnce();
  h.add();
  await vi.advanceTimersByTimeAsync(0);
  old.controller.abort();
  h.add();
  await vi.advanceTimersByTimeAsync(0);
  expect(navigator.locks.request).toHaveBeenCalledTimes(2);
});

it("coalesces live invalidations during a capture into one later refresh", async () => {
  const h = setup();
  let release = () => {};
  vi.mocked(reconcileArtifactDelta).mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  const entry = h.add();
  await vi.advanceTimersByTimeAsync(0);
  const event = eventDto(
    signed(keypair(), {
      kind: 45010,
      content: "{}",
      tags: [
        ["type", "test.task"],
        ["d", "task"],
      ],
    }),
  );
  for (let i = 0; i < 50; i++) h.confirmed(event);
  expect(reconcileArtifactDelta).toHaveBeenCalledOnce();
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcileArtifactDelta).toHaveBeenCalledOnce();
  expect(reconcileArtifactCurrent).toHaveBeenCalledOnce();
  expect(entry.collection.applyBatch).not.toHaveBeenCalled();
});

it.each([
  [0, 60_000],
  [0.99999, 89_999],
])(
  "keeps random draw %s behind its %s ms retry deadline",
  async (draw, delay) => {
    const h = setup();
    vi.spyOn(Math, "random").mockReturnValueOnce(draw).mockReturnValue(0);
    vi.mocked(reconcileArtifactDelta).mockRejectedValue(
      new ArtifactIncrementalError("incremental_limit", "Capture limit"),
    );
    h.add();
    await vi.advanceTimersByTimeAsync(0);
    const event = eventDto(
      signed(keypair(), {
        kind: 45010,
        content: "{}",
        tags: [
          ["type", "test.task"],
          ["d", "task"],
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(delay - 1);
    h.confirmed(event);
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcileArtifactDelta).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(reconcileArtifactDelta).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(reconcileArtifactDelta).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(reconcileArtifactDelta).toHaveBeenCalledTimes(3);
  },
);
it("spreads retries across owners after simultaneous capture refusals", async () => {
  const owners = Array.from({ length: 32 }, () => setup());
  const random = vi.spyOn(Math, "random");
  for (let index = 0; index < owners.length; index++)
    random.mockReturnValueOnce(index / owners.length);
  vi.mocked(reconcileArtifactDelta).mockRejectedValue(
    new ArtifactIncrementalError("incremental_unavailable", "Capture busy"),
  );
  for (const owner of owners) owner.add();
  await vi.advanceTimersByTimeAsync(7000);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(128);
  vi.mocked(reconcileArtifactDelta).mockResolvedValue(undefined);
  await vi.advanceTimersByTimeAsync(59_999);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(128);
  let elapsed = 59_999;
  for (let index = 0; index < owners.length; index++) {
    const deadline = 60_000 + Math.floor((index / owners.length) * 30_000);
    await vi.advanceTimersByTimeAsync(deadline - elapsed);
    expect(reconcileArtifactDelta).toHaveBeenCalledTimes(129 + index);
    elapsed = deadline;
  }
});
it("charges repeated cursor refusals to the collection retry budget", async () => {
  const actual = await vi.importActual<typeof import("./artifact-reconcile")>(
    "./artifact-reconcile",
  );
  vi.mocked(reconcileArtifactDelta).mockImplementation(
    actual.reconcileArtifactDelta,
  );
  const request = vi.fn(async (filter: ArtifactIncrementalRequest) =>
    "cursor" in filter
      ? Response.json({ code: "incremental_unavailable" }, { status: 503 })
      : Response.json({
          version: 1,
          startedAt: "2026-10-21T22:00:01Z",
          overlapSeconds: 120,
          changes: [],
          nextCursor: "page-two",
          checkpoint: null,
        }),
  );
  const h = setup(createArtifactIncrementalReader(request));
  const report = vi.fn(async () => {});
  const complete = vi.fn(async () => {});
  h.add(1, {
    checkpoint: async () =>
      JSON.stringify({ protocol: "incremental-v1", checkpoint: "saved" }),
    beginRefresh: async (source: string) => ({ source, generation: "test" }),
    setRefreshError: report,
    completeRefresh: complete,
  });
  const positions = () =>
    request.mock.calls.map(([filter]) =>
      "cursor" in filter
        ? filter.cursor
        : "checkpoint" in filter && filter.checkpoint,
    );
  await vi.advanceTimersByTimeAsync(3_000);
  expect(positions()).toEqual(["saved", "page-two", "page-two", "page-two"]);
  expect(report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(positions().slice(4)).toEqual(["saved", "page-two"]);
  expect(report).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(positions()).toHaveLength(6);
  await vi.advanceTimersByTimeAsync(1);
  expect(positions().slice(6)).toEqual(["saved", "page-two"]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(positions()).toHaveLength(8);
  expect(complete).not.toHaveBeenCalled();
});

it.each([
  { name: "resumes committed full-capture pages", dirtyWhileQueued: false },
  {
    name: "restarts a queued capture after a current read",
    dirtyWhileQueued: true,
  },
])("$name and revalidates every saved ID", async ({ dirtyWhileQueued }) => {
  // Keep real signature checks and control the scheduling of page parsing.
  vi.spyOn(yielding, "yieldToHost").mockResolvedValue(undefined);
  const actual = await vi.importActual<typeof import("./artifact-reconcile")>(
    "./artifact-reconcile",
  );
  vi.mocked(reconcileArtifactDelta).mockImplementation(
    actual.reconcileArtifactDelta,
  );
  vi.mocked(reconcileArtifactCurrent).mockImplementation(
    actual.reconcileArtifactCurrent,
  );
  const taskId = (i: number) =>
    `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`;
  const ids = Array.from({ length: 250 }, (_, i) => taskId(i));
  const missing = new Set([taskId(7), taskId(180)]);
  const revoked = taskId(0);
  const revised = taskId(1);
  const author = keypair();
  const changes = ids
    .filter((id) => !missing.has(id))
    .map((artifactId) => ({
      type: "upsert",
      artifactId,
      event: signed(author, {
        kind: 45010,
        content: "{}",
        tags: [
          ["ar", "1"],
          ["d", artifactId],
          ["h", "22222222-2222-4222-8222-222222222222"],
          ["type", "test.task"],
          ["op", "create"],
        ],
      }),
    }));
  const original = changes.find((change) => change.artifactId === revised);
  if (!original) throw new Error("Missing fixture row");
  const replacement = signed(author, {
    kind: 45010,
    content: '{"updated":true}',
    tags: [
      ...original.event.tags.filter(([key]) => key !== "op"),
      ["op", "update"],
      ["prev", original.event.id],
    ],
  });
  const available = new Map(ids.map((id) => [id, true]));
  const revisions = new Map<string, string>();
  const pages: string[] = [];
  const revalidated: (readonly string[])[] = [];
  let busy = 4;
  const startedAt = "2026-10-21T22:00:01Z";
  let finishOtherCapture = () => {};
  const otherCapture = new Promise<void>((resolve) => {
    finishOtherCapture = resolve;
  });
  const request = async (filter: ArtifactIncrementalRequest) => {
    if (filter.query["#type"][0] === "test.other") {
      await otherCapture;
      return Response.json({
        version: 1,
        startedAt,
        overlapSeconds: 120,
        changes: [],
        nextCursor: null,
        checkpoint: "other",
      });
    }
    if ("action" in filter) {
      revalidated.push(filter.artifactIds);
      return Response.json({
        version: 1,
        startedAt,
        changes: filter.artifactIds.map((artifactId) => {
          if (artifactId === revised)
            return { type: "upsert", artifactId, event: replacement };
          const current = changes.find(
            (change) => change.artifactId === artifactId,
          );
          return (
            (artifactId === revoked ? undefined : current) ?? {
              type: "remove",
              artifactId,
            }
          );
        }),
      });
    }
    if ("checkpoint" in filter) {
      pages.push(filter.checkpoint);
      return Response.json(
        { code: "incremental_reset", reason: "policy_changed" },
        { status: 409 },
      );
    }
    const cursor = "cursor" in filter ? filter.cursor : "start";
    pages.push(cursor);
    if (cursor === "third" && busy-- > 0)
      return Response.json(
        { code: "incremental_unavailable" },
        { status: 503 },
      );
    const offset = cursor === "start" ? 0 : cursor === "second" ? 100 : 200;
    return Response.json({
      version: 1,
      startedAt,
      overlapSeconds: 120,
      changes: changes.slice(offset, offset + 100),
      nextCursor:
        cursor === "start" ? "second" : cursor === "second" ? "third" : null,
      checkpoint: cursor === "third" ? "next" : null,
    });
  };
  const h = setup(
    createArtifactIncrementalReader(request, verifyTestSignatures),
  );
  let checkpoint = JSON.stringify({
    protocol: "incremental-v1",
    checkpoint: "old",
  });
  const initial = checkpoint;
  let generation = 0;
  h.add(1, {
    checkpoint: async () => checkpoint,
    beginRefresh: async (source: string) => ({
      source,
      generation: String(++generation),
    }),
    get: async (id: string) => ({
      record: { current: { id: revisions.get(id) ?? "saved" } },
    }),
    knownIds: async ({ after }: { after?: string }) => {
      const offset = after === undefined ? 0 : ids.indexOf(after) + 1;
      return {
        ids: ids.slice(offset, offset + 100),
        next: ids[offset + 100] && ids[offset + 99],
      };
    },
    applyBatch: async (batch: ArtifactBatch) => {
      if (batch.refresh?.generation !== String(generation))
        throw new Error("Artifact refresh changed");
      for (const row of batch.records ?? [])
        revisions.set(row.id, row.revision.id);
      for (const update of batch.availability ?? []) {
        expect(update.expectedRevision).toBe(
          revisions.get(update.id) ?? "saved",
        );
        available.set(update.id, update.value.state === "available");
      }
    },
    setRefreshError: async () => {},
    completeRefresh: async (
      _refresh: unknown,
      write: { expected: string | null; next: string },
    ) => {
      expect(write.expected).toBe(checkpoint);
      checkpoint = write.next;
    },
  });
  if (dirtyWhileQueued) {
    await vi.advanceTimersByTimeAsync(3_000);
    h.add(
      1,
      {
        checkpoint: async () => null,
        beginRefresh: async (source: string) => ({
          source,
          generation: "other",
        }),
        knownIds: async () => ({ ids: [] }),
        completeRefresh: async () => {},
      },
      "other",
      "test.other",
    );
    h.confirmed(eventDto(original.event));
    await vi.advanceTimersByTimeAsync(4_000);
    finishOtherCapture();
    expect(checkpoint).toBe(initial);
    expect(revalidated.splice(0)).toEqual([[revised]]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pages.slice(6)).toEqual(["start", "second", "third", "third"]);
  } else {
    await vi.advanceTimersByTimeAsync(7_000);
    expect(checkpoint).toBe(initial);
    expect(revalidated).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pages).toEqual([
      "old",
      "start",
      "second",
      ...Array<string>(5).fill("third"),
    ]);
  }
  expect(ids.filter((id) => !available.get(id))).toEqual([revoked, ...missing]);
  expect(revisions.get(revised)).toBe(replacement.id);
  expect(revalidated).toEqual([
    ids.slice(0, 100),
    ids.slice(100, 200),
    ids.slice(200),
  ]);
  expect(checkpoint).toBe(
    JSON.stringify({ protocol: "incremental-v1", checkpoint: "next" }),
  );
});
it("keeps a current handle when an older in-flight version fails", async () => {
  const h = setup();
  let fail = () => {};
  vi.mocked(reconcileArtifactDelta).mockImplementationOnce(async () => {
    await new Promise<void>((_resolve, reject) => {
      fail = () => reject(new Error("Artifact collection version changed"));
    });
  });
  const old = h.add(1);
  await vi.advanceTimersByTimeAsync(0);
  const current = h.add(2);
  fail();
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(2);
  expect(vi.mocked(reconcileArtifactDelta).mock.calls[1]?.[1]).toBe(
    current.collection,
  );
  old.controller.abort();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(3);
  expect(navigator.locks.request).toHaveBeenCalledOnce();
});
it("keeps duplicate delayed hints behind an in-flight current read", async () => {
  const h = setup();
  h.add();
  await vi.advanceTimersByTimeAsync(0);
  let finish = () => {};
  vi.mocked(reconcileArtifactCurrent).mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
  });
  const event = eventDto(
    signed(keypair(), {
      kind: 45010,
      content: "{}",
      tags: [
        ["type", "test.task"],
        ["d", "task"],
      ],
    }),
  );
  h.confirmed(event);
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 50; i++) h.confirmed(event);
  expect(reconcileArtifactCurrent).toHaveBeenCalledOnce();
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcileArtifactCurrent).toHaveBeenCalledTimes(2);
  expect(reconcileArtifactDelta).toHaveBeenCalledOnce();
});
it("uses bounded current reads and requests a delta after live overflow", async () => {
  const h = setup();
  let finish = () => {};
  vi.mocked(reconcileArtifactDelta).mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
  });
  h.add();
  await vi.advanceTimersByTimeAsync(0);
  const key = keypair();
  for (let i = 0; i < 1002; i++)
    h.confirmed(
      eventDto(
        signed(key, {
          kind: 45010,
          content: "{}",
          tags: [
            ["type", "test.task"],
            ["d", `task-${i}`],
          ],
        }),
      ),
    );
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcileArtifactCurrent).toHaveBeenCalledTimes(10);
  expect(
    vi
      .mocked(reconcileArtifactCurrent)
      .mock.calls.every((call) => call[3].length <= 100),
  ).toBe(true);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(2);
}, 15_000); // This case signs and verifies 1,002 distinct live events.

it("keeps capacity backoff when a live read starts before the repair timer", async () => {
  const h = setup();
  h.add();
  await vi.advanceTimersByTimeAsync(30_000);
  vi.mocked(reconcileArtifactCurrent).mockRejectedValueOnce(
    new ArtifactIncrementalError("incremental_limit", "Large"),
  );
  const event = eventDto(
    signed(keypair(), {
      kind: 45010,
      content: "{}",
      tags: [
        ["type", "test.task"],
        ["d", "task"],
      ],
    }),
  );
  h.confirmed(event);
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcileArtifactCurrent).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(30_000);
  h.confirmed(event);
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcileArtifactCurrent).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reconcileArtifactCurrent).toHaveBeenCalledTimes(2);
});

it("keeps transient retry times under live hints and reports a persistent current failure", async () => {
  const h = setup();
  h.add();
  await vi.advanceTimersByTimeAsync(0);
  vi.mocked(reconcileArtifactCurrent).mockRejectedValue(
    new Error("Disconnected"),
  );
  const event = eventDto(
    signed(keypair(), {
      kind: 45010,
      content: "{}",
      tags: [
        ["type", "test.task"],
        ["d", "task"],
      ],
    }),
  );
  h.confirmed(event);
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 10; i++) {
    h.confirmed(event);
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(reconcileArtifactCurrent).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(500);
  expect(reconcileArtifactCurrent).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2000);
  expect(reconcileArtifactCurrent).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(4000);
  expect(reconcileArtifactCurrent).toHaveBeenCalledTimes(4);
  expect(vi.mocked(reconcileArtifactCurrent).mock.calls[3]?.[5]).toEqual({
    reportFailure: true,
  });
  expect(reconcileArtifactDelta).toHaveBeenCalledOnce();
});

it("keeps the periodic delta deadline under continuing live hints", async () => {
  const h = setup();
  h.add();
  await vi.advanceTimersByTimeAsync(0);
  const event = eventDto(
    signed(keypair(), {
      kind: 45010,
      content: "{}",
      tags: [
        ["type", "test.task"],
        ["d", "task"],
      ],
    }),
  );
  for (let i = 0; i < 6; i++) {
    await vi.advanceTimersByTimeAsync(9000);
    h.confirmed(event);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(reconcileArtifactDelta).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(6000);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(2);
});

it("keeps a failed delta retry round ahead of queued live reads", async () => {
  const h = setup();
  vi.mocked(reconcileArtifactDelta).mockRejectedValue(
    new Error("Disconnected"),
  );
  h.add();
  await vi.advanceTimersByTimeAsync(0);
  const event = eventDto(
    signed(keypair(), {
      kind: 45010,
      content: "{}",
      tags: [
        ["type", "test.task"],
        ["d", "task"],
      ],
    }),
  );
  h.confirmed(event);
  await vi.advanceTimersByTimeAsync(7000);
  expect(reconcileArtifactDelta).toHaveBeenCalledTimes(4);
  expect(vi.mocked(reconcileArtifactDelta).mock.calls[3]?.[4]).toMatchObject({
    reportFailure: true,
  });
  expect(reconcileArtifactCurrent).not.toHaveBeenCalled();
});

it("requests a current read from the existing outbox acceptance observer", async () => {
  const h = setup();
  h.add();
  await vi.advanceTimersByTimeAsync(0);
  h.accepted(
    signed(keypair(), {
      kind: 45010,
      content: "{}",
      tags: [
        ["type", "test.task"],
        ["d", "task"],
      ],
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(reconcileArtifactCurrent).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    "test.task",
    ["task"],
    expect.any(AbortSignal),
    expect.anything(),
  );
});
