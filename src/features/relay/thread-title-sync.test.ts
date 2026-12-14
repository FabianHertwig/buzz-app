import { createHash } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { EventTemplate } from "nostr-tools";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createRelaySession } from "./session";
import {
  browserOutboxStorage,
  createOutbox,
  type OutboxStorage,
  type OutgoingEvent,
  PublishNotSent,
  PublishRejected,
} from "./outbox";
import { acceptPublish } from "./receipt";
import type { ReadFilter, RelayEvent } from "./events";
import type { LiveCallbacks } from "./live";
import { foldMessages } from "./fold";
import {
  cachedRoster,
  keypair,
  roster,
  scriptedTransport,
  signed,
  threadWindowQuery,
} from "./testing";
import type {
  ThreadTitleSync,
  ThreadTitleSyncBroadcaster,
  ThreadTitleSyncHost,
  ThreadTitleSyncLock,
  ThreadTitleSyncStorage,
  ThreadTitleSyncWorkerFactory,
  ThreadTitleSyncWorkerPort,
} from "./thread-title-sync-types";
import {
  browserThreadTitleSyncStorage,
  createMemoryThreadTitleSyncStorage,
  purgeThreadTitleSyncStorage,
  THREAD_TITLE_SYNC_DB,
} from "./thread-title-sync-storage";
import {
  createInProcessThreadTitleSyncWorker,
  createThreadTitleSyncEngine,
  type WorkerInMessage,
  type WorkerOutMessage,
} from "./thread-title-sync-engine";
import { clearViewScope } from "../../shared/view-state";
import { ApiNotSent, ApiPaused } from "./http-admission";
import {
  browserThreadTitleSyncEpoch,
  createThreadTitleSync,
} from "./thread-title-sync";
import type { ThreadTitleSyncEpoch } from "./thread-title-sync-types";

const ORIGIN = "https://relay.example";
const CHANNEL = "channel-alpha";
const OTHER_CHANNEL = "channel-beta";
const emojiTag = [
  "emoji",
  "party",
  "https://relay.example/media/party.png",
] as const;
const imageIMeta = [
  "imeta",
  "url https://relay.example/media/shot.png",
  "m image/png",
  "dim 640x480",
  "filename shot.png",
] as const;

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function deferred<T = void>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMemoryBus() {
  const peers = new Set<{
    onmessage: ((event: { data: unknown }) => void) | null;
    closed: boolean;
  }>();
  return (): ThreadTitleSyncBroadcaster => {
    const peer = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      closed: false,
    };
    peers.add(peer);
    return {
      get onmessage() {
        return peer.onmessage;
      },
      set onmessage(fn) {
        peer.onmessage = fn;
      },
      postMessage(data: unknown) {
        if (peer.closed) return;
        for (const other of peers) {
          if (other !== peer && !other.closed)
            other.onmessage?.({ data: structuredClone(data) });
        }
      },
      close() {
        peer.closed = true;
        peers.delete(peer);
      },
    };
  };
}

function createMemoryLocks(): {
  lock: ThreadTitleSyncLock;
  held: ReadonlySet<string>;
} {
  const held = new Set<string>();
  const lock: ThreadTitleSyncLock = async (name, run) => {
    if (held.has(name)) return { acquired: false };
    held.add(name);
    try {
      return { acquired: true, value: await run() };
    } finally {
      held.delete(name);
    }
  };
  return { lock, held };
}

function matchesFilter(event: RelayEvent, filter: ReadFilter): boolean {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  for (const [key, values] of Object.entries(filter)) {
    if (!key.startsWith("#") || !Array.isArray(values)) continue;
    const tagName = key.slice(1);
    if (
      !event.tags.some(
        ([name, value]) => name === tagName && values.includes(value ?? ""),
      )
    )
      return false;
  }
  return true;
}

function makeHarness(
  options: {
    viewer?: ReturnType<typeof keypair>;
    relay?: ReturnType<typeof keypair>;
    origin?: string;
    storage?: ThreadTitleSyncStorage;
    outboxStorage?: OutboxStorage;
    partitionEpoch?: ThreadTitleSyncEpoch;
    bus?: () => ThreadTitleSyncBroadcaster;
    lock?: ThreadTitleSyncLock;
    history?: RelayEvent[];
    withHost?: boolean;
    cachedOnly?: boolean;
    cachedChannels?: readonly string[];
    stalledQuery?: boolean;
    onQuery?: (
      filters: readonly ReadFilter[],
      signal: AbortSignal,
      requestId: string,
      defaultQuery: () => Promise<RelayEvent[]>,
    ) => Promise<RelayEvent[]>;
    onForegroundQuery?: (
      filters: readonly ReadFilter[],
      defaultQuery: () => Promise<RelayEvent[]>,
    ) => Promise<RelayEvent[]>;
    onSign?: (
      template: EventTemplate,
      signal: AbortSignal,
      defaultSign: () => Promise<RelayEvent>,
    ) => Promise<RelayEvent>;
    onPublish?: (
      event: RelayEvent,
      signal: AbortSignal,
      defaultPublish: () => Promise<void>,
    ) => Promise<void>;
    onWriterPublish?: (
      event: RelayEvent,
      signal: AbortSignal,
      defaultPublish: () => Promise<void>,
    ) => Promise<void>;
    isNotSent?: (error: unknown) => boolean;
    now?: () => number;
    retryDelaysMs?: readonly number[];
    unknownRetransmitDelayMs?: number;
    multiWindowLeaseMs?: number;
    onClearCache?: () => Promise<void>;
  } = {},
) {
  const viewer = options.viewer ?? keypair();
  const relay = options.relay ?? keypair();
  const origin = options.origin ?? ORIGIN;
  const history = options.history ?? [];
  const storage =
    options.storage ??
    createMemoryThreadTitleSyncStorage(`${origin}:${viewer.pubkey}`);
  const bus = options.bus ?? createMemoryBus();
  const locks = options.lock
    ? { lock: options.lock, held: new Set<string>() }
    : createMemoryLocks();
  const foregroundQueries: ReadFilter[][] = [];
  const backgroundQueries: ReadFilter[][] = [];
  const signedEdits: RelayEvent[] = [];
  const publishCalls: RelayEvent[] = [];
  const outboxSaves: unknown[] = [];
  let stalledGate = options.stalledQuery ? deferred<void>() : undefined;
  let live: LiveCallbacks | undefined;

  const defaultQuery = async (filters: readonly ReadFilter[]) => {
    backgroundQueries.push([...filters]);
    if (stalledGate) await stalledGate.promise;
    return history.filter((event) =>
      filters.some((filter) => matchesFilter(event, filter)),
    );
  };

  const defaultPublish = async (event: RelayEvent) => {
    publishCalls.push(event);
    history.push(event);
  };

  const syncHost: ThreadTitleSyncHost = {
    kind: "native-ipc",
    async http(path, body, signal) {
      signal.throwIfAborted();
      if (path === "/query") {
        const filters = body as readonly ReadFilter[];
        const events = options.onQuery
          ? await options.onQuery(filters, signal, "query", () =>
              defaultQuery(filters),
            )
          : await defaultQuery(filters);
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(events),
        };
      }
      const event = body as RelayEvent;
      if (options.onPublish) {
        await options.onPublish(event, signal, () => defaultPublish(event));
      } else {
        await defaultPublish(event);
      }
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accepted: true, event_id: event.id }),
      };
    },
    async sign(template, signal) {
      signal.throwIfAborted();
      const defaultSign = async () => {
        const event = signed(viewer, template);
        signedEdits.push(event);
        return event;
      };
      return options.onSign
        ? options.onSign(template, signal, defaultSign)
        : defaultSign();
    },
    ...(options.isNotSent ? { isNotSent: options.isNotSent } : {}),
  };

  const wire = scriptedTransport(viewer.pubkey, relay.pubkey, {
    scope: origin,
  });

  const workerFactory: ThreadTitleSyncWorkerFactory = () =>
    createInProcessThreadTitleSyncWorker({
      storage,
      createBroadcaster: bus,
      lock: locks.lock,
      ...(options.now ? { now: options.now } : {}),
      ...(options.retryDelaysMs
        ? { retryDelaysMs: options.retryDelaysMs }
        : {}),
      ...(options.unknownRetransmitDelayMs !== undefined
        ? { unknownRetransmitDelayMs: options.unknownRetransmitDelayMs }
        : {}),
      ...(options.multiWindowLeaseMs !== undefined
        ? { multiWindowLeaseMs: options.multiWindowLeaseMs }
        : {}),
    });

  const transport = options.cachedOnly
    ? {
        ...wire.transport,
        subscribe: () => ({ update() {}, retry() {}, dispose() {} }),
      }
    : {
        ...wire.transport,
        query: async (
          filters: readonly ReadFilter[],
          _signal?: AbortSignal,
          _requestId?: string,
          priority?: "foreground" | "background",
        ) => {
          const run = async () => {
            if (priority !== "background") foregroundQueries.push([...filters]);
            else backgroundQueries.push([...filters]);
            return history.filter((event) =>
              filters.some((filter) => matchesFilter(event, filter)),
            );
          };
          if (priority !== "background" && options.onForegroundQuery) {
            return options.onForegroundQuery(filters, run);
          }
          return run();
        },
        ...(options.withHost === false
          ? {}
          : { threadTitleSyncHost: syncHost }),
        subscribe(callbacks: LiveCallbacks) {
          live = callbacks;
          return { update() {}, retry() {}, dispose() {} };
        },
        writer: {
          kinds: [9, 40003, 5],
          async sign(template: EventTemplate) {
            return signed(viewer, template);
          },
          async publish(event: RelayEvent, signal: AbortSignal) {
            const doPublish = async () => {
              history.push(event);
            };
            if (options.onWriterPublish) {
              await options.onWriterPublish(event, signal, doPublish);
            } else {
              await doPublish();
            }
          },
        },
      };

  const owner = createRelaySession(transport, {
    ...(options.cachedOnly
      ? {
          cachedOnly: true,
          prepared: true,
          ...(options.cachedChannels?.length
            ? {
                persistence: {
                  roster: cachedRoster(
                    relay.pubkey,
                    options.cachedChannels.map((id) =>
                      roster(relay, id, [viewer.pubkey]),
                    ),
                  ),
                  writeStartup: async () => {},
                  read: async () => [],
                  write: async () => {},
                  remove: async () => {},
                  retain: async () => {},
                  clear: async () => {},
                  close: () => {},
                },
              }
            : {}),
        }
      : options.onClearCache
        ? {
            persistence: {
              writeStartup: async () => {},
              read: async () => [],
              write: async () => {},
              remove: async () => {},
              retain: async () => {},
              clear: options.onClearCache,
              close: () => {},
            },
          }
        : {}),
    scope: origin,
    viewer: viewer.pubkey,
    ...(options.now ? { now: options.now } : {}),
    outboxStorage:
      options.outboxStorage ??
      (() => {
        let saved: readonly OutgoingEvent[] = [];
        return {
          load: () => saved,
          save: (next: readonly OutgoingEvent[]) => {
            saved = next;
            outboxSaves.push(next);
          },
        };
      })(),
    threadTitleSyncStorage: storage,
    ...(options.partitionEpoch
      ? { threadTitleSyncEpoch: options.partitionEpoch }
      : {}),
    threadTitleSyncBroadcaster: bus,
    ...(options.withHost === false
      ? {}
      : { threadTitleSyncWorker: workerFactory }),
  });
  disposables.push(() => owner.dispose());

  if (!options.cachedOnly) {
    assert.exists(live);
    live.state({ status: "connected", routes: [] });
    live.receive([roster(relay, CHANNEL, [viewer.pubkey])]);
  }

  return {
    viewer,
    relay,
    origin,
    history,
    storage,
    bus,
    locks,
    owner,
    session: owner.session,
    get live() {
      assert.exists(live);
      return live;
    },
    foregroundQueries,
    backgroundQueries,
    signedEdits,
    publishCalls,
    outboxSaves,
    unstall() {
      const gate = stalledGate;
      stalledGate = undefined;
      gate?.resolve();
    },
    stall() {
      stalledGate = deferred<void>();
    },
  };
}

function requireSync(h: ReturnType<typeof makeHarness>): {
  sync: ThreadTitleSync;
  set: NonNullable<ThreadTitleSync["set"]>;
} {
  const sync = h.session.messages.threadTitleSync;
  assert.exists(sync);
  const set = sync.set;
  assert.exists(set);
  return { sync, set };
}

describe("threadTitleSync", () => {
  it("commits locally before returning while relay is stalled with zero foreground relay ops, then confirms off-thread preserving text, emoji, and attachments", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content:
        "Release notes :party:\n\n![shot.png](<https://relay.example/media/shot.png>)",
      created_at: 100,
      tags: [["h", CHANNEL], [...emojiTag], [...imageIMeta]],
    });
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      stalledQuery: true,
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    await h.session.messages.threadTitleSync?.ready();

    const { sync, set } = requireSync(h);
    expect("snapshot" in sync).toBe(false);

    const listener = vi.fn();
    const stop = sync.subscribe(listener);
    h.foregroundQueries.length = 0;

    // Must commit durably and return immediately while relay is stalled.
    const receipt = await set({ id: root.id }, true);
    expect(receipt).toMatchObject({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: root.id,
      claimed: true,
      durability: "saved",
      status: "pending",
      revision: 1,
    });
    expect(receipt.operationId).toBeTruthy();
    expect(h.foregroundQueries).toEqual([]);
    expect(h.outboxSaves).toEqual([]);
    expect(listener).toHaveBeenCalled();

    // Reference-stable readback for useSyncExternalStore.
    const firstRead = sync.get(CHANNEL, root.id);
    const secondRead = sync.get(CHANNEL, root.id);
    expect(firstRead).toEqual(receipt);
    expect(Object.is(firstRead, secondRead)).toBe(true);

    // Unstall relay: worker syncs in background and confirms with preserved tags.
    h.unstall();
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });

    const confirmed = sync.get(CHANNEL, root.id);
    assert.exists(confirmed?.editId);
    expect(h.foregroundQueries).toEqual([]);
    expect(h.outboxSaves).toEqual([]);
    expect(h.publishCalls).toHaveLength(1);
    const published = h.publishCalls[0];
    assert.exists(published);
    expect(published.id).toBe(confirmed.editId);
    expect(published.kind).toBe(40003);
    expect(published.content).toBe(root.content.trim());
    expect(published.tags).toEqual(
      expect.arrayContaining([
        ["h", CHANNEL],
        ["e", root.id],
        [...emojiTag],
        [...imageIMeta],
        ["thread-title", "1"],
      ]),
    );
    stop();
  });

  it("rejects cleanly on local save failure without recording fake pending state or touching the relay", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Save failure test",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const baseStorage = createMemoryThreadTitleSyncStorage(
      `${ORIGIN}:${viewer.pubkey}`,
    );
    const failingStorage: ThreadTitleSyncStorage = {
      ...baseStorage,
      async saveLocalChoice() {
        throw new Error("QuotaExceededError");
      },
    };
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      storage: failingStorage,
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await expect(set({ id: root.id }, true)).rejects.toThrow(
      "QuotaExceededError",
    );
    expect(sync.get(CHANNEL, root.id)).toBeUndefined();
    expect(h.publishCalls).toEqual([]);
    expect(h.signedEdits).toEqual([]);
  });

  it("allows withdrawal before sync without waiting on a relay I/O lock and publishes zero edits when relay already matches", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Undo before sync",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const queryStarted = deferred<void>();
    const releaseQuery = deferred<void>();
    let firstQuery = true;
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      async onQuery(_filters, _signal, _id, run) {
        if (firstQuery) {
          firstQuery = false;
          queryStarted.resolve();
          await releaseQuery.promise;
        }
        return run();
      },
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // Start Claim; wait until background worker holds the sync lock in a stalled query.
    const claimReceipt = await set({ id: root.id }, true);
    expect(claimReceipt.revision).toBe(1);
    await queryStarted.promise;
    expect(h.locks.held.size).toBe(1);

    // Undo MUST commit immediately without waiting for the stalled relay lock.
    const undoReceipt = await set({ id: root.id }, false);
    expect(undoReceipt).toMatchObject({
      revision: 2,
      claimed: false,
      status: "pending",
      durability: "saved",
    });
    expect(sync.get(CHANNEL, root.id)).toEqual(undoReceipt);

    // Release stalled query: superseded claim must NOT be signed or published,
    // and Undo confirms with zero edits because relay already has threadTitle: false.
    releaseQuery.resolve();
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(sync.get(CHANNEL, root.id)?.claimed).toBe(false);
    expect(h.signedEdits).toEqual([]);
    expect(h.publishCalls).toEqual([]);
  });

  it("supports reload with cachedOnly readback (setter omitted) and resumes live sync even when the channel is not opened", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Survives reload",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const sharedStorage = createMemoryThreadTitleSyncStorage(
      `${ORIGIN}:${viewer.pubkey}`,
    );
    const first = makeHarness({
      viewer,
      relay,
      history: [root],
      storage: sharedStorage,
      stalledQuery: true,
    });
    first.live.receive([root], { phase: "live", channelId: CHANNEL });
    const firstSync = requireSync(first);
    await firstSync.sync.ready();
    const saved = await firstSync.set({ id: root.id }, true);
    expect(saved.status).toBe("pending");

    // Dispose first session (simulates reload / session replacement).
    const firstListener = vi.fn();
    firstSync.sync.subscribe(firstListener);
    first.owner.dispose();
    expect(firstSync.sync.get(CHANNEL, root.id)).toBeUndefined();
    expect(firstListener).toHaveBeenCalled();

    // Cached-only session without cached channel roster restricts readback and omits set().
    const cachedNoRoster = makeHarness({
      viewer,
      relay,
      history: [],
      storage: sharedStorage,
      cachedOnly: true,
    });
    expect(
      cachedNoRoster.session.messages.threadTitleSync?.set,
    ).toBeUndefined();
    await cachedNoRoster.session.messages.threadTitleSync?.ready();
    expect(
      cachedNoRoster.session.messages.threadTitleSync?.get(CHANNEL, root.id),
    ).toBeUndefined();
    cachedNoRoster.owner.dispose();

    // Cached-only session WITH restored cached channel membership reads back the authorized record (setter still omitted).
    const cachedWithRoster = makeHarness({
      viewer,
      relay,
      history: [],
      storage: sharedStorage,
      cachedOnly: true,
      cachedChannels: [CHANNEL],
    });
    expect(
      cachedWithRoster.session.messages.threadTitleSync?.set,
    ).toBeUndefined();
    await cachedWithRoster.owner.restore();
    expect(
      cachedWithRoster.session.messages.threadTitleSync?.get(CHANNEL, root.id),
    ).toMatchObject({
      operationId: saved.operationId,
      claimed: true,
      status: "pending",
    });
    cachedWithRoster.owner.dispose();

    // Live session after reload WITHOUT opening CHANNEL window or loading `root` locally:
    const restored = makeHarness({
      viewer,
      relay,
      history: [root],
      storage: sharedStorage,
    });
    const restoredSync = requireSync(restored).sync;
    await restoredSync.ready();
    await vi.waitFor(() => {
      expect(restoredSync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(restored.publishCalls).toHaveLength(1);
    expect(restored.foregroundQueries).toEqual([]);
  });

  it("coordinates two windows via BroadcastChannel and sync locks without duplicate relay I/O or blocking cross-window Undo", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Two windows",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const sharedStorage = createMemoryThreadTitleSyncStorage(
      `${ORIGIN}:${viewer.pubkey}`,
    );
    const bus = createMemoryBus();
    const locks = createMemoryLocks();
    const queryStarted = deferred<void>();
    const releaseQuery = deferred<void>();
    let queryCount = 0;

    const makeWin = () =>
      makeHarness({
        viewer,
        relay,
        history: [root],
        storage: sharedStorage,
        bus,
        lock: locks.lock,
        async onQuery(_filters, _signal, _id, run) {
          queryCount++;
          if (queryCount === 1) {
            queryStarted.resolve();
            await releaseQuery.promise;
          }
          return run();
        },
      });

    const winA = makeWin();
    const winB = makeWin();
    winA.live.receive([root], { phase: "live", channelId: CHANNEL });
    winB.live.receive([root], { phase: "live", channelId: CHANNEL });
    const syncA = requireSync(winA);
    const syncB = requireSync(winB);
    await syncA.sync.ready();
    await syncB.sync.ready();

    // Window A claims while stalled.
    const claim = await syncA.set({ id: root.id }, true);
    await queryStarted.promise;

    // Window B observes Window A's saved pending choice immediately via BroadcastChannel.
    await vi.waitFor(() => {
      expect(syncB.sync.get(CHANNEL, root.id)).toMatchObject({
        operationId: claim.operationId,
        claimed: true,
        status: "pending",
      });
    });

    // Window B saves Undo immediately while Window A holds the sync lock.
    const undo = await syncB.set({ id: root.id }, false);
    expect(undo.revision).toBe(2);
    expect(undo.claimed).toBe(false);

    // Window A immediately reflects Undo via BroadcastChannel.
    await vi.waitFor(() => {
      expect(syncA.sync.get(CHANNEL, root.id)).toMatchObject({
        operationId: undo.operationId,
        claimed: false,
        status: "pending",
      });
    });

    releaseQuery.resolve();
    await vi.waitFor(() => {
      expect(syncA.sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
      expect(syncB.sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(winA.publishCalls).toEqual([]);
    expect(winB.publishCalls).toEqual([]);
  });

  it("preserves newer remote edits, custom emoji, and attachments without stale rollback, and refuses deleted or agent-owner-edited messages", async () => {
    const viewer = keypair();
    const relay = keypair();
    const ownerKey = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Original body",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const newerEdit = signed(viewer, {
      kind: 40003,
      content: "  Updated on phone :party:  ",
      created_at: 150,
      tags: [["h", CHANNEL], ["e", root.id], [...emojiTag], [...imageIMeta]],
    });
    const deletedRoot = signed(viewer, {
      kind: 9,
      content: "Will be deleted",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const deletedEvent = signed(viewer, {
      kind: 5,
      content: "",
      created_at: 140,
      tags: [["e", deletedRoot.id]],
    });
    const agentEditedRoot = signed(viewer, {
      kind: 9,
      content: "Agent post",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const ownerAttestation = [
      "auth",
      ownerKey.pubkey,
      "",
      bytesToHex(
        schnorr.sign(
          createHash("sha256")
            .update(`nostr:agent-auth:${viewer.pubkey}:`)
            .digest(),
          ownerKey.secret,
        ),
      ),
    ];
    const agentProfile = signed(viewer, {
      kind: 0,
      content: JSON.stringify({ name: "agent" }),
      created_at: 100,
      tags: [ownerAttestation],
    });
    const ownerEdit = signed(ownerKey, {
      kind: 40003,
      content: "Edited by human owner",
      created_at: 160,
      tags: [
        ["h", CHANNEL],
        ["e", agentEditedRoot.id],
      ],
    });

    const h = makeHarness({
      viewer,
      relay,
      history: [
        root,
        newerEdit,
        deletedRoot,
        deletedEvent,
        agentEditedRoot,
        agentProfile,
        ownerEdit,
      ],
      stalledQuery: true,
    });
    // Local window only knows the original messages, not the remote edits/deletes.
    h.live.receive([root, deletedRoot, agentEditedRoot], {
      phase: "live",
      channelId: CHANNEL,
    });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await set({ id: root.id }, true);
    await set({ id: deletedRoot.id }, true);
    await set({ id: agentEditedRoot.id }, true);

    h.unstall();
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
      expect(sync.get(CHANNEL, deletedRoot.id)?.status).toBe("refused");
      expect(sync.get(CHANNEL, agentEditedRoot.id)?.status).toBe("refused");
    });

    // Newer remote edit preserved in published claim; deleted and owner-edited refused without publishing.
    expect(h.publishCalls).toHaveLength(1);
    const claim = h.publishCalls[0];
    assert.exists(claim);
    expect(claim.content).toBe("Updated on phone :party:");
    expect(claim.created_at).toBeGreaterThan(newerEdit.created_at);
    expect(claim.tags).toEqual(
      expect.arrayContaining([
        ["h", CHANNEL],
        ["e", root.id],
        [...emojiTag],
        [...imageIMeta],
        ["thread-title", "1"],
      ]),
    );
    expect(sync.get(CHANNEL, deletedRoot.id)?.error).toMatch(/deleted/i);
    expect(sync.get(CHANNEL, agentEditedRoot.id)?.error).toMatch(
      /someone else/i,
    );
  });

  it("handles uncertain delivery without duplicate edits and independently recovers prior uncertain edits even after a newer opposite choice", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Uncertain delivery",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });

    let firstPublishEvent: RelayEvent | undefined;
    let publishAttempt = 0;
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      async onPublish(event, _signal, defaultPublish) {
        publishAttempt++;
        if (publishAttempt === 1) {
          firstPublishEvent = event;
          // Simulate ambiguous drop after wire send: relay did NOT ack, and
          // event has NOT landed yet.
          throw new Error("Relay delivery could not be confirmed (504)");
        }
        return defaultPublish();
      },
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("unknown");
    });
    assert.exists(firstPublishEvent);
    expect(sync.get(CHANNEL, root.id)?.editId).toBe(firstPublishEvent.id);
    expect(publishAttempt).toBe(1);

    // User saves a newer opposite choice (Undo) while E1 is STILL unknown and
    // has NOT yet landed on the relay.
    const undo = await set({ id: root.id }, false);
    expect(undo.revision).toBe(2);
    expect(undo.claimed).toBe(false);

    // Undo MUST NOT short-circuit as a no-op while E1 (claimed: true) is still
    // uncertain; it publishes E2 with created_at > E1.created_at.
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(publishAttempt).toBe(2);
    const secondPublishEvent = h.publishCalls[0];
    assert.exists(secondPublishEvent);
    expect(secondPublishEvent.tags).toContainEqual(["thread-title", "0"]);
    expect(secondPublishEvent.created_at).toBeGreaterThan(
      firstPublishEvent.created_at,
    );

    // Now suppose E1 finally lands late on the relay. Independent recovery must
    // prune E1 without rolling back the newer confirmed choice E2.
    h.history.push(firstPublishEvent);
    // Folding all events guarantees E2 beats late-arriving E1.
    const folded = foldMessages(CHANNEL, relay.pubkey, [
      root,
      firstPublishEvent,
      secondPublishEvent,
    ]).find((row) => row.id === root.id);
    expect(folded?.threadTitle).toBeUndefined();
    expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    expect(sync.get(CHANNEL, root.id)?.claimed).toBe(false);
    expect(sync.get(CHANNEL, root.id)?.editId).toBe(secondPublishEvent.id);
  });

  it("reconciles an unknown delivery to confirmed once it appears on relay without publishing a duplicate, including after a repeated same-claim save", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Unknown then confirmed",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    let droppedEvent: RelayEvent | undefined;
    let publishCount = 0;
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      async onPublish(event) {
        publishCount++;
        droppedEvent = event;
        throw new Error("Connection reset after send");
      },
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("unknown");
    });
    assert.exists(droppedEvent);
    expect(publishCount).toBe(1);

    // Repeating the same claim while E1 is uncertain reuses E1 instead of publishing a duplicate edit.
    const repeat = await set({ id: root.id }, true);
    expect(repeat.revision).toBe(2);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("unknown");
      expect(sync.get(CHANNEL, root.id)?.editId).toBe(droppedEvent?.id);
    });
    expect(publishCount).toBe(1);

    // Relay actually accepted the event; next reconnect/recovery readback finds it and confirms revision 2.
    h.history.push(droppedEvent);
    h.live.state({ status: "retrying", routes: [] });
    h.live.state({ status: "connected", routes: [] });

    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(sync.get(CHANNEL, root.id)?.editId).toBe(droppedEvent.id);
    expect(sync.get(CHANNEL, root.id)?.revision).toBe(2);
    // Zero duplicate publish.
    expect(publishCount).toBe(1);
  });

  it("retries PublishNotSent cleanly and marks PublishRejected as refused", async () => {
    const viewer = keypair();
    const relay = keypair();
    const retryRoot = signed(viewer, {
      kind: 9,
      content: "Retry after not sent",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const refusedRoot = signed(viewer, {
      kind: 9,
      content: "Refused by relay",
      created_at: 101,
      tags: [["h", CHANNEL]],
    });

    let retryAttempts = 0;
    const h = makeHarness({
      viewer,
      relay,
      history: [retryRoot, refusedRoot],
      async onPublish(event, _signal, defaultPublish) {
        const target = event.tags.find(([n]) => n === "e")?.[1];
        if (target === refusedRoot.id)
          throw new PublishRejected("restricted: channel archived");
        retryAttempts++;
        if (retryAttempts === 1) throw new PublishNotSent("offline");
        return defaultPublish();
      },
    });
    h.live.receive([retryRoot, refusedRoot], {
      phase: "live",
      channelId: CHANNEL,
    });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await set({ id: refusedRoot.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, refusedRoot.id)?.status).toBe("refused");
    });
    expect(sync.get(CHANNEL, refusedRoot.id)?.error).toBe(
      "The relay refused this thread-title update",
    );

    await set({ id: retryRoot.id }, true);
    await vi.waitFor(() => {
      expect(retryAttempts).toBe(1);
    });
    expect(sync.get(CHANNEL, retryRoot.id)?.status).toBe("pending");

    // Reconnect triggers immediate retry and succeeds.
    h.live.state({ status: "retrying", routes: [] });
    h.live.state({ status: "connected", routes: [] });
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, retryRoot.id)?.status).toBe("confirmed");
    });
    expect(retryAttempts).toBe(2);
  });

  it("restricts readback to authorized community/viewer/channel, invalidates on access loss, omits setter without off-thread host, and preserves setThreadTitle", async () => {
    const viewer = keypair();
    const other = keypair();
    const relay = keypair();
    const own = signed(viewer, {
      kind: 9,
      content: "Own message",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const reply = signed(viewer, {
      kind: 9,
      content: "A reply",
      created_at: 101,
      tags: [
        ["h", CHANNEL],
        ["e", own.id, "", "root"],
        ["e", own.id, "", "reply"],
      ],
    });
    const theirs = signed(other, {
      kind: 9,
      content: "Someone else",
      created_at: 102,
      tags: [["h", CHANNEL]],
    });
    const details = signed(viewer, {
      kind: 9,
      content: "Long writeup",
      created_at: 103,
      tags: [
        ["h", CHANNEL],
        ["audience", "details"],
      ],
    });
    const structured = signed(viewer, {
      kind: 9,
      content: "Card",
      created_at: 104,
      tags: [
        ["h", CHANNEL],
        ["message-data", '{"type":"card"}'],
      ],
    });

    const h = makeHarness({
      viewer,
      relay,
      history: [own, reply, theirs, details, structured],
      stalledQuery: true,
    });
    h.live.receive([own, reply, theirs, details, structured], {
      phase: "live",
      channelId: CHANNEL,
    });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // Local eligibility & authority checks reject invalid targets immediately.
    await expect(set({ id: reply.id }, true)).rejects.toThrow();
    await expect(set({ id: theirs.id }, true)).rejects.toThrow();
    await expect(set({ id: details.id }, true)).rejects.toThrow();
    await expect(set({ id: structured.id }, true)).rejects.toThrow();
    await expect(set({ id: structured.id }, false)).rejects.toThrow();

    await set({ id: own.id }, true);
    expect(sync.get(CHANNEL, own.id)?.status).toBe("pending");
    // Bound to channelId: querying with another channelId returns undefined.
    expect(sync.get(OTHER_CHANNEL, own.id)).toBeUndefined();

    // Access loss immediately invalidates readback and notifies subscribers.
    const invalidated = vi.fn();
    sync.subscribe(invalidated);
    h.live.receive([
      roster(relay, CHANNEL, [], Math.floor(Date.now() / 1000) + 1),
    ]);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, own.id)).toBeUndefined();
    });
    expect(invalidated).toHaveBeenCalled();

    // Transport without off-thread sync host omits threadTitleSync.set, while
    // preserving existing setThreadTitle.
    const noWorker = makeHarness({
      viewer,
      relay,
      history: [own],
      withHost: false,
    });
    noWorker.live.receive([own], { phase: "live", channelId: CHANNEL });
    expect(noWorker.session.messages.threadTitleSync?.set).toBeUndefined();
    expect(typeof noWorker.session.messages.setThreadTitle).toBe("function");
    const legacyId = await noWorker.session.messages.setThreadTitle(own, true);
    expect(legacyId).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps buzz-outbox-v2 strictly untouched so Beta and Stable outbox decoding remain mutually compatible", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Beta Stable isolation",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const outboxRecords: unknown[] = [];
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      stalledQuery: true,
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();
    await set({ id: root.id }, true);

    // Zero writes to buzz-outbox-v2 while pending or after confirm.
    expect(h.outboxSaves).toEqual([]);
    h.unstall();
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(h.outboxSaves).toEqual([]);

    // Stable outbox loads cleanly with zero invalid-event errors.
    const stableOutbox = createOutbox(
      viewer.pubkey,
      {
        sign: async (event) => signed(viewer, event),
        publish: async () => {},
      },
      { load: () => outboxRecords as never, save: () => {} },
    );
    disposables.push(() => stableOutbox.dispose());
    await expect(stableOutbox.outbox.ready()).resolves.toBeUndefined();
  });

  function installStubIndexedDb() {
    const tables = new Map<string, Map<string, Record<string, unknown>>>();
    const openConnections: Array<{
      onversionchange: (() => void) | null;
      onclose: (() => void) | null;
      closed: boolean;
      close: () => void;
    }> = [];
    const encodeKey = (key: unknown) => JSON.stringify(key);
    const makeIdb = () => ({
      async databases() {
        return [...tables.keys()].map((name) => ({ name, version: 1 }));
      },
      open(name: string) {
        const req: {
          result: unknown;
          error: unknown;
          onupgradeneeded: (() => void) | null;
          onsuccess: (() => void) | null;
          onerror: (() => void) | null;
          onblocked: (() => void) | null;
        } = {
          result: undefined,
          error: null,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          const isNew = !tables.has(name);
          let rows = tables.get(name);
          if (!rows) {
            rows = new Map();
            tables.set(name, rows);
          }
          const stores = new Set<string>(
            isNew ? [] : name === "buzz-outbox-v2" ? ["events"] : ["records"],
          );
          const conn = {
            onversionchange: null as (() => void) | null,
            onclose: null as (() => void) | null,
            closed: false,
            objectStoreNames: {
              contains: (storeName: string) => stores.has(storeName),
            },
            createObjectStore(storeName: string) {
              stores.add(storeName);
              return { createIndex: () => ({}) };
            },
            close() {
              conn.closed = true;
            },
            transaction() {
              if (conn.closed) {
                const err = new Error("The database connection is closing.");
                err.name = "InvalidStateError";
                throw err;
              }
              const tx: {
                oncomplete: (() => void) | null;
                onabort: (() => void) | null;
                onerror: (() => void) | null;
                error: unknown;
                abort: () => void;
                objectStore: () => unknown;
              } = {
                oncomplete: null,
                onabort: null,
                onerror: null,
                error: null,
                abort() {
                  queueMicrotask(() => tx.onabort?.());
                },
                objectStore(storeName?: string) {
                  const makeReq = <T>(value: T) => {
                    const r: {
                      result: T;
                      onsuccess: (() => void) | null;
                    } = { result: value, onsuccess: null };
                    queueMicrotask(() => r.onsuccess?.());
                    return r;
                  };
                  return {
                    get(key: [string, string]) {
                      if (storeName === "partitions") return makeReq(true);
                      return makeReq(rows.get(encodeKey(key)));
                    },
                    put(value: Record<string, unknown>) {
                      if (storeName === "partitions") return makeReq(undefined);
                      const key = [
                        String(value.scope),
                        String(value.messageId ?? value.id),
                      ];
                      rows.set(encodeKey(key), structuredClone(value));
                      return makeReq(key);
                    },
                    delete(key: [string, string]) {
                      rows.delete(encodeKey(key));
                      return makeReq(undefined);
                    },
                    index() {
                      return {
                        getAll(range: { only: string }) {
                          const matches = [...rows.values()]
                            .filter((row) => row.scope === range.only)
                            .map((row) => structuredClone(row));
                          return makeReq(matches);
                        },
                        getAllKeys(range: { only: string }) {
                          const matches = [...rows.values()]
                            .filter((row) => row.scope === range.only)
                            .map((row) => [
                              String(row.scope),
                              String(row.messageId),
                            ]);
                          return makeReq(matches);
                        },
                        count(range: { only: string }) {
                          const matches = [...rows.values()].filter(
                            (row) => row.scope === range.only,
                          );
                          return makeReq(matches.length);
                        },
                      };
                    },
                  };
                },
              };
              // Complete after microtask request callbacks finish.
              setTimeout(() => tx.oncomplete?.(), 0);
              return tx;
            },
          };
          openConnections.push(conn);
          req.result = conn;
          if (isNew) req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
    });
    vi.stubGlobal("indexedDB", makeIdb());
    vi.stubGlobal("IDBKeyRange", { only: (only: string) => ({ only }) });
    return { tables, openConnections, encodeKey };
  }

  it("purges only the departing partition and reopens the same browser storage handle after close (in-memory IndexedDB stub)", async () => {
    const { tables, openConnections } = installStubIndexedDb();

    const viewerA = keypair().pubkey;
    const viewerB = keypair().pubkey;
    const otherOrigin = "https://other.example";
    const msgId = "c".repeat(64);
    const departingScope = `${ORIGIN}:${viewerA}`;
    const otherViewerScope = `${ORIGIN}:${viewerB}`;
    const otherCommunityScope = `${otherOrigin}:${viewerA}`;

    const departingStore = browserThreadTitleSyncStorage(departingScope);
    const otherViewerStore = browserThreadTitleSyncStorage(otherViewerScope);
    const otherCommunityStore =
      browserThreadTitleSyncStorage(otherCommunityScope);

    await departingStore.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewerA,
      channelId: CHANNEL,
      messageId: msgId,
      claimed: true,
      now: 1000,
    });
    const otherViewerConnIndex = openConnections.length;
    await otherViewerStore.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewerB,
      channelId: CHANNEL,
      messageId: msgId,
      claimed: true,
      now: 1000,
    });
    const otherViewerConn = openConnections[otherViewerConnIndex];
    assert.exists(otherViewerConn);
    await otherCommunityStore.saveLocalChoice({
      origin: otherOrigin,
      viewer: viewerA,
      channelId: CHANNEL,
      messageId: msgId,
      claimed: false,
      now: 1000,
    });

    expect(tables.has(THREAD_TITLE_SYNC_DB)).toBe(true);
    await purgeThreadTitleSyncStorage(departingScope);

    expect(await departingStore.loadAll()).toEqual([]);
    expect(await otherViewerStore.loadAll()).toHaveLength(1);
    expect(await otherCommunityStore.loadAll()).toHaveLength(1);

    // Unexpected connection close on otherViewerStore's own handle resets its
    // cached DB so subsequent reads through the SAME store reopen cleanly.
    const countBeforeOnClose = openConnections.length;
    otherViewerConn.close();
    otherViewerConn.onclose?.();
    const reopened = await otherViewerStore.loadAll();
    expect(reopened).toHaveLength(1);
    expect(openConnections.length).toBe(countBeforeOnClose + 1);

    // Even a programmatic close without an onclose event recovers via reopen on
    // the SAME store handle when db.transaction throws InvalidStateError.
    const secondOtherViewerConn = openConnections[openConnections.length - 1];
    assert.exists(secondOtherViewerConn);
    const countBeforeSilentClose = openConnections.length;
    secondOtherViewerConn.close();
    const savedAfterClose = await otherViewerStore.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewerB,
      channelId: CHANNEL,
      messageId: msgId,
      claimed: false,
      now: 2000,
    });
    expect(savedAfterClose.revision).toBe(2);
    expect(openConnections.length).toBe(countBeforeSilentClose + 1);
  });

  it("recovers a crash between recordPrePublish and wire send by reconstructing and publishing the exact same edit ID without storing plaintext", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Crash before send SECRET_CRASH_MARKER",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const storage = createMemoryThreadTitleSyncStorage(scope);

    // Simulate a prior process that saved a local choice, signed E1, committed
    // recordPrePublish (storing only bound IDs + sig, never plaintext), and
    // crashed BEFORE sending E1 over the wire.
    const saved = await storage.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: root.id,
      claimed: true,
      now: 10_000,
    });
    const preSigned = signed(viewer, {
      kind: 40003,
      content: "Crash before send SECRET_CRASH_MARKER",
      created_at: 101,
      tags: [
        ["h", CHANNEL],
        ["e", root.id],
        ["thread-title", "1"],
        ["client-id", saved.operationId],
      ],
    });
    const pre = await storage.recordPrePublish({
      messageId: root.id,
      operationId: saved.operationId,
      editId: preSigned.id,
      createdAt: preSigned.created_at,
      claimed: true,
      sig: preSigned.sig,
      now: 10_001,
    });
    expect(pre.superseded).toBe(false);
    // Stored row never holds message plaintext or signedEvent.
    const rawPrePublish = JSON.stringify(await storage.get(root.id));
    expect(rawPrePublish).not.toContain("SECRET_CRASH_MARKER");
    expect(rawPrePublish).not.toContain("signedEvent");

    // Reloaded live session: relay does NOT have preSigned yet (within 15m send window).
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      storage,
      now: () => 102_000,
    });
    const { sync } = requireSync(h);
    await sync.ready();
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });

    // Published the exact same signed event ID (zero duplicate IDs), and cleared
    // uncertainEdits once confirmed.
    expect(h.publishCalls).toHaveLength(1);
    expect(h.publishCalls[0]?.id).toBe(preSigned.id);
    expect(sync.get(CHANNEL, root.id)?.editId).toBe(preSigned.id);
    const storedAfter = await storage.get(root.id);
    expect(storedAfter?.uncertainEdits).toBeUndefined();
  });

  it("stores no plaintext or attachment metadata during an uncertain send, recovers same ID on reload, keeps unverifiable changed-content sends uncertain, and handles Undo and purge", async () => {
    const viewer = keypair();
    const relay = keypair();
    const textMarker1 = "SYNTHETIC_PLAINTEXT_MARKER_9481";
    const imetaMarker1 = "SYNTHETIC_IMETA_MARKER_7329";
    const textMarker2 = "SYNTHETIC_PLAINTEXT_MARKER_5512";
    const imetaMarker2 = "SYNTHETIC_IMETA_MARKER_8844";
    const msg1 = signed(viewer, {
      kind: 9,
      content: `First ${textMarker1}`,
      created_at: 100,
      tags: [
        ["h", CHANNEL],
        [
          "imeta",
          `url https://media.example/${imetaMarker1}.png`,
          "m image/png",
          `x ${"a".repeat(64)}`,
        ],
      ],
    });
    const msg2 = signed(viewer, {
      kind: 9,
      content: `Second ${textMarker2}`,
      created_at: 100,
      tags: [
        ["h", CHANNEL],
        [
          "imeta",
          `url https://media.example/${imetaMarker2}.png`,
          "m image/png",
          `x ${"b".repeat(64)}`,
        ],
      ],
    });

    // Part 1: Uncertain send (dropped before relay stores it) -> raw IndexedDB
    // row has no message text or attachment metadata -> reload reconstructs the
    // exact same ID.
    const { tables, encodeKey } = installStubIndexedDb();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const storage1 = browserThreadTitleSyncStorage(scope);
    let clock = 50_000;
    let dropPublish = true;
    const history: RelayEvent[] = [msg1, msg2];
    const h1 = makeHarness({
      viewer,
      relay,
      history,
      storage: storage1,
      now: () => clock,
      onPublish: async (_event, _signal, defaultPublish) => {
        if (dropPublish) throw new Error("socket reset before ack");
        await defaultPublish();
      },
    });
    h1.live.receive([msg1, msg2], { phase: "live", channelId: CHANNEL });
    const { sync: sync1, set: set1 } = requireSync(h1);
    await sync1.ready();

    await set1({ id: msg1.id }, true);
    await vi.waitFor(() => {
      expect(sync1.get(CHANNEL, msg1.id)?.status).toBe("unknown");
    });
    const firstEditId = sync1.get(CHANNEL, msg1.id)?.editId;
    assert.exists(firstEditId);

    const rawRow1 = tables
      .get(THREAD_TITLE_SYNC_DB)
      ?.get(encodeKey([scope, msg1.id]));
    assert.exists(rawRow1);
    const serialized1 = JSON.stringify(rawRow1);
    expect(serialized1).not.toContain(textMarker1);
    expect(serialized1).not.toContain(imetaMarker1);
    expect(serialized1).not.toContain("media.example");
    expect(serialized1).not.toContain("signedEvent");
    expect(serialized1).not.toContain('"content"');
    expect(serialized1).not.toContain('"tags"');

    // Reload after grace window with relay content unchanged -> same editId
    // reconstructed from live relay state + stored sig, zero duplicate IDs.
    h1.owner.dispose();
    dropPublish = false;
    clock += 10_000;
    const h1Reload = makeHarness({
      viewer,
      relay,
      history,
      storage: browserThreadTitleSyncStorage(scope),
      now: () => clock,
    });
    const { sync: sync1Reload } = requireSync(h1Reload);
    await sync1Reload.ready();
    await vi.waitFor(() => {
      expect(sync1Reload.get(CHANNEL, msg1.id)?.status).toBe("confirmed");
    });
    expect(h1Reload.publishCalls).toHaveLength(1);
    expect(h1Reload.publishCalls[0]?.id).toBe(firstEditId);
    expect(h1Reload.publishCalls[0]?.content).toContain(textMarker1);
    expect(JSON.stringify(h1Reload.publishCalls[0]?.tags)).toContain(
      imetaMarker1,
    );
    expect(sync1Reload.get(CHANNEL, msg1.id)?.editId).toBe(firstEditId);
    h1Reload.owner.dispose();

    // Part 2: Uncertain send on msg2 -> relay content changes before reload ->
    // earlier send cannot be verified and MUST remain uncertain (no duplicate
    // edit published), then Undo saves cleanly against the changed content and
    // purge removes the partition record.
    const storage2 = browserThreadTitleSyncStorage(scope);
    dropPublish = true;
    const h2 = makeHarness({
      viewer,
      relay,
      history,
      storage: storage2,
      now: () => clock,
      onPublish: async (_event, _signal, defaultPublish) => {
        if (dropPublish) throw new Error("socket reset before ack");
        await defaultPublish();
      },
    });
    h2.live.receive([msg2], { phase: "live", channelId: CHANNEL });
    const { sync: sync2, set: set2 } = requireSync(h2);
    await sync2.ready();

    await set2({ id: msg2.id }, true);
    await vi.waitFor(() => {
      expect(sync2.get(CHANNEL, msg2.id)?.status).toBe("unknown");
    });
    const uncertainEditId = sync2.get(CHANNEL, msg2.id)?.editId;
    assert.exists(uncertainEditId);

    const rawRow2 = tables
      .get(THREAD_TITLE_SYNC_DB)
      ?.get(encodeKey([scope, msg2.id]));
    assert.exists(rawRow2);
    const serialized2 = JSON.stringify(rawRow2);
    expect(serialized2).not.toContain(textMarker2);
    expect(serialized2).not.toContain(imetaMarker2);
    expect(serialized2).not.toContain("signedEvent");

    const savedRow2 = await storage2.get(msg2.id);
    // Another client edits msg2's content on the relay after the uncertain send.
    const changedContent = "Updated content from another device";
    const remoteEdit = signed(viewer, {
      kind: 40003,
      content: changedContent,
      created_at: (savedRow2?.uncertainEdits?.[0]?.createdAt ?? 200) + 5,
      tags: [
        ["h", CHANNEL],
        ["e", msg2.id],
        ["thread-title", "1"],
      ],
    });
    history.push(remoteEdit);

    // Reload after grace window: reconstruction hash no longer matches
    // uncertainEditId, so engine keeps the unverifiable earlier send uncertain
    // and publishes ZERO edits.
    h2.owner.dispose();
    dropPublish = false;
    clock += 10_000;
    const h2Reload = makeHarness({
      viewer,
      relay,
      history,
      storage: browserThreadTitleSyncStorage(scope),
      now: () => clock,
    });
    h2Reload.live.receive([msg2, remoteEdit], {
      phase: "live",
      channelId: CHANNEL,
    });
    const { sync: sync2Reload, set: set2Reload } = requireSync(h2Reload);
    await sync2Reload.ready();
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(h2Reload.publishCalls).toHaveLength(0);
    expect(sync2Reload.get(CHANNEL, msg2.id)).toMatchObject({
      status: "unknown",
      editId: uncertainEditId,
    });
    expect(
      (await storage2.get(msg2.id))?.uncertainEdits?.map((e) => e.editId),
    ).toEqual([uncertainEditId]);

    // Saving Undo publishes a fresh withdrawal preserving the changed content
    // (still without persisting message text in storage) and keeps the
    // unverifiable earlier send tracked independently until observed/retired.
    const undoReceipt = await set2Reload({ id: msg2.id }, false);
    expect(undoReceipt).toMatchObject({
      claimed: false,
      revision: 2,
      durability: "saved",
      status: "pending",
    });
    await vi.waitFor(() => {
      expect(sync2Reload.get(CHANNEL, msg2.id)?.status).toBe("confirmed");
    });
    expect(h2Reload.publishCalls).toHaveLength(1);
    expect(h2Reload.publishCalls[0]?.content).toBe(changedContent);
    expect(h2Reload.publishCalls[0]?.tags).toContainEqual([
      "thread-title",
      "0",
    ]);
    expect(sync2Reload.get(CHANNEL, msg2.id)).toMatchObject({
      claimed: false,
      revision: 2,
      status: "confirmed",
      editId: h2Reload.publishCalls[0]?.id,
    });
    const rawRowAfterUndo = tables
      .get(THREAD_TITLE_SYNC_DB)
      ?.get(encodeKey([scope, msg2.id]));
    assert.exists(rawRowAfterUndo);
    expect(JSON.stringify(rawRowAfterUndo)).not.toContain(changedContent);
    expect(JSON.stringify(rawRowAfterUndo)).not.toContain(textMarker2);
    expect(JSON.stringify(rawRowAfterUndo)).not.toContain(imetaMarker2);
    // Once Undo is confirmed on the relay at a strictly newer timestamp than
    // the superseded uncertain send, the dead uncertain entry is retired so it
    // does not trigger redundant background polling.
    expect(h2Reload.publishCalls[0]?.created_at).toBeGreaterThan(
      savedRow2?.uncertainEdits?.[0]?.createdAt ?? 0,
    );
    expect((await storage2.get(msg2.id))?.uncertainEdits).toBeUndefined();
    h2Reload.owner.dispose();

    // Purge clears the partition rows completely.
    await purgeThreadTitleSyncStorage(scope);
    expect(await storage2.get(msg1.id)).toBeUndefined();
    expect(await storage2.get(msg2.id)).toBeUndefined();
    expect(await storage2.loadAll()).toEqual([]);
  });

  it("defers while an unsent local outbox edit is pending instead of copying unsent text or falsely confirming, then reconciles once settled", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Outbox pending edit",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const unsentOutboxBodyEdit = signed(viewer, {
      kind: 40003,
      content: "Outbox pending edit (updated)",
      created_at: 120,
      tags: [
        ["h", CHANNEL],
        ["e", root.id],
      ],
    });
    let pendingOutbox: RelayEvent[] = [unsentOutboxBodyEdit];
    const history: RelayEvent[] = [root];
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const storage = createMemoryThreadTitleSyncStorage(scope, (id) =>
      id === root.id ? pendingOutbox : [],
    );
    const h = makeHarness({
      viewer,
      relay,
      history,
      storage,
      retryDelaysMs: [10, 10, 10],
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await set({ id: root.id }, true);
    // While the ordinary outbox edit is unsettled, thread-title sync defers
    // without signing or copying unsent text.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sync.get(CHANNEL, root.id)?.status).toBe("pending");
    expect(h.publishCalls).toHaveLength(0);

    // Once the outbox edit settles on the relay, preflight reads the relay's
    // authoritative state and publishes the title claim with the settled text.
    history.push(unsentOutboxBodyEdit);
    pendingOutbox = [];
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(h.publishCalls).toHaveLength(1);
    expect(h.publishCalls[0]?.content).toBe("Outbox pending edit (updated)");
    expect(h.publishCalls[0]?.created_at).toBeGreaterThan(
      unsentOutboxBodyEdit.created_at,
    );
  });

  it("ignores unrelated setAccess ticks without resetting backoff, and aborts active preflight on write-access revocation", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Access diffing",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const storage = createMemoryThreadTitleSyncStorage(scope);
    let queryCalls = 0;
    const preflightStarted = deferred<void>();
    let preflightAborted = false;
    let blockPreflight = false;

    const updates: Array<{ status: string; error?: string | undefined }> = [];
    const engine = createThreadTitleSyncEngine({
      scope,
      origin: ORIGIN,
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      storage,
      retryDelaysMs: [60_000],
      unknownRetransmitDelayMs: 60_000,
      transport: {
        async query(_filters, signal) {
          queryCalls++;
          if (blockPreflight) {
            preflightStarted.resolve();
            await new Promise<void>((_, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  preflightAborted = true;
                  reject(new DOMException("Aborted", "AbortError"));
                },
                { once: true },
              );
            });
          }
          return [root];
        },
        async sign(template) {
          return signed(viewer, template);
        },
        async publish() {
          throw new Error("504 ambiguous");
        },
      },
      onUpdate(records) {
        for (const r of records)
          updates.push({ status: r.status, error: r.error });
      },
      broadcaster: undefined,
    });
    disposables.push(() => engine.dispose());

    // First: transition to unknown, then fire unrelated setAccess calls.
    engine.setAccess([CHANNEL], true);
    await storage.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: root.id,
      claimed: true,
      now: 1000,
    });
    await engine.wake(root.id);
    await vi.waitFor(() => {
      expect(updates.at(-1)?.status).toBe("unknown");
    });
    const queriesAfterUnknown = queryCalls;

    // Unrelated channel-list ticks (same writable channels, or another channel
    // added) must NOT re-query the backing-off unknown record.
    engine.setAccess([CHANNEL], true);
    engine.setAccess([CHANNEL, OTHER_CHANNEL], true);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(queryCalls).toBe(queriesAfterUnknown);

    // Second: new pending choice blocked in preflight is aborted & refused on revocation.
    blockPreflight = true;
    await storage.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: root.id,
      claimed: false,
      now: 2000,
    });
    void engine.wake(root.id);
    await preflightStarted.promise;

    engine.setAccess([OTHER_CHANNEL], true);
    await vi.waitFor(() => {
      expect(preflightAborted).toBe(true);
      expect(updates.at(-1)?.status).toBe("refused");
      expect(updates.at(-1)?.error).toMatch(/write access/i);
    });
  });

  it("recovers from worker crash with bounded respawn and surfaces visible error when worker stays broken", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Worker crash recovery",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const storage = createMemoryThreadTitleSyncStorage(scope);
    let spawned = 0;
    const ports: ThreadTitleSyncWorkerPort[] = [];
    let rpcAborted = false;

    const makeFakePort = (): ThreadTitleSyncWorkerPort => {
      let onmessage: ((event: { data: unknown }) => void) | null = null;
      let onerror: ((event: unknown) => void) | null = null;
      let onmessageerror: ((event: unknown) => void) | null = null;
      const port: ThreadTitleSyncWorkerPort = {
        get onmessage() {
          return onmessage;
        },
        set onmessage(fn) {
          onmessage = fn;
        },
        get onerror() {
          return onerror;
        },
        set onerror(fn) {
          onerror = fn;
        },
        get onmessageerror() {
          return onmessageerror;
        },
        set onmessageerror(fn) {
          onmessageerror = fn;
        },
        postMessage(message) {
          const msg = message as WorkerInMessage;
          if (msg.type === "wake" && spawned === 1) {
            // Start an RPC that stalls, then crash the worker.
            queueMicrotask(() => {
              onmessage?.({
                data: {
                  type: "rpc-request",
                  id: "rpc-1",
                  op: "http",
                  payload: { path: "/query", body: [] },
                } satisfies WorkerOutMessage,
              });
              queueMicrotask(() => onerror?.(new Error("worker died")));
            });
          } else if (msg.type === "wake" && spawned >= 2) {
            queueMicrotask(() => onerror?.(new Error("worker still broken")));
          }
        },
        terminate() {},
      };
      ports.push(port);
      return port;
    };

    const controller = createThreadTitleSync({
      scope,
      origin: ORIGIN,
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      storage,
      host: {
        kind: "native-ipc",
        http: async (_path, _body, signal) => {
          await new Promise<void>((_, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                rpcAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });
          return { status: 200, headers: {}, body: "[]" };
        },
        sign: async (template) => signed(viewer, template),
      },
      workerFactory: () => {
        spawned++;
        return makeFakePort();
      },
      workerRespawnDelaysMs: [10],
      canReadChannel: () => true,
      canWriteChannel: () => true,
      validateChannelWrite: () => {},
      writableChannels: () => [CHANNEL],
      isRosterReady: () => true,
      supportsEdit: () => true,
      findOriginal: (id) => (id === root.id ? root : undefined),
    });
    disposables.push(() => controller.dispose());
    await controller.api.ready();

    assert.exists(controller.api.set);
    await controller.api.set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(rpcAborted).toBe(true);
      expect(spawned).toBe(2);
      expect(controller.api.get(CHANNEL, root.id)?.status).toBe("pending");
      expect(controller.api.get(CHANNEL, root.id)?.error).toMatch(
        /unavailable/i,
      );
    });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("prevents same-revision regression, deduplicates pre-publish without navigator.locks, keeps passive windows worker-free, and enforces broker authorize-write", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Ordering and broker auth",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const storage = createMemoryThreadTitleSyncStorage(scope);

    // 1. Atomic pre-publish deduplication when navigator.locks is absent:
    const saved = await storage.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: root.id,
      claimed: true,
      now: 1000,
    });
    const firstEdit = signed(viewer, {
      kind: 40003,
      content: "Ordering and broker auth",
      created_at: 101,
      tags: [
        ["h", CHANNEL],
        ["e", root.id],
        ["thread-title", "1"],
      ],
    });
    const secondEdit = signed(viewer, {
      kind: 40003,
      content: "Ordering and broker auth",
      created_at: 102,
      tags: [
        ["h", CHANNEL],
        ["e", root.id],
        ["thread-title", "1"],
      ],
    });
    const claim1 = await storage.recordPrePublish({
      messageId: root.id,
      operationId: saved.operationId,
      editId: firstEdit.id,
      createdAt: firstEdit.created_at,
      claimed: true,
      sig: firstEdit.sig,
      now: 1001,
    });
    const claim2 = await storage.recordPrePublish({
      messageId: root.id,
      operationId: saved.operationId,
      editId: secondEdit.id,
      createdAt: secondEdit.created_at,
      claimed: true,
      sig: secondEdit.sig,
      now: 1002,
    });
    expect(claim1.superseded).toBe(false);
    expect(claim2.superseded).toBe(true);
    if (claim2.superseded) expect(claim2.alreadyClaimed).toBe(true);

    // 2. Broker-mode authorize-write RPC + same-revision ordering + passive window:
    const bus = createMemoryBus();
    let brokerWorkerSpawns = 0;
    let passiveWorkerSpawns = 0;
    const responses: WorkerInMessage[] = [];
    let writable = true;
    let policyError: string | undefined;
    let emitFromBrokerWorker: ((msg: WorkerOutMessage) => void) | undefined;

    const brokerCoord = createThreadTitleSync({
      scope,
      origin: ORIGIN,
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      storage: createMemoryThreadTitleSyncStorage(scope),
      createBroadcaster: bus,
      host: {
        kind: "broker",
        base: ORIGIN,
        endpoint: `${ORIGIN}/broker`,
        liveId: () => "live-1",
      },
      workerFactory: () => {
        brokerWorkerSpawns++;
        let onmessage: ((event: { data: unknown }) => void) | null = null;
        emitFromBrokerWorker = (msg) => onmessage?.({ data: msg });
        return {
          get onmessage() {
            return onmessage;
          },
          set onmessage(fn) {
            onmessage = fn;
          },
          onerror: null,
          postMessage(data) {
            responses.push(data as WorkerInMessage);
          },
          terminate() {},
        };
      },
      canReadChannel: () => true,
      canWriteChannel: () => writable,
      validateChannelWrite: () => {
        if (policyError) throw new Error(policyError);
      },
      writableChannels: () => (writable ? [CHANNEL] : []),
      isRosterReady: () => true,
      supportsEdit: () => true,
      findOriginal: (id) => (id === root.id ? root : undefined),
    });
    const passiveCoord = createThreadTitleSync({
      scope,
      origin: ORIGIN,
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      storage: createMemoryThreadTitleSyncStorage(scope),
      createBroadcaster: bus,
      passiveTakeoverDelayMs: 60_000,
      host: {
        kind: "broker",
        base: ORIGIN,
        endpoint: `${ORIGIN}/broker`,
        liveId: () => "live-2",
      },
      workerFactory: () => {
        passiveWorkerSpawns++;
        return {
          onmessage: null,
          onerror: null,
          postMessage() {},
          terminate() {},
        };
      },
      canReadChannel: () => true,
      canWriteChannel: () => true,
      validateChannelWrite: () => {},
      writableChannels: () => [CHANNEL],
      isRosterReady: () => true,
      supportsEdit: () => true,
      findOriginal: (id) => (id === root.id ? root : undefined),
    });
    disposables.push(
      () => brokerCoord.dispose(),
      () => passiveCoord.dispose(),
    );
    await brokerCoord.api.ready();
    await passiveCoord.api.ready();

    assert.exists(brokerCoord.api.set);
    const receipt = await brokerCoord.api.set({ id: root.id }, true);
    expect(brokerWorkerSpawns).toBe(1);
    // Passive window receives readback update immediately WITHOUT spawning a worker.
    await vi.waitFor(() => {
      expect(passiveCoord.api.get(CHANNEL, root.id)?.operationId).toBe(
        receipt.operationId,
      );
    });
    expect(passiveWorkerSpawns).toBe(0);

    // Broker authorize-write RPC enforces both canWriteChannel and validateChannelWrite.
    assert.exists(emitFromBrokerWorker);
    const validTemplate = {
      kind: 40003,
      tags: [
        ["h", CHANNEL],
        ["e", root.id],
        ["thread-title", "1"],
      ],
    };
    emitFromBrokerWorker({
      type: "rpc-request",
      id: "auth-ok",
      op: "authorize-write",
      payload: { event: validTemplate },
    });
    await vi.waitFor(() => {
      expect(responses).toContainEqual({
        type: "rpc-response",
        id: "auth-ok",
        ok: true,
        value: true,
      });
    });

    policyError = "Channel is archived: SECRET_POLICY_MARKER";
    emitFromBrokerWorker({
      type: "rpc-request",
      id: "auth-policy",
      op: "authorize-write",
      payload: { event: validTemplate },
    });
    await vi.waitFor(() => {
      expect(responses).toContainEqual({
        type: "rpc-response",
        id: "auth-policy",
        ok: false,
        kind: "rejected",
        message: "You can’t edit messages in this channel",
      });
    });

    policyError = undefined;
    writable = false;
    emitFromBrokerWorker({
      type: "rpc-request",
      id: "auth-revoked",
      op: "authorize-write",
      payload: { event: validTemplate },
    });
    await vi.waitFor(() => {
      expect(responses).toContainEqual({
        type: "rpc-response",
        id: "auth-revoked",
        ok: false,
        kind: "rejected",
        message: "You no longer have write access to this channel",
      });
    });

    // Same-revision out-of-order pending message must NOT regress confirmed.
    emitFromBrokerWorker({
      type: "sync-update",
      records: [{ ...receipt, status: "confirmed", editId: firstEdit.id }],
      versions: { [root.id]: 3 },
    });
    expect(brokerCoord.api.get(CHANNEL, root.id)?.status).toBe("confirmed");
    emitFromBrokerWorker({
      type: "sync-update",
      records: [{ ...receipt, status: "pending" }],
      versions: { [root.id]: 1 },
    });
    expect(brokerCoord.api.get(CHANNEL, root.id)?.status).toBe("confirmed");
    expect(brokerCoord.api.get(CHANNEL, root.id)?.editId).toBe(firstEdit.id);
  });

  it("preserves earlier ambiguity through rejected retries (relay 403, auth refusal, offline) and keeps echoed refusal text out of storage and receipts", async () => {
    const scenarios = [
      "first-refusal",
      "retry-refused",
      "retry-auth-refused",
      "retry-not-sent",
      "retry-accepted",
    ] as const;

    for (const mode of scenarios) {
      const { tables, encodeKey } = installStubIndexedDb();
      const viewer = keypair();
      const relay = keypair();
      const scope = `${ORIGIN}:${viewer.pubkey}`;
      const plaintextMarker = `SYNTHETIC_ECHO_TEXT_${mode}`;
      const attachmentUrl = `https://media.example.org/files/synthetic-${mode}.png`;
      const imageTag = [
        "imeta",
        `url ${attachmentUrl}`,
        "m image/png",
        "x bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      ];
      const root = signed(viewer, {
        kind: 9,
        content: plaintextMarker,
        created_at: 100,
        tags: [["h", CHANNEL], imageTag],
      });
      const history: RelayEvent[] = [root];
      const attempts: RelayEvent[] = [];
      let now = 150_000;
      let allowWritePolicy = true;

      const make = () =>
        makeHarness({
          viewer,
          relay,
          history,
          storage: browserThreadTitleSyncStorage(scope),
          now: () => now,
          async onPublish(event, _signal, defaultPublish) {
            attempts.push(event);
            if (attempts.length === 1 && mode !== "first-refusal") {
              throw new Error(
                `missing ack echoing ${event.content} ${attachmentUrl}`,
              );
            }
            if (attempts.length > 2) return defaultPublish();
            if (mode === "retry-not-sent")
              throw new PublishNotSent(
                `offline echoing ${event.content} ${attachmentUrl}`,
              );
            if (mode === "retry-accepted") return defaultPublish();
            if (mode === "retry-auth-refused") {
              if (!allowWritePolicy) {
                throw new PublishRejected(
                  "You can’t edit messages in this channel",
                );
              }
              return defaultPublish();
            }
            await acceptPublish(
              new Response(
                JSON.stringify({
                  error: `restricted: ${event.content} ${attachmentUrl}`,
                }),
                { status: 403 },
              ),
              event.id,
            );
          },
        });

      let h = make();
      h.live.receive([root], { phase: "live", channelId: CHANNEL });
      let client = requireSync(h);
      await client.sync.ready();
      await client.set({ id: root.id }, true);
      const get = () => client.sync.get(CHANNEL, root.id);

      await vi.waitFor(() => {
        expect(get()?.status).toBe(
          mode === "first-refusal" ? "refused" : "unknown",
        );
      });

      if (mode !== "first-refusal") {
        h.owner.dispose();
        now += 10_000;
        if (mode === "retry-auth-refused") allowWritePolicy = false;
        h = make();
        client = requireSync(h);
        await client.sync.ready();
        await vi.waitFor(() => {
          expect(attempts.length).toBe(2);
        });
      }

      // Same-ID retry never mints a duplicate edit ID.
      expect(new Set(attempts.map((e) => e.id)).size).toBe(1);

      // Raw IndexedDB row and public receipt must never contain echoed markers.
      const raw = tables
        .get(THREAD_TITLE_SYNC_DB)
        ?.get(encodeKey([scope, root.id])) as
        | { uncertainEdits?: readonly unknown[] }
        | undefined;
      const publicRecord = get();
      const rawJson = JSON.stringify(raw);
      const publicJson = JSON.stringify(publicRecord);
      expect(rawJson).not.toContain(plaintextMarker);
      expect(rawJson).not.toContain(attachmentUrl);
      expect(publicJson).not.toContain(plaintextMarker);
      expect(publicJson).not.toContain(attachmentUrl);

      if (mode === "first-refusal") {
        expect(publicRecord?.status).toBe("refused");
        expect(publicRecord?.error).toBe(
          "The relay refused this thread-title update",
        );
        expect(raw?.uncertainEdits?.length ?? 0).toBe(0);
      } else if (mode === "retry-accepted") {
        await vi.waitFor(() => {
          expect(get()?.status).toBe("confirmed");
        });
        const afterConfirm = tables
          .get(THREAD_TITLE_SYNC_DB)
          ?.get(encodeKey([scope, root.id])) as
          | { uncertainEdits?: readonly unknown[] }
          | undefined;
        expect(afterConfirm?.uncertainEdits?.length ?? 0).toBe(0);
      } else {
        // retry-refused, retry-auth-refused, and retry-not-sent all preserve
        // earlier ambiguity so Undo publishes a compensating edit.
        expect(publicRecord?.status).toBe("unknown");
        expect(raw?.uncertainEdits?.length ?? 0).toBe(1);

        allowWritePolicy = true;
        h.live.receive([root], { phase: "live", channelId: CHANNEL });
        await client.set({ id: root.id }, false);
        await vi.waitFor(() => {
          expect(get()?.status).toBe("confirmed");
          expect(get()?.claimed).toBe(false);
        });
        expect(attempts.length).toBe(3);
        expect(attempts[2]?.created_at).toBeGreaterThan(
          attempts[0]?.created_at ?? 0,
        );

        // Late delivery of the original edit must NOT flip the message back to a title.
        assert(attempts[0]);
        history.push(attempts[0]);
        const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
          (item) => item.id === root.id,
        );
        expect(folded).toBeDefined();
        expect(folded?.threadTitle).toBeUndefined();
      }

      h.owner.dispose();
    }
  });

  it("maps relay refusal prefixes to safe local errors without echoing refusal payloads", async () => {
    const cases = [
      {
        status: 409,
        body: {
          error:
            "conflict: SECRET_CONFLICT_MARKER https://media.example.org/c.png",
        },
        expected:
          "The relay state changed; reload before updating this thread title",
      },
      {
        status: 401,
        body: {
          error:
            "auth-required: SECRET_AUTH_MARKER https://media.example.org/a.png",
        },
        expected: "Sign in again to sync this thread-title update",
      },
      {
        status: 403,
        body: {
          error:
            "rate-limited: SECRET_RATE_MARKER https://media.example.org/r.png",
        },
        expected: "The relay rate-limited this thread-title update",
      },
    ] as const;

    for (const tc of cases) {
      const { tables, encodeKey } = installStubIndexedDb();
      const viewer = keypair();
      const relay = keypair();
      const scope = `${ORIGIN}:${viewer.pubkey}`;
      const root = signed(viewer, {
        kind: 9,
        content: "Safe prefix mapping check",
        created_at: 100,
        tags: [["h", CHANNEL]],
      });
      const h = makeHarness({
        viewer,
        relay,
        history: [root],
        storage: browserThreadTitleSyncStorage(scope),
        async onPublish(event) {
          await acceptPublish(
            new Response(JSON.stringify(tc.body), { status: tc.status }),
            event.id,
          );
        },
      });
      h.live.receive([root], { phase: "live", channelId: CHANNEL });
      const { sync, set } = requireSync(h);
      await sync.ready();
      await set({ id: root.id }, true);
      await vi.waitFor(() => {
        expect(sync.get(CHANNEL, root.id)?.status).toBe("refused");
      });
      const record = sync.get(CHANNEL, root.id);
      const raw = tables
        .get(THREAD_TITLE_SYNC_DB)
        ?.get(encodeKey([scope, root.id]));
      expect(record?.error).toBe(tc.expected);
      expect(JSON.stringify(raw)).not.toContain("SECRET_");
      expect(JSON.stringify(raw)).not.toContain("media.example.org");
      expect(JSON.stringify(record)).not.toContain("SECRET_");
      expect(JSON.stringify(record)).not.toContain("media.example.org");
      h.owner.dispose();
    }
  });

  it("preserves earlier ambiguity when local authorizeWrite refuses a retry while keeping first-attempt auth refusal distinct", async () => {
    const { tables, encodeKey } = installStubIndexedDb();
    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const plaintextMarker = "SYNTHETIC_AUTH_REFUSAL_TEXT";
    const attachmentUrl = "https://media.example.org/files/auth-refusal.png";
    const root = signed(viewer, {
      kind: 9,
      content: plaintextMarker,
      created_at: 100,
      tags: [
        ["h", CHANNEL],
        ["imeta", `url ${attachmentUrl}`, "m image/png"],
      ],
    });
    const firstRefusalRoot = signed(viewer, {
      kind: 9,
      content: `${plaintextMarker}_FIRST`,
      created_at: 101,
      tags: [["h", CHANNEL]],
    });
    const history: RelayEvent[] = [root, firstRefusalRoot];
    const attempts: RelayEvent[] = [];
    let now = 200_000;
    let validateError: string | undefined;
    let authCalls = 0;

    const makeController = () => {
      const storage = browserThreadTitleSyncStorage(scope);
      const bus = createMemoryBus();
      const locks = createMemoryLocks();
      const host: ThreadTitleSyncHost = {
        kind: "native-ipc",
        async http(path, body, signal) {
          signal.throwIfAborted();
          if (path === "/query") {
            const filters = body as readonly ReadFilter[];
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: JSON.stringify(
                history.filter((event) =>
                  filters.some((f) => matchesFilter(event, f)),
                ),
              ),
            };
          }
          const event = body as RelayEvent;
          attempts.push(event);
          if (attempts.length === 1) throw new Error("missing ack");
          history.push(event);
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ accepted: true, event_id: event.id }),
          };
        },
        async sign(template, signal) {
          signal.throwIfAborted();
          return signed(viewer, template);
        },
      };
      return createThreadTitleSync({
        scope,
        origin: ORIGIN,
        viewer: viewer.pubkey,
        relayAuthor: relay.pubkey,
        storage,
        host,
        workerFactory: () =>
          createInProcessThreadTitleSyncWorker({
            storage,
            createBroadcaster: bus,
            lock: locks.lock,
            now: () => now,
          }),
        createBroadcaster: bus,
        canReadChannel: () => true,
        canWriteChannel: () => true,
        validateChannelWrite(event) {
          authCalls++;
          if (validateError && event.tags.some(([n]) => n === "thread-title")) {
            throw new Error(validateError);
          }
        },
        writableChannels: () => [CHANNEL],
        isRosterReady: () => true,
        supportsEdit: () => true,
        findOriginal: (id) =>
          id === root.id
            ? root
            : id === firstRefusalRoot.id
              ? firstRefusalRoot
              : undefined,
        now: () => now,
      });
    };

    // 1) Ambiguous first send for `root`.
    let controller = makeController();
    await controller.api.ready();
    assert(controller.api.set);
    await controller.api.set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(controller.api.get(CHANNEL, root.id)?.status).toBe("unknown");
    });
    expect(attempts.length).toBe(1);
    controller.dispose();

    // 2) Reload after grace with local authorizeWrite refusing the same-ID retry
    // (echoing synthetic markers in the thrown policy error).
    now += 10_000;
    validateError = `policy refused: ${plaintextMarker} ${attachmentUrl}`;
    const callsBeforeRetry = authCalls;
    controller = makeController();
    await controller.api.ready();
    await vi.waitFor(() => {
      expect(authCalls).toBeGreaterThan(callsBeforeRetry);
    });
    // Wait for worker transition after rpc-response rejection.
    await vi.waitFor(() => {
      expect(controller.api.get(CHANNEL, root.id)?.error).toBe(
        "Waiting to confirm an earlier edit on the relay",
      );
    });
    const retryRaw = tables
      .get(THREAD_TITLE_SYNC_DB)
      ?.get(encodeKey([scope, root.id])) as
      | { uncertainEdits?: readonly unknown[] }
      | undefined;
    const retryRecord = controller.api.get(CHANNEL, root.id);
    expect(retryRecord?.status).toBe("unknown");
    expect(retryRaw?.uncertainEdits?.length ?? 0).toBe(1);
    expect(attempts.length).toBe(1);
    expect(JSON.stringify(retryRaw)).not.toContain(plaintextMarker);
    expect(JSON.stringify(retryRaw)).not.toContain(attachmentUrl);
    expect(JSON.stringify(retryRecord)).not.toContain(plaintextMarker);
    expect(JSON.stringify(retryRecord)).not.toContain(attachmentUrl);

    // 3) Definitive first-attempt auth refusal on a distinct message stays "refused"
    // with safe local error and zero retained uncertain edits.
    assert(controller.api.set);
    await controller.api.set({ id: firstRefusalRoot.id }, true);
    await vi.waitFor(() => {
      expect(controller.api.get(CHANNEL, firstRefusalRoot.id)?.status).toBe(
        "refused",
      );
    });
    const firstRaw = tables
      .get(THREAD_TITLE_SYNC_DB)
      ?.get(encodeKey([scope, firstRefusalRoot.id])) as
      | { uncertainEdits?: readonly unknown[] }
      | undefined;
    const firstRec = controller.api.get(CHANNEL, firstRefusalRoot.id);
    expect(firstRec?.error).toBe("You can’t edit messages in this channel");
    expect(firstRaw?.uncertainEdits?.length ?? 0).toBe(0);
    expect(JSON.stringify(firstRaw)).not.toContain(plaintextMarker);
    expect(JSON.stringify(firstRec)).not.toContain(plaintextMarker);

    // 4) Restore policy and Undo `root`: compensating edit lands with newer
    // created_at so late delivery of the original edit cannot re-collapse it.
    validateError = undefined;
    await controller.api.set({ id: root.id }, false);
    await vi.waitFor(() => {
      expect(controller.api.get(CHANNEL, root.id)?.status).toBe("confirmed");
      expect(controller.api.get(CHANNEL, root.id)?.claimed).toBe(false);
    });
    expect(attempts.length).toBe(2);
    expect(attempts[1]?.created_at).toBeGreaterThan(
      attempts[0]?.created_at ?? 0,
    );

    assert(attempts[0]);
    history.push(attempts[0]);
    const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
      (item) => item.id === root.id,
    );
    expect(folded).toBeDefined();
    expect(folded?.threadTitle).toBeUndefined();
    controller.dispose();
  });

  it("publishes a newer compensating edit instead of reusing an older same-claim uncertain edit outranked by an opposite uncertain edit", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Claim then undo then claim again",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const storage = createMemoryThreadTitleSyncStorage(scope);
    const history: RelayEvent[] = [root];
    const attempts: RelayEvent[] = [];
    const now = 1_700_000_000_000;
    let publishCount = 0;

    const h = makeHarness({
      viewer,
      relay,
      history,
      storage,
      now: () => now,
      onPublish(event, _signal, defaultPublish) {
        attempts.push(event);
        publishCount++;
        // First two sends (claim E1 and undo E2) fail ambiguously without
        // landing in relay readback yet; third send (claim E3) confirms.
        if (publishCount <= 2) {
          return Promise.reject(new Error("connection dropped"));
        }
        return defaultPublish();
      },
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // 1) First claim E1 -> uncertain.
    await set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("unknown");
    });
    const claim1 = attempts[0];
    assert(claim1);

    // 2) Undo E2 -> uncertain with strictly newer created_at than E1.
    await set({ id: root.id }, false);
    await vi.waitFor(() => {
      expect(attempts).toHaveLength(2);
      expect(sync.get(CHANNEL, root.id)?.status).toBe("unknown");
      expect(sync.get(CHANNEL, root.id)?.claimed).toBe(false);
    });
    const undo2 = attempts[1];
    assert(undo2);
    expect(undo2.created_at).toBeGreaterThan(claim1.created_at);

    // 3) Re-claim while both E1 and E2 are still uncertain and absent from
    // relay readback: must NOT reuse E1 (outranked by E2), must publish a
    // fresh compensating edit E3 with created_at > E2.created_at.
    await set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(attempts).toHaveLength(3);
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
      expect(sync.get(CHANNEL, root.id)?.claimed).toBe(true);
    });
    const claim3 = attempts[2];
    assert(claim3);
    expect(claim3.id).not.toBe(claim1.id);
    expect(claim3.created_at).toBeGreaterThan(undo2.created_at);
    expect(sync.get(CHANNEL, root.id)?.editId).toBe(claim3.id);

    // Late arrival of both E1 and E2 still folds to claimed because E3 outranks both.
    history.push(claim1, undo2);
    const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
      (item) => item.id === root.id,
    );
    expect(folded?.threadTitle).toBeTruthy();

    // Control: when a same-claim uncertain edit already strictly outranks an
    // older opposite uncertain edit, repeating that same claim reuses it
    // instead of minting a duplicate edit.
    const root2 = signed(viewer, {
      kind: 9,
      content: "Undo then claim then repeat claim",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    history.push(root2);
    h.live.receive([root2], { phase: "live", channelId: CHANNEL });
    const preControlPublishes = attempts.length;
    publishCount = 0; // next two publishes fail ambiguously

    // Start with a relay-observed title so Undo publishes an edit first.
    const initialTitle = signed(viewer, {
      kind: 40003,
      content: root2.content,
      created_at: 110,
      tags: [
        ["h", CHANNEL],
        ["e", root2.id],
        ["thread-title", "1"],
      ],
    });
    history.push(initialTitle);
    h.live.receive([initialTitle], { phase: "live", channelId: CHANNEL });

    await set({ id: root2.id }, false);
    await vi.waitFor(() => {
      expect(attempts).toHaveLength(preControlPublishes + 1);
      expect(sync.get(CHANNEL, root2.id)?.status).toBe("unknown");
    });
    const r2Undo1 = attempts[preControlPublishes];
    assert(r2Undo1);

    await set({ id: root2.id }, true);
    await vi.waitFor(() => {
      expect(attempts).toHaveLength(preControlPublishes + 2);
      expect(sync.get(CHANNEL, root2.id)?.status).toBe("unknown");
      expect(sync.get(CHANNEL, root2.id)?.claimed).toBe(true);
    });
    const r2Claim2 = attempts[preControlPublishes + 1];
    assert(r2Claim2);
    expect(r2Claim2.created_at).toBeGreaterThan(r2Undo1.created_at);

    // Repeating claim=true reuses r2Claim2 (which outranks r2Undo1) with no 3rd publish.
    await set({ id: root2.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root2.id)?.revision).toBe(3);
      expect(sync.get(CHANNEL, root2.id)?.status).toBe("unknown");
      expect(sync.get(CHANNEL, root2.id)?.editId).toBe(r2Claim2.id);
    });
    expect(attempts).toHaveLength(preControlPublishes + 2);
    h.owner.dispose();
  });

  it("does not let an untagged body edit mask an opposite uncertain claim during Undo, and wins against late claim delivery", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Original body",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    let clock = 105_000;
    let firstClaim: RelayEvent | undefined;
    let dropFirst = true;
    const history: RelayEvent[] = [root];
    const h = makeHarness({
      viewer,
      relay,
      history,
      now: () => clock,
      onPublish: async (event, _signal, defaultPublish) => {
        if (dropFirst) {
          dropFirst = false;
          firstClaim = event;
          throw new Error("timeout before relay ack");
        }
        await defaultPublish();
      },
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // Claim at t times out -> unknown.
    await set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("unknown");
    });
    assert.exists(firstClaim);

    // An ordinary body edit (no thread-title tag) lands on the relay at t+1.
    const bodyEdit = signed(viewer, {
      kind: 40003,
      content: "Edited body text without title tag",
      created_at: firstClaim.created_at + 1,
      tags: [
        ["h", CHANNEL],
        ["e", root.id],
      ],
    });
    history.push(bodyEdit);
    h.live.receive([bodyEdit], { phase: "live", channelId: CHANNEL });

    // Undo MUST NOT short-circuit as a no-op; it must publish a withdrawal
    // preserving the edited body and outranking both bodyEdit and firstClaim.
    clock += 2_000;
    await set({ id: root.id }, false);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(h.publishCalls).toHaveLength(1);
    const withdrawal = h.publishCalls[0];
    assert.exists(withdrawal);
    expect(withdrawal.content).toBe("Edited body text without title tag");
    expect(withdrawal.tags).toContainEqual(["thread-title", "0"]);
    expect(withdrawal.created_at).toBeGreaterThan(bodyEdit.created_at);
    expect(withdrawal.created_at).toBeGreaterThan(firstClaim.created_at);

    // When the delayed claim finally lands on the relay, Undo still wins and
    // the edited body text stays intact.
    const folded = foldMessages(CHANNEL, relay.pubkey, [
      root,
      firstClaim,
      bodyEdit,
      withdrawal,
    ]).find((row) => row.id === root.id);
    expect(folded?.threadTitle).toBeUndefined();
    expect(folded?.content).toBe("Edited body text without title tag");
    h.owner.dispose();
  });

  it("defers when the original message is still pending in the local outbox or outbox reads fail, then syncs on settlement or refuses if dropped", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root1 = signed(viewer, {
      kind: 9,
      content: "Pending original that settles",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const root2 = signed(viewer, {
      kind: 9,
      content: "Pending original that fails",
      created_at: 101,
      tags: [["h", CHANNEL]],
    });
    const root3 = signed(viewer, {
      kind: 9,
      content: "Original during blocked outbox read",
      created_at: 102,
      tags: [["h", CHANNEL]],
    });

    const pendingOutbox = new Map<string, RelayEvent[]>([
      [root1.id, [root1]],
      [root2.id, [root2]],
    ]);
    let failOutboxRead = true;
    const history: RelayEvent[] = [];
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const baseStorage = createMemoryThreadTitleSyncStorage(
      scope,
      (id) => pendingOutbox.get(id) ?? [],
    );
    const storage: ThreadTitleSyncStorage = {
      ...baseStorage,
      async readLocalPendingOutbox(originalId) {
        if (originalId === root3.id && failOutboxRead) {
          throw new Error("Local outbox read is blocked");
        }
        return baseStorage.readLocalPendingOutbox?.(originalId) ?? [];
      },
    };
    const h = makeHarness({
      viewer,
      relay,
      history,
      storage,
      retryDelaysMs: [10, 10, 10],
    });
    h.live.receive([root1, root2, root3], {
      phase: "live",
      channelId: CHANNEL,
    });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // 1. Original still sending in outbox -> defers (stays pending, never refused).
    await set({ id: root1.id }, true);
    await set({ id: root2.id }, true);
    await set({ id: root3.id }, true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sync.get(CHANNEL, root1.id)?.status).toBe("pending");
    expect(sync.get(CHANNEL, root2.id)?.status).toBe("pending");
    expect(sync.get(CHANNEL, root3.id)?.status).toBe("pending");

    // 2. root1 lands on relay and clears outbox -> title claim confirms.
    history.push(root1);
    pendingOutbox.delete(root1.id);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root1.id)?.status).toBe("confirmed");
    });

    // 3. root2 leaves outbox without landing on relay -> refused as deleted.
    pendingOutbox.delete(root2.id);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root2.id)?.status).toBe("refused");
    });

    // 4. root3 outbox read recovers and root3 is on relay -> confirms cleanly.
    history.push(root3);
    failOutboxRead = false;
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root3.id)?.status).toBe("confirmed");
    });
    h.owner.dispose();
  });

  it("stops automatic recovery after the 15-minute window or deletion, preserves ordering across late retransmit + Undo, and lets a fresh choice recover", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root1 = signed(viewer, {
      kind: 9,
      content: "Expired uncertain send",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const root2 = signed(viewer, {
      kind: 9,
      content: "Late retransmit then Undo",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const root3 = signed(viewer, {
      kind: 9,
      content: "Deleted during uncertain recovery",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const storage = createMemoryThreadTitleSyncStorage(scope);

    // Seed root1 with a pre-published uncertain edit from 16 minutes ago.
    const saved1 = await storage.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: root1.id,
      claimed: true,
      now: 100_000,
    });
    const expiredEdit = signed(viewer, {
      kind: 40003,
      content: root1.content,
      created_at: 101,
      tags: [
        ["h", CHANNEL],
        ["e", root1.id],
        ["thread-title", "1"],
        ["client-id", saved1.operationId],
      ],
    });
    await storage.recordPrePublish({
      messageId: root1.id,
      operationId: saved1.operationId,
      editId: expiredEdit.id,
      createdAt: expiredEdit.created_at,
      claimed: true,
      sig: expiredEdit.sig,
      now: 100_000,
    });

    // Seed root2 with an uncertain claim at t=100s whose lastAttemptAt was +599s.
    const saved2 = await storage.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: root2.id,
      claimed: true,
      now: 100_000,
    });
    const lateEdit = signed(viewer, {
      kind: 40003,
      content: root2.content,
      created_at: 101,
      tags: [
        ["h", CHANNEL],
        ["e", root2.id],
        ["thread-title", "1"],
        ["client-id", saved2.operationId],
      ],
    });
    await storage.recordPrePublish({
      messageId: root2.id,
      operationId: saved2.operationId,
      editId: lateEdit.id,
      createdAt: lateEdit.created_at,
      claimed: true,
      sig: lateEdit.sig,
      now: 100_000,
    });
    await storage.updateUncertainEdit?.({
      messageId: root2.id,
      editId: lateEdit.id,
      lastAttemptAt: 699_000,
      now: 699_000,
    });

    // Seed root3 as deleted on the relay (absent from history).
    const saved3 = await storage.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: root3.id,
      claimed: true,
      now: 100_000,
    });
    const deletedEdit = signed(viewer, {
      kind: 40003,
      content: root3.content,
      created_at: 101,
      tags: [
        ["h", CHANNEL],
        ["e", root3.id],
        ["thread-title", "1"],
        ["client-id", saved3.operationId],
      ],
    });
    await storage.recordPrePublish({
      messageId: root3.id,
      operationId: saved3.operationId,
      editId: deletedEdit.id,
      createdAt: deletedEdit.created_at,
      claimed: true,
      sig: deletedEdit.sig,
      now: 100_000,
    });

    // Part A: Reopen root1 16 minutes later -> never publishes expired edit and
    // stops polling; an explicit fresh choice recovers with a new edit ID.
    let clock = 100_000 + 16 * 60 * 1000;
    let root1Queries = 0;
    let root3Queries = 0;
    const history: RelayEvent[] = [root1, root2];
    const h = makeHarness({
      viewer,
      relay,
      history,
      storage,
      now: () => clock,
      retryDelaysMs: [10, 10, 10],
      onQuery: async (filters, _signal, _id, defaultQuery) => {
        if (filters.some((f) => f.ids?.includes(root1.id))) root1Queries++;
        if (filters.some((f) => f.ids?.includes(root3.id))) root3Queries++;
        return defaultQuery();
      },
    });
    h.live.receive([root1, root2], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await vi.waitFor(async () => {
      const r1 = await storage.get(root1.id);
      const r3 = await storage.get(root3.id);
      expect(r1?.uncertainEdits?.[0]?.recoveryStopped).toBe(true);
      expect(r3?.uncertainEdits?.[0]?.recoveryStopped).toBe(true);
    });
    const queriesAfterStop1 = root1Queries;
    const queriesAfterStop3 = root3Queries;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(root1Queries).toBe(queriesAfterStop1);
    expect(root3Queries).toBe(queriesAfterStop3);
    expect(h.publishCalls.filter((e) => e.id === expiredEdit.id)).toHaveLength(
      0,
    );
    expect(sync.get(CHANNEL, root1.id)?.status).toBe("unknown");

    // Explicit fresh user choice recovers root1 with a fresh edit ID.
    await set({ id: root1.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root1.id)?.status).toBe("confirmed");
    });
    const recoveredEdit = h.publishCalls.find((e) =>
      e.tags.some(([n, v]) => n === "e" && v === root1.id),
    );
    assert.exists(recoveredEdit);
    expect(recoveredEdit.id).not.toBe(expiredEdit.id);
    expect(recoveredEdit.created_at).toBeGreaterThan(expiredEdit.created_at);
    h.owner.dispose();

    // Part B: Undo at +601s after a +599s retransmit on root2 MUST NOT prune
    // lateEdit prematurely; Undo publishes a real compensating withdrawal.
    clock = 701_000;
    const h2 = makeHarness({
      viewer,
      relay,
      history,
      storage,
      now: () => clock,
      retryDelaysMs: [10, 10, 10],
    });
    h2.live.receive([root2], { phase: "live", channelId: CHANNEL });
    const client2 = requireSync(h2);
    await client2.sync.ready();
    await client2.set({ id: root2.id }, false);
    await vi.waitFor(() => {
      expect(client2.sync.get(CHANNEL, root2.id)?.status).toBe("confirmed");
    });
    const undo2 = h2.publishCalls.find((e) =>
      e.tags.some(([n, v]) => n === "e" && v === root2.id),
    );
    assert.exists(undo2);
    expect(undo2.tags).toContainEqual(["thread-title", "0"]);
    expect(undo2.created_at).toBeGreaterThan(lateEdit.created_at);
    h2.owner.dispose();
  });

  it("maps native ApiPaused and ApiNotSent admission rejections to pending retries without pinning unknown state", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Native admission retry",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    let attempt = 0;
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      retryDelaysMs: [10, 10, 10],
      isNotSent: (error) =>
        error instanceof ApiPaused || error instanceof ApiNotSent,
      onPublish: async (_event, _signal, defaultPublish) => {
        attempt++;
        if (attempt === 1) throw new ApiPaused(15);
        if (attempt === 2) throw new ApiNotSent("Request not sent");
        await defaultPublish();
      },
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    const seenStatuses: string[] = [];
    sync.subscribe(() => {
      const status = sync.get(CHANNEL, root.id)?.status;
      if (status) seenStatuses.push(status);
    });

    await set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(attempt).toBe(3);
    expect(seenStatuses).not.toContain("unknown");
    h.owner.dispose();
  });

  it("invalidates stale records across older-build removal (clearViewScope) and rejoin while preserving records across clearCache", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() {
        return store.size;
      },
      key: (index: number) => [...store.keys()][index] ?? null,
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    });
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Partition epoch test",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const storage = createMemoryThreadTitleSyncStorage(scope);

    // Save offline in Beta (stalled query keeps it pending on disk).
    const h1 = makeHarness({
      viewer,
      relay,
      history: [root],
      storage,
      partitionEpoch: browserThreadTitleSyncEpoch(scope),
      stalledQuery: true,
    });
    h1.live.receive([root], { phase: "live", channelId: CHANNEL });
    const client1 = requireSync(h1);
    await client1.sync.ready();
    await client1.set({ id: root.id }, true);
    expect(client1.sync.get(CHANNEL, root.id)?.status).toBe("pending");
    expect(await storage.get(root.id)).toBeDefined();

    // clearCache does NOT clear view scope, so pending record survives and
    // resumes syncing once cache clearing finishes.
    await h1.owner.clearCache();
    expect(await storage.get(root.id)).toBeDefined();
    h1.owner.dispose();

    // Simulate Stable v1.0.17 remove-community: clearViewScope runs, leaving
    // buzz-thread-title-sync-v1 untouched on disk.
    clearViewScope(scope);
    expect(await storage.get(root.id)).toBeDefined();

    // Re-add community on Beta with the same account: hydration purges the
    // orphaned record and publishes ZERO edits.
    const h2 = makeHarness({
      viewer,
      relay,
      history: [root],
      storage,
      partitionEpoch: browserThreadTitleSyncEpoch(scope),
    });
    h2.live.receive([root], { phase: "live", channelId: CHANNEL });
    const client2 = requireSync(h2);
    await client2.sync.ready();
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(client2.sync.get(CHANNEL, root.id)).toBeUndefined();
    expect(await storage.get(root.id)).toBeUndefined();
    expect(h2.publishCalls).toHaveLength(0);
    h2.owner.dispose();
  });

  it("refuses permanently unsignable >32 KiB messages and deterministic signer rejections without infinite retries", async () => {
    const viewer = keypair();
    const relay = keypair();
    const hugeRoot = signed(viewer, {
      kind: 9,
      content: "A".repeat(33 * 1024),
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const rejectedRoot = signed(viewer, {
      kind: 9,
      content: "Deterministic signer refusal",
      created_at: 101,
      tags: [["h", CHANNEL]],
    });
    let signCallsForHuge = 0;
    let signCallsForRejected = 0;
    const h = makeHarness({
      viewer,
      relay,
      history: [hugeRoot, rejectedRoot],
      retryDelaysMs: [10, 10, 10],
      onSign: async (template, _signal, defaultSign) => {
        const target = template.tags.find(([n]) => n === "e")?.[1];
        if (target === hugeRoot.id) signCallsForHuge++;
        if (target === rejectedRoot.id) {
          signCallsForRejected++;
          throw new PublishRejected("Invalid thread-title edit template");
        }
        return defaultSign();
      },
    });
    h.live.receive([hugeRoot, rejectedRoot], {
      phase: "live",
      channelId: CHANNEL,
    });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await set({ id: hugeRoot.id }, true);
    await set({ id: rejectedRoot.id }, true);

    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, hugeRoot.id)?.status).toBe("refused");
      expect(sync.get(CHANNEL, rejectedRoot.id)?.status).toBe("refused");
    });
    expect(sync.get(CHANNEL, hugeRoot.id)?.error).toBe(
      "This message is too large to edit",
    );
    expect(signCallsForHuge).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(signCallsForRejected).toBe(1);
    h.owner.dispose();
  });

  it("keeps in-flight writes pending during clearCache instead of permanently refusing them, then restores readback and confirms", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Clear cache race",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const queryEntered = deferred<void>();
    const releaseQuery = deferred<void>();
    let firstQuery = true;
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      retryDelaysMs: [10, 10, 10],
      onQuery: async (_filters, _signal, _id, defaultQuery) => {
        if (firstQuery) {
          firstQuery = false;
          queryEntered.resolve();
          await releaseQuery.promise;
        }
        return defaultQuery();
      },
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await set({ id: root.id }, true);
    await queryEntered.promise;

    // Trigger clearCache while preflight is about to call sign/authorizeWrite.
    const clearing = h.owner.clearCache();
    releaseQuery.resolve();
    await clearing;

    // Re-deliver roster after cache clear (matching live reconnect after clearCache).
    h.live.receive([roster(relay, CHANNEL, [viewer.pubkey])]);

    // Readback restores and the record confirms cleanly (never refused).
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    h.owner.dispose();
  });

  it("preserves write ordering against newer legacy setThreadTitle and newer remote title decisions", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root1 = signed(viewer, {
      kind: 9,
      content: "Local legacy setThreadTitle wins",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const root2 = signed(viewer, {
      kind: 9,
      content: "Remote newer title wins",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    let clock = 100_000;
    const history: RelayEvent[] = [root1, root2];
    const h = makeHarness({
      viewer,
      relay,
      history,
      now: () => clock,
      stalledQuery: true,
    });
    h.live.receive([root1, root2], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // Offline choices saved at T=100s while background sync is stalled.
    await set({ id: root1.id }, true);
    await set({ id: root2.id }, true);

    // Newer legacy setThreadTitle(false) at T=105s supersedes root1's pending claim.
    clock = 105_000;
    await h.session.messages.setThreadTitle({ id: root1.id }, false);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root1.id)?.status).toBe("refused");
    });

    // Newer remote title withdrawal on root2 at created_at=110 (> floor(100_000/1000)).
    const remoteWithdrawal = signed(viewer, {
      kind: 40003,
      content: root2.content,
      created_at: 110,
      tags: [
        ["h", CHANNEL],
        ["e", root2.id],
        ["thread-title", "0"],
      ],
    });
    history.push(remoteWithdrawal);

    // Release stalled background sync: neither stale offline claim overwrites the newer choice.
    h.unstall();
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root2.id)?.status).toBe("refused");
    });
    expect(h.publishCalls).toHaveLength(0);
    h.owner.dispose();
  });

  it("bounds crash-respawn when a worker fails right after RPC, deduplicates across windows without Web Locks, and bounds settled storage", async () => {
    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const root = signed(viewer, {
      kind: 9,
      content: "Crash counter & lease checks",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });

    // 1. Worker that posts an rpc-request and immediately crashes on every spawn
    // must NOT reset workerCrashCount on rpc-request (bounded respawn stops).
    let spawns = 0;
    const crashStorage = createMemoryThreadTitleSyncStorage(scope);
    const crashingController = createThreadTitleSync({
      scope,
      origin: ORIGIN,
      viewer: viewer.pubkey,
      relayAuthor: relay.pubkey,
      storage: crashStorage,
      host: {
        kind: "native-ipc",
        http: async () => ({ status: 200, headers: {}, body: "[]" }),
        sign: async () => ({}),
      },
      workerFactory: () => {
        spawns++;
        const port: ThreadTitleSyncWorkerPort = {
          onmessage: null,
          onerror: null,
          onmessageerror: null,
          postMessage(msg) {
            const m = msg as WorkerInMessage;
            if (m.type === "wake") {
              queueMicrotask(() => {
                port.onmessage?.({
                  data: {
                    type: "rpc-request",
                    id: "rpc-1",
                    op: "http",
                    payload: { path: "/query", body: [] },
                  } satisfies WorkerOutMessage,
                });
                port.onerror?.(new Error("boom after rpc"));
              });
            }
          },
          terminate() {},
        };
        return port;
      },
      createBroadcaster: createMemoryBus(),
      canReadChannel: () => true,
      canWriteChannel: () => true,
      validateChannelWrite: () => {},
      writableChannels: () => [CHANNEL],
      isRosterReady: () => true,
      supportsEdit: () => true,
      findOriginal: (id) => (id === root.id ? root : undefined),
      workerRespawnDelaysMs: [5, 5],
      workerHealthyResetMs: 30_000,
    });
    await crashingController.api.ready();
    assert.exists(crashingController.api.set);
    await crashingController.api.set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(crashingController.api.get(CHANNEL, root.id)?.error).toContain(
        "Background sync is unavailable",
      );
    });
    expect(spawns).toBe(3);
    crashingController.dispose();

    // 2. Two windows sharing storage with no navigator.locks (fallback lock always
    // acquires) deduplicate publication via persistent multi-window lease.
    const sharedStorage = createMemoryThreadTitleSyncStorage(scope);
    const noopLock: ThreadTitleSyncLock = async (_name, run) => ({
      acquired: true,
      value: await run(),
    });
    const history: RelayEvent[] = [root];
    const publishLog: RelayEvent[] = [];
    const publishGate = deferred<void>();
    const firstEntered = deferred<void>();
    const w1 = makeHarness({
      viewer,
      relay,
      history,
      storage: sharedStorage,
      lock: noopLock,
      multiWindowLeaseMs: 30_000,
      onPublish: async (event, _signal, defaultPublish) => {
        publishLog.push(event);
        if (publishLog.length === 1) {
          firstEntered.resolve();
          await publishGate.promise;
        }
        await defaultPublish();
      },
    });
    const w2 = makeHarness({
      viewer,
      relay,
      history,
      storage: sharedStorage,
      lock: noopLock,
      multiWindowLeaseMs: 30_000,
      onPublish: async (event, _signal, defaultPublish) => {
        publishLog.push(event);
        await defaultPublish();
      },
    });
    w1.live.receive([root], { phase: "live", channelId: CHANNEL });
    w2.live.receive([root], { phase: "live", channelId: CHANNEL });
    const c1 = requireSync(w1);
    const c2 = requireSync(w2);
    await c1.sync.ready();
    await c2.sync.ready();

    await c1.set({ id: root.id }, true);
    await firstEntered.promise;
    // Wake Window 2 concurrently while Window 1 holds the persistent lease.
    w2.live.state({ status: "retrying", routes: [] });
    w2.live.state({ status: "connected", routes: [] });
    await new Promise((resolve) => setTimeout(resolve, 40));
    publishGate.resolve();
    await vi.waitFor(() => {
      expect(c1.sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(publishLog).toHaveLength(1);
    w1.owner.dispose();
    w2.owner.dispose();

    // 3. Settled records without uncertainEdits are bounded to 200 while
    // active pending records are preserved.
    const boundedStorage = createMemoryThreadTitleSyncStorage(scope);
    const pendingMsgId = "f".repeat(64);
    await boundedStorage.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: pendingMsgId,
      claimed: true,
      now: 1,
    });
    for (let i = 0; i < 205; i++) {
      const msgId = i.toString(16).padStart(64, "0");
      const saved = await boundedStorage.saveLocalChoice({
        origin: ORIGIN,
        viewer: viewer.pubkey,
        channelId: CHANNEL,
        messageId: msgId,
        claimed: true,
        now: 100 + i,
      });
      await boundedStorage.recordTransition({
        messageId: msgId,
        operationId: saved.operationId,
        status: "confirmed",
        now: 1_000 + i,
      });
    }
    const remaining = await boundedStorage.loadAll();
    const settledCount = remaining.filter(
      (r) => r.status === "confirmed" || r.status === "refused",
    ).length;
    expect(settledCount).toBeLessThanOrEqual(200);
    expect(remaining.some((r) => r.messageId === pendingMsgId)).toBe(true);
  });

  it("compares peer title decisions against immutable choiceSavedAt across PublishNotSent and reload, handles legacy records and fresh choices, and protects ambiguous sends", async () => {
    // 1. Matrix: older/newer peer title decision × {claim, withdraw} ×
    // {initial PublishNotSent retry, reload across window restart}.
    for (const desiredClaimed of [true, false] as const) {
      for (const peerTiming of ["older", "same-second", "newer"] as const) {
        for (const phase of ["retry", "reload"] as const) {
          const viewer = keypair();
          const relay = keypair();
          const scope = `${ORIGIN}:${viewer.pubkey}`;
          const root = signed(viewer, {
            kind: 9,
            content: `Choice time matrix ${desiredClaimed} ${peerTiming} ${phase}`,
            created_at: 100,
            tags: [["h", CHANNEL], [...imageIMeta]],
          });
          const peerInitial = !desiredClaimed
            ? signed(viewer, {
                kind: 40003,
                created_at: 110,
                content: root.content,
                tags: [
                  ["h", CHANNEL],
                  ["e", root.id],
                  ["thread-title", "1"],
                  [...imageIMeta],
                ],
              })
            : undefined;
          const history: RelayEvent[] = peerInitial
            ? [root, peerInitial]
            : [root];
          const storage = createMemoryThreadTitleSyncStorage(scope);
          let clock = 200_000; // choiceSavedAt = 200s
          let attempts = 0;
          const firstAttemptDone = deferred<void>();
          const allowSecondAttempt = deferred<void>();

          const h1 = makeHarness({
            viewer,
            relay,
            history,
            storage,
            now: () => clock,
            retryDelaysMs: [15, 15, 15],
            onQuery: async (_filters, _signal, _id, defaultQuery) => {
              if (attempts >= 1) await allowSecondAttempt.promise;
              return defaultQuery();
            },
            onPublish: async (_event, _signal, defaultPublish) => {
              attempts++;
              if (attempts === 1) {
                clock = 210_000; // advance updatedAt to 210s on PublishNotSent
                firstAttemptDone.resolve();
                throw new PublishNotSent("offline before send");
              }
              await defaultPublish();
            },
          });
          h1.live.receive(history, { phase: "live", channelId: CHANNEL });
          const c1 = requireSync(h1);
          await c1.sync.ready();
          await c1.set({ id: root.id }, desiredClaimed);
          await firstAttemptDone.promise;
          await vi.waitFor(async () => {
            expect((await storage.get(root.id))?.updatedAt).toBe(210_000);
          });
          const afterRetry = await storage.get(root.id);
          expect(afterRetry?.choiceSavedAt).toBe(200_000);
          expect(afterRetry?.updatedAt).toBe(210_000);

          // Peer decision lands between choiceSavedAt (200s) and updatedAt (210s)
          // for "newer" (205s), at 195s for "older", or at 200s for "same-second".
          const peerCreatedAt =
            peerTiming === "older"
              ? 195
              : peerTiming === "same-second"
                ? 200
                : 205;
          const peerOpposite = signed(viewer, {
            kind: 40003,
            created_at: peerCreatedAt,
            content: root.content,
            tags: [
              ["h", CHANNEL],
              ["e", root.id],
              [...imageIMeta],
              ["thread-title", !desiredClaimed ? "1" : "0"],
            ],
          });
          history.push(peerOpposite);
          allowSecondAttempt.resolve();

          if (phase === "reload") {
            h1.owner.dispose();
            const h2 = makeHarness({
              viewer,
              relay,
              history,
              storage,
              now: () => clock,
              retryDelaysMs: [15, 15, 15],
            });
            h2.live.receive(history, { phase: "live", channelId: CHANNEL });
            const c2 = requireSync(h2);
            await c2.sync.ready();
            await vi.waitFor(() => {
              const status = c2.sync.get(CHANNEL, root.id)?.status;
              expect(status === "confirmed" || status === "refused").toBe(true);
            });
            expect(c2.sync.get(CHANNEL, root.id)?.status).toBe(
              peerTiming === "newer" ? "refused" : "confirmed",
            );
            h2.owner.dispose();
          } else {
            await vi.waitFor(() => {
              const status = c1.sync.get(CHANNEL, root.id)?.status;
              expect(status === "confirmed" || status === "refused").toBe(true);
            });
            expect(c1.sync.get(CHANNEL, root.id)?.status).toBe(
              peerTiming === "newer" ? "refused" : "confirmed",
            );
            h1.owner.dispose();
          }
        }
      }
    }

    // 2. Legacy IndexedDB record without choiceSavedAt falls back safely to
    // updatedAt, and an explicit fresh choice replaces choiceSavedAt.
    const { tables, encodeKey } = installStubIndexedDb();
    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const legacyRoot = signed(viewer, {
      kind: 9,
      content: "Legacy record without choiceSavedAt",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const legacyStorage = browserThreadTitleSyncStorage(scope);
    await legacyStorage.loadAll();
    const recordsTable = tables.get(THREAD_TITLE_SYNC_DB);
    assert.exists(recordsTable);
    recordsTable.set(encodeKey([scope, legacyRoot.id]), {
      scope,
      operationId: "legacy-op-1",
      revision: 1,
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: legacyRoot.id,
      claimed: true,
      durability: "saved",
      status: "pending",
      updatedAt: 200_000,
      version: 1,
    });
    const peerAt205 = signed(viewer, {
      kind: 40003,
      created_at: 205,
      content: legacyRoot.content,
      tags: [
        ["h", CHANNEL],
        ["e", legacyRoot.id],
        ["thread-title", "0"],
      ],
    });
    const legacyHistory: RelayEvent[] = [legacyRoot, peerAt205];
    let legacyClock = 210_000;
    const hLegacy = makeHarness({
      viewer,
      relay,
      history: legacyHistory,
      storage: legacyStorage,
      now: () => legacyClock,
      retryDelaysMs: [15, 15, 15],
    });
    hLegacy.live.receive(legacyHistory, { phase: "live", channelId: CHANNEL });
    const cLegacy = requireSync(hLegacy);
    await cLegacy.sync.ready();
    await vi.waitFor(() => {
      expect(cLegacy.sync.get(CHANNEL, legacyRoot.id)?.status).toBe("refused");
    });
    // Explicit fresh choice after the peer's 205s decision updates choiceSavedAt
    // to 220s and confirms cleanly.
    legacyClock = 220_000;
    await cLegacy.set({ id: legacyRoot.id }, true);
    await vi.waitFor(() => {
      expect(cLegacy.sync.get(CHANNEL, legacyRoot.id)?.status).toBe(
        "confirmed",
      );
    });
    expect((await legacyStorage.get(legacyRoot.id))?.choiceSavedAt).toBe(
      220_000,
    );
    hLegacy.owner.dispose();

    // 3. supersedePending protects ambiguous pre-publish/in-flight sends from
    // being overwritten with refused when an external title edit arrives.
    const ambigStorage = createMemoryThreadTitleSyncStorage(scope);
    const ambigRoot = signed(viewer, {
      kind: 9,
      content: "Ambiguous send protected",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const savedAmbig = await ambigStorage.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: ambigRoot.id,
      claimed: true,
      now: 200_000,
    });
    const preAmbig = await ambigStorage.recordPrePublish({
      messageId: ambigRoot.id,
      operationId: savedAmbig.operationId,
      editId: "a".repeat(64),
      createdAt: 200,
      claimed: true,
      sig: "b".repeat(128),
      now: 200_500,
    });
    expect(preAmbig.superseded).toBe(false);
    const afterSupersede = await ambigStorage.supersedePending?.({
      messageId: ambigRoot.id,
      beforeMs: 205_000,
      error: "superseded",
      now: 206_000,
    });
    expect(afterSupersede?.status).toBe("pending");
    expect(afterSupersede?.uncertainEdits?.length).toBe(1);
  });

  it("enforces atomic multi-window lease CAS during concurrent uncertain recovery, preserves live leases against stale clearers, and hands off after lease expiry", async () => {
    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const root = signed(viewer, {
      kind: 9,
      content: "Lease recovery target",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const noopLock: ThreadTitleSyncLock = async (_name, run) => ({
      acquired: true,
      value: await run(),
    });
    const sharedStorage = createMemoryThreadTitleSyncStorage(scope);

    // 1. Seed an unknown record whose wire send timed out (lease cleared) and
    // race two windows concurrently into recoverUncertainEdit without Web Locks.
    let clock = 200_000;
    const history: RelayEvent[] = [root];
    const seedHarness = makeHarness({
      viewer,
      relay,
      history,
      storage: sharedStorage,
      lock: noopLock,
      now: () => clock,
      retryDelaysMs: [60_000],
      onPublish: async () => {
        throw new Error("ambiguous network drop");
      },
    });
    seedHarness.live.receive([root], { phase: "live", channelId: CHANNEL });
    const seedClient = requireSync(seedHarness);
    await seedClient.sync.ready();
    await seedClient.set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(seedClient.sync.get(CHANNEL, root.id)?.status).toBe("unknown");
    });
    const seeded = await sharedStorage.get(root.id);
    expect(seeded?.leaseOwner).toBeUndefined();
    const uncertainEditId = seeded?.editId;
    expect(uncertainEditId).toBeTruthy();
    seedHarness.owner.dispose();

    // Advance past unknownRetransmitDelayMs so both windows reconstruct and race
    // for the recovery lease simultaneously.
    clock = 210_000;
    const publishLog: RelayEvent[] = [];
    const firstRecoveryEntered = deferred<void>();
    const recoveryGate = deferred<void>();
    const makeRecoveryWindow = () =>
      makeHarness({
        viewer,
        relay,
        history,
        storage: sharedStorage,
        lock: noopLock,
        now: () => clock,
        multiWindowLeaseMs: 30_000,
        unknownRetransmitDelayMs: 5_000,
        retryDelaysMs: [60_000],
        onPublish: async (event, _signal, defaultPublish) => {
          publishLog.push(event);
          if (publishLog.length === 1) {
            firstRecoveryEntered.resolve();
            await recoveryGate.promise;
          }
          await defaultPublish();
        },
      });
    const w1 = makeRecoveryWindow();
    const w2 = makeRecoveryWindow();
    w1.live.receive([root], { phase: "live", channelId: CHANNEL });
    w2.live.receive([root], { phase: "live", channelId: CHANNEL });
    const c1 = requireSync(w1);
    const c2 = requireSync(w2);
    await Promise.all([c1.sync.ready(), c2.sync.ready()]);
    await firstRecoveryEntered.promise;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(publishLog).toHaveLength(1);

    // A stale window cannot clear the active holder's live lease.
    const held = await sharedStorage.get(root.id);
    expect(held?.leaseOwner).toBeTruthy();
    if (!held) throw new Error("expected held record");
    const afterStaleClear = await sharedStorage.recordTransition({
      messageId: root.id,
      operationId: held.operationId,
      status: "unknown",
      editId: uncertainEditId,
      clearLease: true,
      clearLeaseOwner: "stale-other-window",
      now: clock + 1_000,
    });
    expect(afterStaleClear?.leaseOwner).toBe(held.leaseOwner);

    recoveryGate.resolve();
    await vi.waitFor(() => {
      expect(c1.sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(publishLog).toHaveLength(1);
    expect(publishLog[0]?.id).toBe(uncertainEditId);
    w1.owner.dispose();
    w2.owner.dispose();

    // 2. When a lease holder crashes without clearing its lease, another window
    // takes over once leaseExpiresAt passes.
    const takeoverStorage = createMemoryThreadTitleSyncStorage(scope);
    const root2 = signed(viewer, {
      kind: 9,
      content: "Lease takeover target",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const history2: RelayEvent[] = [root2];
    let clock2 = 300_000;
    const crashedSaved = await takeoverStorage.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: root2.id,
      claimed: true,
      now: clock2,
    });
    const signedForTakeover = signed(viewer, {
      kind: 40003,
      created_at: 300,
      content: root2.content,
      tags: [
        ["h", CHANNEL],
        ["e", root2.id],
        ["thread-title", "1"],
        ["client-id", crashedSaved.operationId],
      ],
    });
    await takeoverStorage.recordPrePublish({
      messageId: root2.id,
      operationId: crashedSaved.operationId,
      editId: signedForTakeover.id,
      createdAt: signedForTakeover.created_at,
      claimed: true,
      sig: signedForTakeover.sig,
      leaseOwner: "crashed-window",
      leaseExpiresAt: clock2 + 10_000,
      now: clock2,
    });
    // Before lease expiry, survivor waits and publishes nothing.
    const survivorPublishes: RelayEvent[] = [];
    const survivor = makeHarness({
      viewer,
      relay,
      history: history2,
      storage: takeoverStorage,
      lock: noopLock,
      now: () => clock2,
      multiWindowLeaseMs: 10_000,
      retryDelaysMs: [20, 20, 20],
      onPublish: async (event, _signal, defaultPublish) => {
        survivorPublishes.push(event);
        await defaultPublish();
      },
    });
    survivor.live.receive([root2], { phase: "live", channelId: CHANNEL });
    const cSurvivor = requireSync(survivor);
    await cSurvivor.sync.ready();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(survivorPublishes).toHaveLength(0);

    // After lease expires, survivor takes over and confirms the exact same editId.
    clock2 = 315_000;
    survivor.live.state({ status: "retrying", routes: [] });
    survivor.live.state({ status: "connected", routes: [] });
    await vi.waitFor(() => {
      expect(cSurvivor.sync.get(CHANNEL, root2.id)?.status).toBe("confirmed");
    });
    expect(survivorPublishes).toHaveLength(1);
    expect(survivorPublishes[0]?.id).toBe(signedForTakeover.id);
    survivor.owner.dispose();
  });

  it("skips delivered (seen) outbox rows without deleting them while unsettled outbox operations and read errors still defer", async () => {
    const { tables, encodeKey } = installStubIndexedDb();
    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const root = signed(viewer, {
      kind: 9,
      content: "Delivered via outbox",
      created_at: 100,
      tags: [["h", CHANNEL], [...imageIMeta]],
    });
    const deliveredEdit = signed(viewer, {
      kind: 40003,
      created_at: 120,
      content: "Edited via outbox",
      tags: [["h", CHANNEL], ["e", root.id], [...imageIMeta]],
    });
    const unsettledEdit = signed(viewer, {
      kind: 40003,
      created_at: 160,
      content: "Still sending in outbox",
      tags: [["h", CHANNEL], ["e", root.id], [...imageIMeta]],
    });

    // Seed buzz-outbox-v2 with retained delivered ("seen") rows for both the
    // original composer send and an earlier edit — matching real Buzz runtime.
    const outboxTable = new Map<string, Record<string, unknown>>();
    tables.set("buzz-outbox-v2", outboxTable);
    const seenSendKey = encodeKey([scope, "op-send-seen"]);
    const seenEditKey = encodeKey([scope, "op-edit-seen"]);
    outboxTable.set(seenSendKey, {
      scope,
      id: "op-send-seen",
      operation: {
        id: "op-send-seen",
        delivery: "seen",
        event: root,
        signed: root,
      },
    });
    outboxTable.set(seenEditKey, {
      scope,
      id: "op-edit-seen",
      operation: {
        id: "op-edit-seen",
        delivery: "seen",
        event: deliveredEdit,
        signed: deliveredEdit,
      },
    });

    const baseStorage = browserThreadTitleSyncStorage(scope);
    let failOutboxRead = false;
    const storage: ThreadTitleSyncStorage = {
      ...baseStorage,
      async readLocalPendingOutbox(originalId) {
        if (failOutboxRead) throw new Error("outbox read unavailable");
        return baseStorage.readLocalPendingOutbox?.(originalId) ?? [];
      },
      async readLocalOutboxState(originalId) {
        if (failOutboxRead) throw new Error("outbox read unavailable");
        return (
          baseStorage.readLocalOutboxState?.(originalId) ?? {
            pending: [],
            seen: [],
          }
        );
      },
    };
    const history: RelayEvent[] = [root, deliveredEdit];
    let clock = 150_000;
    const h = makeHarness({
      viewer,
      relay,
      history,
      storage,
      now: () => clock,
      retryDelaysMs: [15, 15, 15],
    });
    h.live.receive(history, { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // 1. Delivered ("seen") outbox rows must NOT block title sync and must NOT
    // be deleted from buzz-outbox-v2.
    await set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(outboxTable.has(seenSendKey)).toBe(true);
    expect(outboxTable.has(seenEditKey)).toBe(true);
    expect(h.publishCalls).toHaveLength(1);
    expect(h.publishCalls[0]?.content).toBe("Edited via outbox");
    expect(h.publishCalls[0]?.tags).toContainEqual([...imageIMeta]);

    // 2. An unsettled (non-"seen") outbox edit still blocks title sync until it
    // transitions to "seen" (or is removed).
    clock = 170_000;
    const unsettledKey = encodeKey([scope, "op-edit-unsettled"]);
    outboxTable.set(unsettledKey, {
      scope,
      id: "op-edit-unsettled",
      operation: {
        id: "op-edit-unsettled",
        event: unsettledEdit,
        signed: unsettledEdit,
      },
    });
    await set({ id: root.id }, false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(sync.get(CHANNEL, root.id)?.status).toBe("pending");
    expect(h.publishCalls).toHaveLength(1);

    // 3. Outbox read failures also continue to block title sync safely.
    history.push(unsettledEdit);
    outboxTable.set(unsettledKey, {
      scope,
      id: "op-edit-unsettled",
      operation: {
        id: "op-edit-unsettled",
        delivery: "seen",
        event: unsettledEdit,
        signed: unsettledEdit,
      },
    });
    failOutboxRead = true;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(sync.get(CHANNEL, root.id)?.status).toBe("pending");
    expect(h.publishCalls).toHaveLength(1);

    // Once the read succeeds and only delivered ("seen") rows remain, title
    // sync confirms without deleting any retained delivered row.
    failOutboxRead = false;
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(outboxTable.has(unsettledKey)).toBe(true);
    expect(h.publishCalls).toHaveLength(2);
    expect(h.publishCalls[1]?.content).toBe("Still sending in outbox");
    h.owner.dispose();
  });

  it("rejects local saves when localStorage is full without fake receipts or rows, preserves saves when localStorage is unreadable, and still purges after deliberate clearViewScope", async () => {
    const store = new Map<string, string>();
    let mode: "ok" | "quota" | "unreadable" = "quota";
    vi.stubGlobal("localStorage", {
      get length() {
        if (mode === "unreadable") throw new Error("storage blocked");
        return store.size;
      },
      key: (index: number) => {
        if (mode === "unreadable") throw new Error("storage blocked");
        return [...store.keys()][index] ?? null;
      },
      getItem: (key: string) => {
        if (mode === "unreadable") throw new Error("storage blocked");
        return store.get(key) ?? null;
      },
      setItem: (key: string, value: string) => {
        if (mode === "quota")
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        if (mode === "unreadable") throw new Error("storage blocked");
        store.set(key, value);
      },
      removeItem: (key: string) => {
        if (mode === "unreadable") throw new Error("storage blocked");
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    });

    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const root = signed(viewer, {
      kind: 9,
      content: "Quota and unreadable storage test",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const storage = createMemoryThreadTitleSyncStorage(scope);

    // 1. QuotaExceededError on first save rejects set() with NO saved receipt
    // and NO stored row.
    const h1 = makeHarness({
      viewer,
      relay,
      history: [root],
      storage,
      partitionEpoch: browserThreadTitleSyncEpoch(scope),
      stalledQuery: true,
    });
    h1.live.receive([root], { phase: "live", channelId: CHANNEL });
    const c1 = requireSync(h1);
    await c1.sync.ready();
    await expect(c1.set({ id: root.id }, true)).rejects.toThrow(/storage/i);
    expect(c1.sync.get(CHANNEL, root.id)).toBeUndefined();
    expect(await storage.get(root.id)).toBeUndefined();

    // 2. When localStorage becomes writable, save succeeds and records a
    // verified partitionEpoch.
    mode = "ok";
    const saved = await c1.set({ id: root.id }, true);
    expect(saved.durability).toBe("saved");
    expect((await storage.get(root.id))?.partitionEpoch).toBeTruthy();
    h1.owner.dispose();

    // 3. When localStorage is temporarily unreadable on reload, hydration does
    // NOT delete the valid stored row, and once readable again it restores and
    // confirms cleanly.
    mode = "unreadable";
    const h2 = makeHarness({
      viewer,
      relay,
      history: [root],
      storage,
      partitionEpoch: browserThreadTitleSyncEpoch(scope),
      retryDelaysMs: [15, 15, 15],
    });
    h2.live.receive([root], { phase: "live", channelId: CHANNEL });
    const c2 = requireSync(h2);
    await c2.sync.ready();
    expect(c2.sync.get(CHANNEL, root.id)).toBeUndefined();
    expect(await storage.get(root.id)).toBeDefined();

    mode = "ok";
    h2.live.state({ status: "retrying", routes: [] });
    h2.live.state({ status: "connected", routes: [] });
    await vi.waitFor(() => {
      expect(c2.sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    h2.owner.dispose();

    // 4. Deliberate removal via clearViewScope still purges on rejoin.
    clearViewScope(scope);
    const h3 = makeHarness({
      viewer,
      relay,
      history: [root],
      storage,
      partitionEpoch: browserThreadTitleSyncEpoch(scope),
    });
    h3.live.receive([root], { phase: "live", channelId: CHANNEL });
    const c3 = requireSync(h3);
    await c3.sync.ready();
    expect(c3.sync.get(CHANNEL, root.id)).toBeUndefined();
    expect(await storage.get(root.id)).toBeUndefined();
    h3.owner.dispose();
  });

  it("preserves concurrent first save racing stale purge across two windows on IndexedDB", async () => {
    installStubIndexedDb();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() {
        return store.size;
      },
      key: (index: number) => [...store.keys()][index] ?? null,
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    });

    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const root = signed(viewer, {
      kind: 9,
      content: "Concurrent first save vs stale purge",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const sharedBus = createMemoryBus();
    const storage1 = browserThreadTitleSyncStorage(scope);
    const storage2 = browserThreadTitleSyncStorage(scope);

    // Window 1 opens with no marker yet; Window 2 starts concurrently while
    // Window 1 performs the very first save (creating the epoch marker).
    const h1 = makeHarness({
      viewer,
      relay,
      history: [root],
      storage: storage1,
      partitionEpoch: browserThreadTitleSyncEpoch(scope),
      bus: sharedBus,
      stalledQuery: true,
    });
    h1.live.receive([root], { phase: "live", channelId: CHANNEL });
    const c1 = requireSync(h1);
    await c1.sync.ready();

    // Start Window 2's hydration/purge at the exact same tick as Window 1's
    // first save so Window 2 initially observed an absent epoch before opening
    // its IndexedDB readwrite transaction.
    const savePromise = c1.set({ id: root.id }, true);
    const h2 = makeHarness({
      viewer,
      relay,
      history: [root],
      storage: storage2,
      partitionEpoch: browserThreadTitleSyncEpoch(scope),
      bus: sharedBus,
      retryDelaysMs: [15, 15, 15],
    });
    h2.live.receive([root], { phase: "live", channelId: CHANNEL });
    const c2 = requireSync(h2);
    const [receipt] = await Promise.all([savePromise, c2.sync.ready()]);
    expect(receipt.durability).toBe("saved");

    // Neither Window 2's hydration nor its worker bulk wake may purge Window 1's
    // fresh save, and Window 2's live worker confirms it cleanly.
    await vi.waitFor(() => {
      expect(c2.sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    const stored = await storage1.get(root.id);
    expect(stored?.status).toBe("confirmed");
    expect(stored?.partitionEpoch).toBeTruthy();
    h1.owner.dispose();
    h2.owner.dispose();
  });

  it("never exposes unvalidated rows when epoch purge fails and recovers failed hydration via backoff and reconnect wake", async () => {
    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const obsoleteRoot = signed(viewer, {
      kind: 9,
      content: "Obsolete epoch row",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const pendingRoot = signed(viewer, {
      kind: 9,
      content: "Pending row across failed loadAll",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });

    // 1. Failed purgeInvalidEpoch must NEVER fall through to loadAll and expose
    // obsolete rows from a removed community.
    const backing1 = createMemoryThreadTitleSyncStorage(scope);
    await backing1.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: obsoleteRoot.id,
      claimed: true,
      partitionEpoch: "stale-epoch",
      now: 100_000,
    });
    let failPurge = true;
    const flakyPurgeStorage: ThreadTitleSyncStorage = {
      ...backing1,
      async purgeInvalidEpoch(activeEpoch) {
        if (failPurge) throw new Error("IDB write failure during purge");
        return backing1.purgeInvalidEpoch?.(activeEpoch) ?? false;
      },
    };
    const absentEpoch: ThreadTitleSyncEpoch = {
      read: () => ({ status: "absent", purged: true }),
      ensure: () => "new-epoch",
    };
    const h1 = makeHarness({
      viewer,
      relay,
      history: [obsoleteRoot],
      storage: flakyPurgeStorage,
      partitionEpoch: absentEpoch,
    });
    h1.live.receive([obsoleteRoot], { phase: "live", channelId: CHANNEL });
    const c1 = requireSync(h1);
    await c1.sync.ready();
    expect(c1.sync.get(CHANNEL, obsoleteRoot.id)).toBeUndefined();
    expect(h1.publishCalls).toHaveLength(0);

    // Once purge recovers on reconnect, the obsolete row is deleted and still
    // never published.
    failPurge = false;
    h1.live.state({ status: "retrying", routes: [] });
    h1.live.state({ status: "connected", routes: [] });
    await vi.waitFor(async () => {
      expect(await backing1.get(obsoleteRoot.id)).toBeUndefined();
    });
    expect(c1.sync.get(CHANNEL, obsoleteRoot.id)).toBeUndefined();
    expect(h1.publishCalls).toHaveLength(0);
    h1.owner.dispose();

    // 2. Failed initial loadAll leaves hydration incomplete; reconnect wake
    // retries hydration and syncs the pending row cleanly.
    const backing2 = createMemoryThreadTitleSyncStorage(scope);
    await backing2.saveLocalChoice({
      origin: ORIGIN,
      viewer: viewer.pubkey,
      channelId: CHANNEL,
      messageId: pendingRoot.id,
      claimed: true,
      now: 100_000,
    });
    let failLoad = true;
    const flakyLoadStorage: ThreadTitleSyncStorage = {
      ...backing2,
      async loadAll() {
        if (failLoad) throw new Error("transient IDB read failure");
        return backing2.loadAll();
      },
    };
    const h2 = makeHarness({
      viewer,
      relay,
      history: [pendingRoot],
      storage: flakyLoadStorage,
      retryDelaysMs: [15, 15, 15],
    });
    h2.live.receive([pendingRoot], { phase: "live", channelId: CHANNEL });
    const c2 = requireSync(h2);
    await c2.sync.ready();
    expect(c2.sync.get(CHANNEL, pendingRoot.id)).toBeUndefined();
    expect(h2.publishCalls).toHaveLength(0);

    // Reconnect triggers wake -> re-runs hydration -> spawns worker -> confirms.
    failLoad = false;
    h2.live.state({ status: "retrying", routes: [] });
    h2.live.state({ status: "connected", routes: [] });
    await vi.waitFor(() => {
      expect(c2.sync.get(CHANNEL, pendingRoot.id)?.status).toBe("confirmed");
    });
    expect(h2.publishCalls).toHaveLength(1);
    h2.owner.dispose();
  });

  it("allows Undo saved during the same second as a body edit whose preceding claim signed at t+1 while still refusing a genuine external title edit at t+1", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Original body",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const bodyEditAt150 = signed(viewer, {
      kind: 40003,
      created_at: 150,
      content: "Edited body at 150",
      tags: [
        ["h", CHANNEL],
        ["e", root.id],
      ],
    });
    const history: RelayEvent[] = [root, bodyEditAt150];
    let clock = 150_200; // Still inside second 150!
    const h = makeHarness({
      viewer,
      relay,
      history,
      now: () => clock,
      retryDelaysMs: [15, 15, 15],
    });
    h.live.receive(history, { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // Claim signs at created_at = max(150, 150 + 1) = 151 and confirms.
    await set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    const claimEvent = h.publishCalls[0];
    assert.exists(claimEvent);
    expect(claimEvent.created_at).toBe(151);

    // Undo is saved during the SAME second 150 (choiceSavedAt = 150_800,
    // floor = 150 < 151) BEFORE the local view even folds claimEvent (simulating
    // a fast Undo right as the preceding claim confirms). Because claimEvent.id
    // is tracked in knownOwnEditIds, Undo must NOT mistake it for another
    // device's choice and must confirm at created_at = 152.
    clock = 150_800;
    await set({ id: root.id }, false);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
      expect(sync.get(CHANNEL, root.id)?.claimed).toBe(false);
    });
    expect(h.publishCalls).toHaveLength(2);
    expect(h.publishCalls[1]?.created_at).toBe(152);
    h.owner.dispose();

    // Contrast: a genuine external title edit from another device at t+1 (not
    // in knownOwnEditIds) STILL refuses an older pending choice saved at t.
    const root2 = signed(viewer, {
      kind: 9,
      content: "External edit contrast",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const externalClaimAt151 = signed(viewer, {
      kind: 40003,
      created_at: 151,
      content: root2.content,
      tags: [
        ["h", CHANNEL],
        ["e", root2.id],
        ["thread-title", "1"],
      ],
    });
    const history2: RelayEvent[] = [root2, externalClaimAt151];
    const h2 = makeHarness({
      viewer,
      relay,
      history: history2,
      now: () => 150_800,
      retryDelaysMs: [15, 15, 15],
    });
    h2.live.receive([root2], { phase: "live", channelId: CHANNEL });
    const c2 = requireSync(h2);
    await c2.sync.ready();
    await c2.set({ id: root2.id }, false);
    await vi.waitFor(() => {
      expect(c2.sync.get(CHANNEL, root2.id)?.status).toBe("refused");
    });
    expect(h2.publishCalls).toHaveLength(0);
    h2.owner.dispose();
  });

  it("keeps in-flight signing paused during Clear Cache pending with zero signatures until clear finishes, then confirms", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Clear cache held across sign",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const clearEntered = deferred<void>();
    const releaseClear = deferred<void>();
    const queryEntered = deferred<void>();
    const releaseQuery = deferred<void>();
    let firstQuery = true;
    let signCalls = 0;

    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      retryDelaysMs: [15, 15, 15],
      onClearCache: async () => {
        clearEntered.resolve();
        await releaseClear.promise;
      },
      onQuery: async (_filters, _signal, _id, defaultQuery) => {
        if (firstQuery) {
          firstQuery = false;
          queryEntered.resolve();
          await releaseQuery.promise;
        }
        return defaultQuery();
      },
      onSign: async (_template, _signal, defaultSign) => {
        signCalls++;
        return defaultSign();
      },
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await set({ id: root.id }, true);
    await queryEntered.promise;

    // Hold persistence.clear open across the sign RPC so authorizeWrite throws
    // PublishNotSent ("Cache clear in progress").
    const clearing = h.owner.clearCache();
    await clearEntered.promise;
    releaseQuery.resolve();
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Must stay pending (never refused) with 0 signatures while clear is held.
    expect(signCalls).toBe(0);
    expect((await h.storage.get(root.id))?.status).toBe("pending");

    // Release Clear Cache and restore roster: retries cleanly and confirms.
    releaseClear.resolve();
    await clearing;
    h.live.receive([roster(relay, CHANNEL, [viewer.pubkey])]);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(signCalls).toBe(1);
    h.owner.dispose();
  });

  it("preserves monotonic revision and version floors across settled eviction so live windows accept fresh saves on evicted messages", async () => {
    installStubIndexedDb();
    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const target = signed(viewer, {
      kind: 9,
      content: "Evicted then edited again",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const history: RelayEvent[] = [target];
    const storage = browserThreadTitleSyncStorage(scope);
    let clock = 1_000;
    const h = makeHarness({
      viewer,
      relay,
      history,
      storage,
      now: () => clock,
      retryDelaysMs: [15, 15, 15],
    });
    h.live.receive([target], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // Claim and confirm target so the live window caches its settled receipt.
    await set({ id: target.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, target.id)?.status).toBe("confirmed");
    });
    const firstReceipt = sync.get(CHANNEL, target.id);
    assert.exists(firstReceipt);

    // Settle 205 later messages directly in storage so target's settled row is
    // evicted from disk while the live window still holds firstReceipt in RAM.
    for (let i = 0; i < 205; i++) {
      const msgId = (i + 1).toString(16).padStart(64, "0");
      const saved = await storage.saveLocalChoice({
        origin: ORIGIN,
        viewer: viewer.pubkey,
        channelId: CHANNEL,
        messageId: msgId,
        claimed: true,
        now: 2_000 + i,
      });
      await storage.recordTransition({
        messageId: msgId,
        operationId: saved.operationId,
        status: "confirmed",
        now: 3_000 + i,
      });
    }
    expect(await storage.get(target.id)).toBeUndefined();
    clock = 10_000;

    // Fresh local withdrawal on the evicted message must get a strictly higher
    // revision and version than firstReceipt so the live window accepts both
    // the pending receipt and the confirmed receipt.
    const nextReceipt = await set({ id: target.id }, false);
    expect(nextReceipt.revision).toBeGreaterThan(firstReceipt.revision);
    expect(sync.get(CHANNEL, target.id)?.claimed).toBe(false);
    expect(sync.get(CHANNEL, target.id)?.revision).toBe(nextReceipt.revision);

    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, target.id)?.status).toBe("confirmed");
      expect(sync.get(CHANNEL, target.id)?.claimed).toBe(false);
    });
    h.owner.dispose();
  });

  it("suspends worker preflight queries on beforeunload/pagehide and resumes cleanly on pageshow", async () => {
    const pageListeners = new Map<string, Set<() => void>>();
    let nextFrameId = 1;
    const frames = new Map<number, () => void>();
    vi.stubGlobal("window", {
      addEventListener(type: string, listener: () => void) {
        let set = pageListeners.get(type);
        if (!set) {
          set = new Set();
          pageListeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        pageListeners.get(type)?.delete(listener);
      },
      requestAnimationFrame(cb: () => void) {
        const id = nextFrameId++;
        frames.set(id, cb);
        return id;
      },
      cancelAnimationFrame(id: number) {
        frames.delete(id);
      },
    });
    const dispatchPage = (type: string) => {
      for (const listener of [...(pageListeners.get(type) ?? [])]) listener();
    };

    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Reload suspension target",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const queryStarted = deferred<void>();
    const queryAborted = deferred<void>();
    let firstQuery = true;
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      retryDelaysMs: [15, 15, 15],
      onQuery: async (_filters, signal, _id, defaultQuery) => {
        if (firstQuery) {
          firstQuery = false;
          queryStarted.resolve();
          return new Promise<RelayEvent[]>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                queryAborted.resolve();
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });
        }
        return defaultQuery();
      },
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await set({ id: root.id }, true);
    await queryStarted.promise;

    // Navigation unload suspends the worker and aborts the in-flight read-only
    // preflight query cleanly without refusing the saved choice.
    dispatchPage("beforeunload");
    dispatchPage("pagehide");
    await queryAborted.promise;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sync.get(CHANNEL, root.id)?.status).toBe("pending");
    expect(h.publishCalls).toHaveLength(0);

    // Restoring the page resumes the worker and confirms the pending choice.
    dispatchPage("pageshow");
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(h.publishCalls).toHaveLength(1);
    h.owner.dispose();
    expect(pageListeners.get("beforeunload")?.size ?? 0).toBe(0);
    expect(pageListeners.get("pagehide")?.size ?? 0).toBe(0);
    expect(pageListeners.get("pageshow")?.size ?? 0).toBe(0);
  });

  it("aborts stale preflight and preserves body edit B when B settles during a held removals query", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Body A",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const priorEdit = signed(viewer, {
      kind: 40003,
      content: "Body A edited",
      created_at: 101,
      tags: [
        ["h", CHANNEL],
        ["e", root.id],
      ],
    });
    const removalsHeld = deferred<void>();
    const removalsRelease = deferred<void>();
    let holdFirstRemovals = true;
    const h = makeHarness({
      viewer,
      relay,
      history: [root, priorEdit],
      retryDelaysMs: [15, 15, 15],
      onQuery: async (filters, signal, _id, defaultQuery) => {
        const isRemovals = filters.some(
          (filter) =>
            Array.isArray(filter["#e"]) && filter["#e"].includes(priorEdit.id),
        );
        if (isRemovals && holdFirstRemovals) {
          holdFirstRemovals = false;
          removalsHeld.resolve();
          await new Promise<void>((resolve, reject) => {
            if (signal.aborted) {
              reject(new DOMException("Aborted", "AbortError"));
              return;
            }
            const onAbort = () =>
              reject(new DOMException("Aborted", "AbortError"));
            signal.addEventListener("abort", onAbort, { once: true });
            void removalsRelease.promise.then(() => {
              signal.removeEventListener("abort", onAbort);
              resolve();
            });
          });
        }
        return defaultQuery();
      },
    });
    h.live.receive([root, priorEdit], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await set({ id: root.id }, true);
    await removalsHeld.promise;

    // While the worker's removals query is held, send and fully settle body edit B.
    const editBId = await h.session.messages.edit(root.id, "Body B", root.id);
    await vi.waitFor(() => {
      expect(h.history.some((ev) => ev.id === editBId)).toBe(true);
    });
    const editB = h.history.find((ev) => ev.id === editBId);
    assert.exists(editB);
    h.live.receive([editB], { phase: "live", channelId: CHANNEL });
    await vi.waitFor(() => {
      expect(h.session.outbox?.snapshot()).toHaveLength(0);
    });
    removalsRelease.resolve();

    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });

    // Worker must never publish stale "Body A edited"; final folded state keeps Body B + threadTitle.
    expect(h.publishCalls.some((ev) => ev.content === "Body A edited")).toBe(
      false,
    );
    const folded = foldMessages(CHANNEL, relay.pubkey, h.history).find(
      (row) => row.id === root.id,
    );
    expect(folded?.content).toBe("Body B");
    expect(folded?.threadTitle).toBe(true);
    h.owner.dispose();
  });

  it("coordinates timestamps and publication with concurrent body edits during sign and publish without ties", async () => {
    const viewer = keypair();
    const relay = keypair();
    const baseSec = 1_700_000_200;
    vi.spyOn(Date, "now").mockReturnValue(baseSec * 1000);
    const root = signed(viewer, {
      kind: 9,
      content: "Body A",
      created_at: baseSec - 10,
      tags: [["h", CHANNEL]],
    });
    const signHeld = deferred<void>();
    const signRelease = deferred<void>();
    const publishHeld = deferred<void>();
    const publishRelease = deferred<void>();
    let signCalls = 0;
    let firstPublishHeld = false;
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      now: () => baseSec * 1000,
      retryDelaysMs: [15, 15, 15],
      onSign: async (_template, _signal, defaultSign) => {
        signCalls++;
        if (signCalls === 1) {
          signHeld.resolve();
          await signRelease.promise;
        }
        return defaultSign();
      },
      onPublish: async (_event, _signal, defaultPublish) => {
        if (!firstPublishHeld) {
          firstPublishHeld = true;
          publishHeld.resolve();
          await publishRelease.promise;
        }
        await defaultPublish();
      },
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // Part 1: Body edit B starts while worker is signing "Body A" at baseSec.
    await set({ id: root.id }, true);
    await signHeld.promise;

    const editBId = await h.session.messages.edit(root.id, "Body B", root.id);
    await vi.waitFor(() => {
      expect(h.history.some((ev) => ev.id === editBId)).toBe(true);
    });
    const editB = h.history.find((ev) => ev.id === editBId);
    assert.exists(editB);
    // Outbox must strictly outrank the worker's reserved timestamp (no same-second tie).
    expect(editB.created_at).toBeGreaterThan(baseSec);
    h.live.receive([editB], { phase: "live", channelId: CHANNEL });
    await vi.waitFor(() => {
      expect(h.session.outbox?.snapshot()).toHaveLength(0);
    });
    signRelease.resolve();

    // Worker discards stale "Body A", re-preflights "Body B", and reaches publish.
    await publishHeld.promise;
    expect(h.publishCalls.some((ev) => ev.content === "Body A")).toBe(false);

    // Part 2: Body edit C starts at the exact same wall-clock second AFTER the
    // worker passed authorizePublish and entered wire publish.
    const editCId = await h.session.messages.edit(root.id, "Body C", root.id);
    await vi.waitFor(() => {
      expect(h.history.some((ev) => ev.id === editCId)).toBe(true);
    });
    const editC = h.history.find((ev) => ev.id === editCId);
    assert.exists(editC);
    publishRelease.resolve();

    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    const workerPublish = h.publishCalls.find((ev) => ev.content === "Body B");
    assert.exists(workerPublish);
    expect(editC.created_at).toBeGreaterThan(workerPublish.created_at);
    const folded = foldMessages(CHANNEL, relay.pubkey, h.history).find(
      (row) => row.id === root.id,
    );
    expect(folded?.content).toBe("Body C");
    expect(folded?.threadTitle).toBe(true);
    h.owner.dispose();
  });

  it("gives a body edit after claim+Undo in the same second a strictly higher created_at so it wins the fold", async () => {
    const viewer = keypair();
    const relay = keypair();
    const baseSec = 1_700_000_300;
    vi.spyOn(Date, "now").mockReturnValue(baseSec * 1000);
    const root = signed(viewer, {
      kind: 9,
      content: "Original body",
      created_at: baseSec - 10,
      tags: [["h", CHANNEL]],
    });
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      now: () => baseSec * 1000,
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    await set({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
      expect(sync.get(CHANNEL, root.id)?.claimed).toBe(true);
    });

    await set({ id: root.id }, false);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
      expect(sync.get(CHANNEL, root.id)?.claimed).toBe(false);
    });
    const undoEdit = h.publishCalls.at(-1);
    assert.exists(undoEdit);
    expect(undoEdit.created_at).toBe(baseSec + 1);

    // Body edit in the exact same wall-clock second `baseSec` must strictly outrank Undo.
    const bodyEditId = await h.session.messages.edit(
      root.id,
      "Body after undo",
      root.id,
    );
    await vi.waitFor(() => {
      expect(h.history.some((ev) => ev.id === bodyEditId)).toBe(true);
    });
    const bodyEdit = h.history.find((ev) => ev.id === bodyEditId);
    assert.exists(bodyEdit);
    expect(bodyEdit.created_at).toBeGreaterThan(undoEdit.created_at);

    const folded = foldMessages(CHANNEL, relay.pubkey, h.history).find(
      (row) => row.id === root.id,
    );
    expect(folded?.content).toBe("Body after undo");
    expect(folded?.threadTitle).toBeFalsy();
    h.owner.dispose();
  });

  it("refuses late multi-window lease acquisition after confirmation and never downgrades confirmed to unknown", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Lease race target",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const history: RelayEvent[] = [root];
    const sharedStorage = createMemoryThreadTitleSyncStorage(
      `${ORIGIN}:${viewer.pubkey}`,
    );
    const noopLock: ThreadTitleSyncLock = async (_name, run) => ({
      acquired: true,
      value: await run(),
    });
    const bus = createMemoryBus();
    let clockMs = 1_000_000;

    // Seed an uncertain edit via Window A's dropped initial publish.
    let dropFirst = true;
    const hA = makeHarness({
      viewer,
      relay,
      history,
      storage: sharedStorage,
      bus,
      lock: noopLock,
      now: () => clockMs,
      unknownRetransmitDelayMs: 5_000,
      multiWindowLeaseMs: 30_000,
      retryDelaysMs: [15, 15, 15],
      onPublish: async (_event, _signal, defaultPublish) => {
        if (dropFirst) {
          dropFirst = false;
          throw new Error("ambiguous drop");
        }
        await defaultPublish();
      },
    });
    hA.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync: syncA, set: setA } = requireSync(hA);
    await syncA.ready();

    await setA({ id: root.id }, true);
    await vi.waitFor(() => {
      expect(syncA.get(CHANNEL, root.id)?.status).toBe("unknown");
    });
    const storedUnknown = await sharedStorage.get(root.id);
    assert.exists(storedUnknown);
    const uncertainEditId = storedUnknown.uncertainEdits?.[0]?.editId;
    assert.exists(uncertainEditId);

    // Advance past retransmit delay so both windows enter recoverUncertainEdit.
    // Hold Window B's overlays preflight until Window A confirms and clears the lease.
    clockMs += 6_000;
    const bPreflightReady = deferred<void>();
    const bPreflightRelease = deferred<void>();
    let bPublishAttempts = 0;
    const hB = makeHarness({
      viewer,
      relay,
      history,
      storage: sharedStorage,
      bus,
      lock: noopLock,
      now: () => clockMs,
      unknownRetransmitDelayMs: 5_000,
      multiWindowLeaseMs: 30_000,
      retryDelaysMs: [15, 15, 15],
      onQuery: async (filters, _signal, _id, defaultQuery) => {
        const result = await defaultQuery();
        const isOverlays = filters.some(
          (f) => Array.isArray(f["#e"]) && f["#e"].includes(root.id),
        );
        if (isOverlays) {
          bPreflightReady.resolve();
          await bPreflightRelease.promise;
        }
        return result;
      },
      onPublish: async () => {
        bPublishAttempts++;
        throw new Error("late timeout from B");
      },
    });
    hB.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync: syncB } = requireSync(hB);
    await syncB.ready();
    await bPreflightReady.promise;

    // Now Window A recovers and confirms the uncertain edit, clearing uncertainEdits & lease.
    hA.live.state({ status: "retrying", routes: [] });
    hA.live.state({ status: "connected", routes: [] });
    await vi.waitFor(() => {
      expect(syncA.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    const afterConfirm = await sharedStorage.get(root.id);
    expect(afterConfirm?.status).toBe("confirmed");
    expect(afterConfirm?.uncertainEdits).toBeUndefined();
    expect(afterConfirm?.leaseOwner).toBeUndefined();

    // Release Window B: it has stale `reconstructed = matched` and attempts to lease.
    bPreflightRelease.resolve();
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(bPublishAttempts).toBe(0);
    const finalStored = await sharedStorage.get(root.id);
    expect(finalStored?.status).toBe("confirmed");
    expect(finalStored?.leaseOwner).toBeUndefined();
    expect(syncA.get(CHANNEL, root.id)?.status).toBe("confirmed");
    expect(syncB.get(CHANNEL, root.id)?.status).toBe("confirmed");

    // Storage boundary also refuses to downgrade an already-confirmed operation.
    const downgraded = await sharedStorage.recordTransition({
      messageId: root.id,
      operationId: storedUnknown.operationId,
      status: "unknown",
      editId: uncertainEditId,
      error: "late failure",
      now: clockMs + 100,
    });
    expect(downgraded?.status).toBe("confirmed");
    hA.owner.dispose();
    hB.owner.dispose();
  });

  it("allows threadTitleSync Undo in the same second right after legacy setThreadTitle(true) before echo", async () => {
    const viewer = keypair();
    const relay = keypair();
    const baseSec = 1_700_000_400;
    vi.spyOn(Date, "now").mockReturnValue(baseSec * 1000);
    const root = signed(viewer, {
      kind: 9,
      content: "Cross-API undo target",
      created_at: baseSec - 10,
      tags: [["h", CHANNEL]],
    });
    // Existing edit at baseSec forces legacy setThreadTitle(true) to use created_at = baseSec + 1.
    const priorEdit = signed(viewer, {
      kind: 40003,
      content: "Cross-API undo target edited",
      created_at: baseSec,
      tags: [
        ["h", CHANNEL],
        ["e", root.id],
      ],
    });
    const legacyPublishGate = deferred<void>();
    const h = makeHarness({
      viewer,
      relay,
      history: [root, priorEdit],
      now: () => baseSec * 1000,
      retryDelaysMs: [15, 15, 15],
      onWriterPublish: async (_event, _signal, defaultPublish) => {
        await legacyPublishGate.promise;
        await defaultPublish();
      },
    });
    h.live.receive([root, priorEdit], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // Legacy setThreadTitle(true) returns its editId at baseSec + 1 before relay echo.
    const legacyEditId = await h.session.messages.setThreadTitle(
      { id: root.id },
      true,
    );
    // Caller immediately undoes via threadTitleSync in the same second `baseSec`.
    const undoReceipt = await set({ id: root.id }, false);
    expect(undoReceipt.status).toBe("pending");

    // Now legacy edit lands on relay and settles.
    legacyPublishGate.resolve();
    await vi.waitFor(() => {
      expect(h.history.some((ev) => ev.id === legacyEditId)).toBe(true);
    });
    const legacyEv = h.history.find((ev) => ev.id === legacyEditId);
    assert.exists(legacyEv);
    expect(legacyEv.created_at).toBe(baseSec + 1);
    h.live.receive([legacyEv], { phase: "live", channelId: CHANNEL });

    // Undo must confirm (NOT refuse as SUPERSEDED_BY_NEWER_TITLE_ERROR).
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
      expect(sync.get(CHANNEL, root.id)?.claimed).toBe(false);
    });
    const folded = foldMessages(CHANNEL, relay.pubkey, h.history).find(
      (row) => row.id === root.id,
    );
    expect(folded?.threadTitle).toBeFalsy();
    h.owner.dispose();
  });

  it("defers with zero relay reads while an unsettled body edit or deletion is in the outbox and resumes on discard", async () => {
    const viewer = keypair();
    const relay = keypair();
    const root = signed(viewer, {
      kind: 9,
      content: "Defer before reads target",
      created_at: 100,
      tags: [["h", CHANNEL]],
    });
    const h = makeHarness({
      viewer,
      relay,
      history: [root],
      retryDelaysMs: [20, 20, 20],
      onWriterPublish: async () => {
        throw new PublishNotSent("temporary network outage");
      },
    });
    h.live.receive([root], { phase: "live", channelId: CHANNEL });
    const { sync, set } = requireSync(h);
    await sync.ready();

    // Enqueue a body edit that fails (non-refused) in the ordinary outbox.
    const failedEditId = await h.session.messages.edit(
      root.id,
      "Unsent body edit",
      root.id,
    );
    await vi.waitFor(() => {
      const item = h.session.outbox
        ?.snapshot()
        .find((entry) => entry.event.id === failedEditId);
      expect(item?.delivery).toBe("failed");
      expect(item?.refused).toBeFalsy();
    });

    // Save thread-title choice and wait across multiple retry ticks: 0 relay reads!
    await set({ id: root.id }, true);
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(sync.get(CHANNEL, root.id)?.status).toBe("pending");
    expect(h.backgroundQueries).toHaveLength(0);
    expect(h.publishCalls).toHaveLength(0);

    // Discarding the failed edit immediately resumes sync and confirms.
    await h.session.outbox?.dismiss(failedEditId);
    await vi.waitFor(() => {
      expect(sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
    });
    expect(h.publishCalls).toHaveLength(1);

    // Also verify cross-window / worker-only storage deferral on a pending kind-5
    // deletion seen via readLocalPendingOutbox: zero relay queries before defer.
    const root2 = signed(viewer, {
      kind: 9,
      content: "Cross-window pending delete target",
      created_at: 105,
      tags: [["h", CHANNEL]],
    });
    let crossWindowPending: RelayEvent[] = [
      signed(viewer, {
        kind: 5,
        content: "",
        created_at: 106,
        tags: [
          ["h", CHANNEL],
          ["e", root2.id],
        ],
      }),
    ];
    const storage2 = createMemoryThreadTitleSyncStorage(
      `${ORIGIN}:${viewer.pubkey}`,
      () => crossWindowPending,
    );
    const h2 = makeHarness({
      viewer,
      relay,
      history: [root2],
      storage: storage2,
      retryDelaysMs: [20, 20, 20],
    });
    h2.live.receive([root2], { phase: "live", channelId: CHANNEL });
    const { sync: sync2, set: set2 } = requireSync(h2);
    await sync2.ready();

    await set2({ id: root2.id }, true);
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(sync2.get(CHANNEL, root2.id)?.status).toBe("pending");
    expect(h2.backgroundQueries).toHaveLength(0);
    expect(h2.publishCalls).toHaveLength(0);

    crossWindowPending = [];
    await vi.waitFor(() => {
      expect(sync2.get(CHANNEL, root2.id)?.status).toBe("confirmed");
    });
    expect(h2.publishCalls).toHaveLength(1);
    h.owner.dispose();
    h2.owner.dispose();
  });

  it("persists confirmedEditCreatedAt across reload, peer windows, and older settling choices while keeping messages.edit synchronous during hydration", async () => {
    installStubIndexedDb();
    const viewer = keypair();
    const relay = keypair();
    const t = Math.floor(Date.now() / 1000);
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const clock = t * 1000 + 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const root = signed(viewer, {
      kind: 9,
      content: "Root",
      created_at: t - 90,
      tags: [["h", CHANNEL], [...imageIMeta]],
    });
    const history: RelayEvent[] = [root];
    const bus = createMemoryBus();
    const locks = createMemoryLocks();

    try {
      // Session A claims at t and undoes at t + 1.
      const a = makeHarness({
        viewer,
        relay,
        history,
        bus,
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        now: () => clock,
      });
      a.live.receive([root], { phase: "live", channelId: CHANNEL });
      const syncA = requireSync(a);
      await syncA.sync.ready();
      await a.session.outbox?.ready();

      for (const claimed of [true, false]) {
        await syncA.set({ id: root.id }, claimed);
        await vi.waitFor(() => {
          expect(syncA.sync.get(CHANNEL, root.id)?.status).toBe("confirmed");
          expect(syncA.sync.get(CHANNEL, root.id)?.claimed).toBe(claimed);
        });
      }
      const withdrawal = a.publishCalls.at(-1);
      assert.exists(withdrawal);
      expect(withdrawal.created_at).toBe(t + 1);
      const saved = await browserThreadTitleSyncStorage(scope).get(root.id);
      expect(saved?.confirmedEditCreatedAt).toBe(t + 1);
      expect(JSON.stringify(saved)).not.toContain("Root");
      expect(JSON.stringify(saved)).not.toContain("shot.png");
      a.owner.dispose();

      // Reload with ONLY the root loaded and storage.loadAll initially held:
      // messages.edit remains synchronous and durable outbox admission still
      // detects the persisted title floor (t + 1) so the body edit lands above it.
      const loadGate = deferred<void>();
      const loadHit = deferred<void>();
      const delayedStorage = browserThreadTitleSyncStorage(scope);
      const rawLoadAll = delayedStorage.loadAll.bind(delayedStorage);
      delayedStorage.loadAll = async () => {
        loadHit.resolve();
        await loadGate.promise;
        return rawLoadAll();
      };
      const b = makeHarness({
        viewer,
        relay,
        history,
        bus,
        lock: locks.lock,
        storage: delayedStorage,
        now: () => clock,
      });
      b.live.receive([root], { phase: "live", channelId: CHANNEL });
      const syncB = requireSync(b);
      await loadHit.promise;
      await b.session.outbox?.ready();

      const earlyId = b.session.messages.edit(root.id, "Early edit", root.id);
      expect(typeof earlyId).toBe("string");
      await vi.waitFor(() => {
        const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
          (row) => row.id === root.id,
        );
        expect(folded?.content).toBe("Early edit");
        expect(folded?.threadTitle).toBeFalsy();
      });
      const earlyWinner = history
        .filter((ev) => ev.kind === 40003 && ev.content === "Early edit")
        .sort((a, b) => b.created_at - a.created_at)[0];
      assert.exists(earlyWinner);
      expect(earlyWinner.created_at).toBe(t + 2);

      loadGate.resolve();
      await syncB.sync.ready();
      const editId = b.session.messages.edit(root.id, "NEW TEXT", root.id);
      expect(typeof editId).toBe("string");
      await vi.waitFor(() => {
        expect(history.some((ev) => ev.id === editId)).toBe(true);
      });
      const editEv = history.find((ev) => ev.id === editId);
      assert.exists(editEv);
      expect(editEv.created_at).toBeGreaterThanOrEqual(t + 2);
      await vi.waitFor(() => {
        const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
          (row) => row.id === root.id,
        );
        expect(folded?.content).toBe("NEW TEXT");
        expect(folded?.threadTitle).toBeFalsy();
      });
      b.owner.dispose();

      // Older pending choice settling after a newer local choice replaced
      // operationId still preserves and propagates confirmedEditCreatedAt.
      const root2 = signed(viewer, {
        kind: 9,
        content: "Root 2",
        created_at: t - 90,
        tags: [["h", CHANNEL]],
      });
      const history2: RelayEvent[] = [root2];
      const pubGate = deferred<void>();
      const pubHit = deferred<void>();
      let pubCount = 0;
      const c = makeHarness({
        viewer,
        relay,
        history: history2,
        bus,
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        now: () => clock,
        onPublish: async (_ev, _sig, run) => {
          pubCount++;
          if (pubCount === 1) {
            pubHit.resolve();
            await pubGate.promise;
          }
          await run();
        },
      });
      const peer = makeHarness({
        viewer,
        relay,
        history: history2,
        bus,
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        now: () => clock,
      });
      c.live.receive([root2], { phase: "live", channelId: CHANNEL });
      peer.live.receive([root2], { phase: "live", channelId: CHANNEL });
      await requireSync(c).sync.ready();
      await requireSync(peer).sync.ready();
      await peer.session.outbox?.ready();

      await requireSync(c).set({ id: root2.id }, true);
      await pubHit.promise;
      // Supersede while first publish is still in flight, then let first settle.
      await requireSync(c).set({ id: root2.id }, false);
      pubGate.resolve();
      await vi.waitFor(() => {
        expect(requireSync(c).sync.get(CHANNEL, root2.id)?.status).toBe(
          "confirmed",
        );
        expect(requireSync(c).sync.get(CHANNEL, root2.id)?.claimed).toBe(false);
      });
      const stored2 = await browserThreadTitleSyncStorage(scope).get(root2.id);
      expect(stored2?.confirmedEditCreatedAt).toBe(t + 1);
      // Peer window (which never loaded the edits) still stamps its body edit strictly after t + 1.
      const peerEditId = await peer.session.messages.edit(
        root2.id,
        "Peer edit",
        root2.id,
      );
      await vi.waitFor(() => {
        expect(history2.some((ev) => ev.id === peerEditId)).toBe(true);
      });
      const peerEdit = history2.find((ev) => ev.id === peerEditId);
      assert.exists(peerEdit);
      expect(peerEdit.created_at).toBe(t + 2);
      c.owner.dispose();
      peer.owner.dispose();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("coordinates cross-window body edits across delayed echoes and unloaded roots without blocking on prior settled seen rows", async () => {
    for (const retainRoot of [false, true]) {
      const { tables, encodeKey } = installStubIndexedDb();
      const shared = new Map<string, Record<string, unknown>>();
      tables.set("buzz-outbox-v2", shared);
      const viewer = keypair();
      const relay = keypair();
      const t = Math.floor(Date.now() / 1000);
      const scope = `${ORIGIN}:${viewer.pubkey}`;
      let clock = t * 1000 + 100;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
      const root = signed(viewer, {
        kind: 9,
        content: "Root",
        created_at: t - 90,
        tags: [["h", CHANNEL], [...imageIMeta]],
      });
      const base = signed(viewer, {
        kind: 40003,
        content: "A",
        created_at: t - 10,
        tags: [["h", CHANNEL], ["e", root.id], [...imageIMeta]],
      });
      // Pre-seed an old settled `seen` outbox row so we also prove old settled
      // rows stay nonblocking while newly settled ones force a fresh read.
      shared.set(encodeKey([scope, base.id]), {
        id: base.id,
        scope,
        operation: { event: base, signed: base, delivery: "seen" },
      });
      const history: RelayEvent[] = [root, base];
      const gate = deferred<void>();
      const hit = deferred<void>();
      const bus = createMemoryBus();
      const locks = createMemoryLocks();
      let holdFirstRemovals = true;

      const makeSharedBox = (): OutboxStorage => {
        const known = new Set<string>();
        return {
          load: async () =>
            [...shared.values()].map((entry) => {
              const row = entry as { id: string; operation: OutgoingEvent };
              known.add(row.id);
              return structuredClone(row.operation);
            }),
          save: (ops) => {
            for (const id of [...known]) {
              if (!ops.some((op) => op.event.id === id)) {
                known.delete(id);
                shared.delete(encodeKey([scope, id]));
              }
            }
            for (const operation of ops) {
              const id = operation.event.id;
              known.add(id);
              shared.set(encodeKey([scope, id]), {
                id,
                scope,
                operation: structuredClone(operation),
              });
            }
          },
        };
      };

      const seed = makeHarness({
        viewer,
        relay,
        history,
        bus: createMemoryBus(),
        lock: createMemoryLocks().lock,
        stalledQuery: true,
        storage: browserThreadTitleSyncStorage(scope),
        now: () => clock,
      });
      seed.live.receive([...history], { phase: "live", channelId: CHANNEL });
      const seedSync = requireSync(seed);
      await seedSync.sync.ready();
      const pending = await seedSync.set({ id: root.id }, true);
      expect(pending.status).toBe("pending");
      seed.owner.dispose();

      const a = makeHarness({
        viewer,
        relay,
        history,
        bus,
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        outboxStorage: makeSharedBox(),
        now: () => clock,
        retryDelaysMs: [20, 40],
        onQuery: async (filters, _signal, _id, query) => {
          if (
            holdFirstRemovals &&
            filters.some((f) => f["#e"]?.includes(base.id))
          ) {
            holdFirstRemovals = false;
            hit.resolve();
            await gate.promise;
          }
          return query();
        },
      });
      const b = makeHarness({
        viewer,
        relay,
        history,
        bus,
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        outboxStorage: makeSharedBox(),
        now: () => clock,
        retryDelaysMs: [20, 40],
      });

      try {
        if (retainRoot)
          a.live.receive([...history], { phase: "live", channelId: CHANNEL });
        b.live.receive([...history], { phase: "live", channelId: CHANNEL });
        await requireSync(a).sync.ready();
        await requireSync(b).sync.ready();
        await a.session.outbox?.ready();
        await b.session.outbox?.ready();
        await hit.promise;

        const editBId = await b.session.messages.edit(root.id, "B", root.id);
        await vi.waitFor(() => {
          expect(history.some((ev) => ev.id === editBId)).toBe(true);
        });
        const editB = history.find((ev) => ev.id === editBId);
        assert.exists(editB);
        b.live.receive([editB], { phase: "live", channelId: CHANNEL });
        await vi.waitFor(() => {
          const entry = shared.get(encodeKey([scope, editBId])) as
            | { operation: OutgoingEvent }
            | undefined;
          expect(entry?.operation.delivery).toBe("seen");
        });
        // Deliver echo to A when unloaded (retainRoot=false); delay echo when
        // retained (retainRoot=true) so both delayed-echo and unloaded-root paths run.
        if (!retainRoot)
          a.live.receive([editB], { phase: "live", channelId: CHANNEL });

        clock += 1200;
        gate.resolve();
        await vi.waitFor(() => {
          expect(requireSync(a).sync.get(CHANNEL, root.id)?.status).toBe(
            "confirmed",
          );
        });
        const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
          (row) => row.id === root.id,
        );
        expect(folded?.content).toBe("B");
        expect(folded?.threadTitle).toBeTruthy();
        expect(a.publishCalls).toHaveLength(1);
        expect(b.publishCalls).toHaveLength(0);
      } finally {
        gate.resolve();
        a.owner.dispose();
        b.owner.dispose();
        nowSpy.mockRestore();
      }
    }
  });

  it("avoids same-second timestamp ties when a peer window edits during an in-flight title publish", async () => {
    for (const echoToA of [false, true]) {
      const { tables, encodeKey } = installStubIndexedDb();
      const shared = new Map<string, Record<string, unknown>>();
      tables.set("buzz-outbox-v2", shared);
      const viewer = keypair();
      const relay = keypair();
      const t = Math.floor(Date.now() / 1000);
      const scope = `${ORIGIN}:${viewer.pubkey}`;
      const clock = t * 1000 + 100;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
      const root = signed(viewer, {
        kind: 9,
        content: "Root",
        created_at: t - 90,
        tags: [["h", CHANNEL], [...imageIMeta]],
      });
      const history: RelayEvent[] = [root];
      const gate = deferred<void>();
      const hit = deferred<void>();
      const bus = createMemoryBus();
      const locks = createMemoryLocks();

      const makeBox = (): OutboxStorage => ({
        load: async () =>
          [...shared.values()].map((entry) =>
            structuredClone((entry as { operation: OutgoingEvent }).operation),
          ),
        save: (ops) => {
          for (const operation of ops) {
            shared.set(encodeKey([scope, operation.event.id]), {
              id: operation.event.id,
              scope,
              operation: structuredClone(operation),
            });
          }
        },
      });

      const a = makeHarness({
        viewer,
        relay,
        history,
        bus,
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        outboxStorage: makeBox(),
        now: () => clock,
        onPublish: async (_ev, _sig, run) => {
          hit.resolve();
          await gate.promise;
          await run();
        },
      });
      const b = makeHarness({
        viewer,
        relay,
        history,
        bus,
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        outboxStorage: makeBox(),
        now: () => clock,
      });

      try {
        a.live.receive([root], { phase: "live", channelId: CHANNEL });
        b.live.receive([root], { phase: "live", channelId: CHANNEL });
        await requireSync(a).sync.ready();
        await requireSync(b).sync.ready();
        await a.session.outbox?.ready();
        await b.session.outbox?.ready();

        await requireSync(a).set({ id: root.id }, true);
        await hit.promise;

        const editBId = await b.session.messages.edit(root.id, "B", root.id);
        await vi.waitFor(() => {
          expect(history.some((ev) => ev.id === editBId)).toBe(true);
        });
        const editB = history.find((ev) => ev.id === editBId);
        assert.exists(editB);
        b.live.receive([editB], { phase: "live", channelId: CHANNEL });
        if (echoToA)
          a.live.receive([editB], { phase: "live", channelId: CHANNEL });

        gate.resolve();
        await vi.waitFor(() => {
          expect(requireSync(a).sync.get(CHANNEL, root.id)?.status).toBe(
            "confirmed",
          );
        });
        const titleEdit = a.publishCalls[0];
        assert.exists(titleEdit);
        expect(editB.created_at).not.toBe(titleEdit.created_at);
        expect(editB.created_at).toBeGreaterThan(titleEdit.created_at);
        const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
          (row) => row.id === root.id,
        );
        expect(folded?.content).toBe("B");
        expect(folded?.threadTitle).toBeTruthy();
      } finally {
        gate.resolve();
        a.owner.dispose();
        b.owner.dispose();
        nowSpy.mockRestore();
      }
    }
  });

  it("reconciles restored failed outbox rows in another window after peer discard or settlement while preserving locally owned sends", async () => {
    const { tables, encodeKey } = installStubIndexedDb();
    const shared = new Map<string, Record<string, unknown>>();
    tables.set("buzz-outbox-v2", shared);
    const viewer = keypair();
    const relay = keypair();
    const t = Math.floor(Date.now() / 1000);
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const clock = t * 1000 + 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const root = signed(viewer, {
      kind: 9,
      content: "Root",
      created_at: t - 90,
      tags: [["h", CHANNEL]],
    });
    const history: RelayEvent[] = [root];
    const bus = createMemoryBus();
    const locks = createMemoryLocks();

    const makeBox = (): OutboxStorage => {
      const known = new Set<string>();
      return {
        load: async () =>
          [...shared.values()].map((entry) => {
            const row = entry as { id: string; operation: OutgoingEvent };
            known.add(row.id);
            return structuredClone(row.operation);
          }),
        save: (ops) => {
          for (const id of [...known]) {
            if (!ops.some((op) => op.event.id === id)) {
              known.delete(id);
              shared.delete(encodeKey([scope, id]));
            }
          }
          for (const operation of ops) {
            const id = operation.event.id;
            known.add(id);
            shared.set(encodeKey([scope, id]), {
              id,
              scope,
              operation: structuredClone(operation),
            });
          }
        },
      };
    };

    const a = makeHarness({
      viewer,
      relay,
      history,
      bus,
      lock: locks.lock,
      storage: browserThreadTitleSyncStorage(scope),
      outboxStorage: makeBox(),
      now: () => clock,
      retryDelaysMs: [20, 20, 20],
      onWriterPublish: async () => {
        throw new PublishNotSent("offline");
      },
    });
    let b: ReturnType<typeof makeHarness> | undefined;
    try {
      a.live.receive([root], { phase: "live", channelId: CHANNEL });
      await requireSync(a).sync.ready();
      await a.session.outbox?.ready();

      const failedId = await a.session.messages.edit(root.id, "B", root.id);
      await vi.waitFor(() => {
        expect(
          a.session.outbox?.snapshot().find((op) => op.event.id === failedId)
            ?.delivery,
        ).toBe("failed");
      });

      b = makeHarness({
        viewer,
        relay,
        history,
        bus,
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        outboxStorage: makeBox(),
        now: () => clock,
        retryDelaysMs: [20, 20, 20],
      });
      b.live.receive([root], { phase: "live", channelId: CHANNEL });
      await requireSync(b).sync.ready();
      await b.session.outbox?.ready();
      expect(
        b.session.outbox?.snapshot().find((op) => op.event.id === failedId)
          ?.delivery,
      ).toBe("failed");

      // While A retains the failed row, B stays pending with zero relay queries.
      await requireSync(b).set({ id: root.id }, true);
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(requireSync(b).sync.get(CHANNEL, root.id)?.status).toBe("pending");
      expect(b.backgroundQueries).toHaveLength(0);

      // Once A dismisses the failed row, B reconciles its stale restored entry
      // against shared storage and confirms without touching locally owned sends.
      await a.session.outbox?.dismiss(failedId);
      expect(shared.size).toBe(0);
      await vi.waitFor(() => {
        const activeB = b;
        assert.exists(activeB);
        expect(requireSync(activeB).sync.get(CHANNEL, root.id)?.status).toBe(
          "confirmed",
        );
        expect(
          activeB.session.outbox
            ?.snapshot()
            .find((op) => op.event.id === failedId),
        ).toBeUndefined();
      });
    } finally {
      a.owner.dispose();
      b?.owner.dispose();
      nowSpy.mockRestore();
    }
  });

  it("recognizes a peer window's first legacy setThreadTitle(true) claim so Undo in another open window confirms", async () => {
    const { tables, encodeKey } = installStubIndexedDb();
    const shared = new Map<string, Record<string, unknown>>();
    tables.set("buzz-outbox-v2", shared);
    const viewer = keypair();
    const relay = keypair();
    const t = Math.floor(Date.now() / 1000);
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const clock = t * 1000 + 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const root = signed(viewer, {
      kind: 9,
      content: "Root",
      created_at: t - 90,
      tags: [["h", CHANNEL], [...imageIMeta]],
    });
    const base = signed(viewer, {
      kind: 40003,
      content: "A",
      created_at: t,
      tags: [["h", CHANNEL], ["e", root.id], [...imageIMeta]],
    });
    const history: RelayEvent[] = [root, base];
    const gate = deferred<void>();
    const hit = deferred<void>();
    const bus = createMemoryBus();
    const locks = createMemoryLocks();

    const makeBox = (): OutboxStorage => ({
      load: async () =>
        [...shared.values()].map((entry) =>
          structuredClone((entry as { operation: OutgoingEvent }).operation),
        ),
      save: (ops) => {
        for (const operation of ops) {
          shared.set(encodeKey([scope, operation.event.id]), {
            id: operation.event.id,
            scope,
            operation: structuredClone(operation),
          });
        }
      },
    });

    const a = makeHarness({
      viewer,
      relay,
      history,
      bus,
      lock: locks.lock,
      storage: browserThreadTitleSyncStorage(scope),
      outboxStorage: makeBox(),
      now: () => clock,
      retryDelaysMs: [20, 20, 20],
      onWriterPublish: async (_ev, _sig, run) => {
        hit.resolve();
        await gate.promise;
        await run();
      },
    });
    const b = makeHarness({
      viewer,
      relay,
      history,
      bus,
      lock: locks.lock,
      storage: browserThreadTitleSyncStorage(scope),
      outboxStorage: makeBox(),
      now: () => clock,
      retryDelaysMs: [20, 20, 20],
    });

    try {
      a.live.receive([...history], { phase: "live", channelId: CHANNEL });
      b.live.receive([...history], { phase: "live", channelId: CHANNEL });
      await requireSync(a).sync.ready();
      await requireSync(b).sync.ready();
      await a.session.outbox?.ready();
      await b.session.outbox?.ready();
      expect(requireSync(b).sync.get(CHANNEL, root.id)).toBeUndefined();

      const legacyId = await a.session.messages.setThreadTitle(
        { id: root.id },
        true,
      );
      await hit.promise;
      await requireSync(b).set({ id: root.id }, false);
      gate.resolve();

      await vi.waitFor(() => {
        expect(history.some((ev) => ev.id === legacyId)).toBe(true);
      });
      const legacyEv = history.find((ev) => ev.id === legacyId);
      assert.exists(legacyEv);
      a.live.receive([legacyEv], { phase: "live", channelId: CHANNEL });
      b.live.receive([legacyEv], { phase: "live", channelId: CHANNEL });

      await vi.waitFor(() => {
        expect(requireSync(b).sync.get(CHANNEL, root.id)?.status).toBe(
          "confirmed",
        );
      });
      const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
        (row) => row.id === root.id,
      );
      expect(folded?.content).toBe("A");
      expect(folded?.threadTitle).toBeFalsy();
    } finally {
      gate.resolve();
      a.owner.dispose();
      b.owner.dispose();
      nowSpy.mockRestore();
    }
  });

  it("defers conflicting title sync on refused body edits until retried to seen (preserving retry ID and timestamp) or discarded", async () => {
    const { tables, encodeKey } = installStubIndexedDb();
    const shared = new Map<string, Record<string, unknown>>();
    tables.set("buzz-outbox-v2", shared);
    const viewer = keypair();
    const relay = keypair();
    const t = Math.floor(Date.now() / 1000);
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    let clock = t * 1000 + 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const root = signed(viewer, {
      kind: 9,
      content: "Root",
      created_at: t - 90,
      tags: [["h", CHANNEL], [...imageIMeta]],
    });
    const history: RelayEvent[] = [root];
    const tries: RelayEvent[] = [];

    const box: OutboxStorage = {
      load: async () =>
        [...shared.values()].map((entry) =>
          structuredClone((entry as { operation: OutgoingEvent }).operation),
        ),
      save: (ops) => {
        for (const operation of ops) {
          shared.set(encodeKey([scope, operation.event.id]), {
            id: operation.event.id,
            scope,
            operation: structuredClone(operation),
          });
        }
      },
    };

    const a = makeHarness({
      viewer,
      relay,
      history,
      storage: browserThreadTitleSyncStorage(scope),
      outboxStorage: box,
      now: () => clock,
      retryDelaysMs: [20, 20, 20],
      onWriterPublish: async (ev, _sig, run) => {
        tries.push(ev);
        if (tries.length === 1) throw new PublishRejected("403");
        await run();
      },
    });

    try {
      a.live.receive([root], { phase: "live", channelId: CHANNEL });
      await requireSync(a).sync.ready();
      await a.session.outbox?.ready();

      const editId = await a.session.messages.edit(root.id, "B", root.id);
      await vi.waitFor(() => {
        expect(
          a.session.outbox?.snapshot().find((op) => op.event.id === editId)
            ?.refused,
        ).toBe(true);
      });

      // Advance clock so a premature title edit at t + 1 would outrank the
      // refused body edit's preserved timestamp t if it weren't deferred.
      clock += 1200;
      await requireSync(a).set({ id: root.id }, true);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(requireSync(a).sync.get(CHANNEL, root.id)?.status).toBe("pending");
      expect(a.publishCalls).toHaveLength(0);

      // Retry keeps exact same event ID and created_at; once seen, title sync
      // publishes on top of B so B is preserved.
      a.session.outbox?.retry(editId);
      await vi.waitFor(() => {
        expect(history.some((ev) => ev.id === editId)).toBe(true);
      });
      const editEv = history.find((ev) => ev.id === editId);
      assert.exists(editEv);
      a.live.receive([editEv], { phase: "live", channelId: CHANNEL });
      await vi.waitFor(() => {
        expect(requireSync(a).sync.get(CHANNEL, root.id)?.status).toBe(
          "confirmed",
        );
      });
      expect(tries).toHaveLength(2);
      const [firstTry, secondTry] = tries;
      assert.exists(firstTry);
      assert.exists(secondTry);
      expect(firstTry.id).toBe(secondTry.id);
      expect(firstTry.created_at).toBe(secondTry.created_at);
      const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
        (row) => row.id === root.id,
      );
      expect(folded?.content).toBe("B");
      expect(folded?.threadTitle).toBeTruthy();
    } finally {
      a.owner.dispose();
      nowSpy.mockRestore();
    }
  });

  it("orders cross-window body edits strictly above concurrent first claims and Undo even without BroadcastChannel delivery", async () => {
    const { tables, encodeKey } = installStubIndexedDb();
    const shared = new Map<string, Record<string, unknown>>();
    tables.set("buzz-outbox-v2", shared);
    vi.stubGlobal("navigator", {
      locks: {
        request: async (name: string, ...args: unknown[]): Promise<unknown> => {
          const fn = args.at(-1) as (lock: { name: string }) => unknown;
          return fn({ name });
        },
      },
    });
    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const t = Math.floor(Date.now() / 1000);
    const clock = t * 1000 + 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const locks = createMemoryLocks();

    for (const scenario of ["first-claim", "claim-then-undo"] as const) {
      tables.get(THREAD_TITLE_SYNC_DB)?.clear();
      shared.clear();
      const root = signed(viewer, {
        kind: 9,
        content: "Root",
        created_at: t - 90,
        tags: [["h", CHANNEL], [...imageIMeta]],
      });
      const history: RelayEvent[] = [root];
      const hit = deferred<void>();
      const gate = deferred<void>();
      const publishTarget = scenario === "first-claim" ? 1 : 2;
      let publishCount = 0;

      // Disconnected buses prove ordering does not depend on BroadcastChannel.
      const a = makeHarness({
        viewer,
        relay,
        history,
        bus: createMemoryBus(),
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        outboxStorage: browserOutboxStorage(scope),
        now: () => clock,
        retryDelaysMs: [20, 20, 20],
        onPublish: async (_ev, signal, run) => {
          publishCount++;
          if (publishCount === publishTarget) {
            hit.resolve();
            await gate.promise;
            signal.throwIfAborted();
          }
          await run();
        },
      });
      const b = makeHarness({
        viewer,
        relay,
        history,
        bus: createMemoryBus(),
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        outboxStorage: browserOutboxStorage(scope),
        now: () => clock,
        retryDelaysMs: [20, 20, 20],
      });

      try {
        a.live.receive([root], { phase: "live", channelId: CHANNEL });
        b.live.receive([root], { phase: "live", channelId: CHANNEL });
        await requireSync(a).sync.ready();
        await requireSync(b).sync.ready();
        await a.session.outbox?.ready();
        await b.session.outbox?.ready();

        await requireSync(a).set({ id: root.id }, true);
        if (scenario === "claim-then-undo") {
          await vi.waitFor(() => {
            expect(requireSync(a).sync.get(CHANNEL, root.id)?.status).toBe(
              "confirmed",
            );
          });
          await requireSync(a).set({ id: root.id }, false);
        }
        await hit.promise;

        // Peer window B edits body in the exact same second while A's title
        // publish is paused and no broadcast reached B.
        const bodyId = await b.session.messages.edit(root.id, "B", root.id);
        await vi.waitFor(() => {
          expect(history.some((ev) => ev.id === bodyId)).toBe(true);
        });
        const bodyEv = history.find((ev) => ev.id === bodyId);
        assert.exists(bodyEv);
        b.live.receive([bodyEv], { phase: "live", channelId: CHANNEL });
        await vi.waitFor(() => {
          const row = shared.get(encodeKey([scope, bodyId])) as
            | { operation: OutgoingEvent }
            | undefined;
          expect(row?.operation.delivery).toBe("seen");
        });

        gate.resolve();
        await vi.waitFor(() => {
          expect(requireSync(a).sync.get(CHANNEL, root.id)?.status).toBe(
            "confirmed",
          );
        });

        const edits = history.filter((ev) => ev.kind === 40003);
        const bodyEdits = edits.filter(
          (ev) => !ev.tags.some(([name]) => name === "thread-title"),
        );
        const titleEdits = edits.filter((ev) =>
          ev.tags.some(([name]) => name === "thread-title"),
        );
        expect(bodyEdits.length).toBeGreaterThanOrEqual(1);
        expect(titleEdits.length).toBeGreaterThanOrEqual(1);
        const maxBodyAt = Math.max(...bodyEdits.map((ev) => ev.created_at));
        const maxTitleAt = Math.max(...titleEdits.map((ev) => ev.created_at));
        expect(maxBodyAt).toBeGreaterThan(maxTitleAt);
        const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
          (row) => row.id === root.id,
        );
        expect(folded?.content).toBe("B");
        expect(Boolean(folded?.threadTitle)).toBe(scenario === "first-claim");

        // Durable edit-floor rows store zero plaintext or attachment metadata.
        const serialized = JSON.stringify([
          ...(tables.get(THREAD_TITLE_SYNC_DB)?.values() ?? []),
        ]);
        expect(serialized).not.toContain("Root");
        expect(serialized).not.toContain('"B"');
        expect(serialized).not.toContain("shot.png");
      } finally {
        gate.resolve();
        a.owner.dispose();
        b.owner.dispose();
      }
    }
    nowSpy.mockRestore();
  });

  it("preserves restored kind-9 recovery rows across peer dismissal instead of stripping them early", async () => {
    const viewer = keypair();
    const relay = keypair();
    const bus = createMemoryBus();
    const locks = createMemoryLocks();
    const event = signed(viewer, {
      kind: 9,
      content: "Orphaned follow-up",
      created_at: Math.floor(Date.now() / 1000) - 3600,
      tags: [["h", CHANNEL]],
    });
    const recovery = { key: "follow-up:orphan", value: "orphan" };
    let ops: OutgoingEvent[] = [
      { event, signed: event, delivery: "unknown", recovery },
    ];
    const makeSharedBox = (): OutboxStorage => ({
      load: async () => structuredClone(ops),
      save: async (next) => {
        ops = structuredClone([...next]);
      },
    });
    const a = makeHarness({
      viewer,
      relay,
      bus,
      lock: locks.lock,
      outboxStorage: makeSharedBox(),
    });
    const b = makeHarness({
      viewer,
      relay,
      bus,
      lock: locks.lock,
      outboxStorage: makeSharedBox(),
    });
    try {
      await a.session.outbox?.ready();
      await b.session.outbox?.ready();
      await requireSync(a).sync.ready();
      await requireSync(b).sync.ready();

      const hasOrphan = (h: ReturnType<typeof makeHarness>) =>
        Boolean(
          h.session.outbox
            ?.snapshot()
            .some(
              (item) =>
                item.event.id === event.id &&
                item.delivery === "unknown" &&
                item.recovery?.value === "orphan",
            ),
        );
      expect(hasOrphan(a)).toBe(true);
      expect(hasOrphan(b)).toBe(true);

      await b.session.outbox?.dismiss(event.id, recovery);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(hasOrphan(b)).toBe(false);
      expect(ops).toHaveLength(0);
      expect(hasOrphan(a)).toBe(true);

      await a.session.outbox?.dismiss(event.id, recovery);
      expect(hasOrphan(a)).toBe(false);
      expect([...a.publishCalls, ...b.publishCalls]).toHaveLength(0);
    } finally {
      a.owner.dispose();
      b.owner.dispose();
    }
  });

  it("prevents legacy setThreadTitle from rolling back intervening peer edits across both echo timings and keeps A's ready thread view current", async () => {
    const { tables, encodeKey } = installStubIndexedDb();
    const shared = new Map<string, Record<string, unknown>>();
    tables.set("buzz-outbox-v2", shared);
    vi.stubGlobal("navigator", {
      locks: {
        request: async (name: string, ...args: unknown[]): Promise<unknown> => {
          const fn = args.at(-1) as (lock: { name: string }) => unknown;
          return fn({ name });
        },
      },
    });
    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const t = Math.floor(Date.now() / 1000);
    const clock = t * 1000 + 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const locks = createMemoryLocks();

    for (const mode of [
      "no-live-echo",
      "live-echo-during-read",
      "live-echo-before-read",
    ] as const) {
      tables.get(THREAD_TITLE_SYNC_DB)?.clear();
      shared.clear();
      const root = signed(viewer, {
        kind: 9,
        content: "Root",
        created_at: t - 90,
        tags: [["h", CHANNEL], [...imageIMeta]],
      });
      const initialEdit = signed(viewer, {
        kind: 40003,
        content: "X",
        created_at: t - 30,
        tags: [["h", CHANNEL], ["e", root.id], [...imageIMeta]],
      });
      const history: RelayEvent[] = [root, initialEdit];
      const bus = createMemoryBus();
      const hit = deferred<void>();
      const gate = deferred<void>();
      let armed = false;

      const a = makeHarness({
        viewer,
        relay,
        history,
        bus,
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        outboxStorage: browserOutboxStorage(scope),
        now: () => clock,
        retryDelaysMs: [20, 20, 20],
        onForegroundQuery: async (filters, run) => {
          if (
            (filters[0] as ReadFilter & { thread_window?: unknown })
              ?.thread_window
          ) {
            return (
              threadWindowQuery(
                { relay, scope: ORIGIN, viewer: viewer.pubkey },
                filters,
                history,
              ) ?? []
            );
          }
          if (armed && filters[0]?.kinds?.join(",") === "5,9005") {
            armed = false;
            hit.resolve();
            await gate.promise;
          }
          return run();
        },
      });
      const b = makeHarness({
        viewer,
        relay,
        history,
        bus,
        lock: locks.lock,
        storage: browserThreadTitleSyncStorage(scope),
        outboxStorage: browserOutboxStorage(scope),
        now: () => clock,
        retryDelaysMs: [20, 20, 20],
      });

      const view = a.session.thread(CHANNEL, root.id);
      try {
        a.live.receive([...history], { phase: "live", channelId: CHANNEL });
        b.live.receive([...history], { phase: "live", channelId: CHANNEL });
        await requireSync(a).sync.ready();
        await requireSync(b).sync.ready();
        await a.session.outbox?.ready();
        await b.session.outbox?.ready();

        await view.refresh();
        expect(view.snapshot().status).toBe("ready");
        await vi.waitFor(() => expect(view.snapshot().root?.content).toBe("X"));

        armed = true;
        let claiming: Promise<string> | undefined;
        if (mode !== "live-echo-before-read") {
          claiming = a.session.messages.setThreadTitle({ id: root.id }, true);
          await hit.promise;
        }

        for (const body of ["Y", "Z"]) {
          const editId = await b.session.messages.edit(root.id, body, root.id);
          await vi.waitFor(() =>
            expect(history.some((ev) => ev.id === editId)).toBe(true),
          );
          const ev = history.find((item) => item.id === editId);
          assert.exists(ev);
          b.live.receive([ev], { phase: "live", channelId: CHANNEL });
          await vi.waitFor(() => {
            const row = shared.get(encodeKey([scope, editId])) as
              | { operation: OutgoingEvent }
              | undefined;
            expect(row?.operation.delivery).toBe("seen");
          });
          if (mode !== "no-live-echo") {
            a.live.receive([ev], { phase: "live", channelId: CHANNEL });
            await vi.waitFor(() =>
              expect(view.snapshot().root?.content).toBe(body),
            );
          }
        }

        if (mode === "live-echo-before-read") {
          claiming = a.session.messages.setThreadTitle({ id: root.id }, true);
          await hit.promise;
        }
        if (mode !== "no-live-echo") {
          expect(view.snapshot().root?.content).toBe("Z");
        }

        gate.resolve();
        assert.exists(claiming);
        const titleId = await claiming;
        await vi.waitFor(() =>
          expect(history.some((ev) => ev.id === titleId)).toBe(true),
        );
        const titleEv = history.find((ev) => ev.id === titleId);
        assert.exists(titleEv);
        a.live.receive([titleEv], { phase: "live", channelId: CHANNEL });

        const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
          (row) => row.id === root.id,
        );
        expect(folded?.content).toBe("Z");
        expect(folded?.threadTitle).toBeTruthy();
        await vi.waitFor(() => expect(view.snapshot().root?.content).toBe("Z"));
        expect(view.snapshot().status).toBe("ready");
      } finally {
        gate.resolve();
        view.dispose();
        a.owner.dispose();
        b.owner.dispose();
      }
    }
    nowSpy.mockRestore();
  });

  it("handles reverse peer discard, retains settled outbox receipts across unrelated saves, survives failed supersession, and scopes unavailable-storage guards to title-eligible edits", async () => {
    const { tables, encodeKey } = installStubIndexedDb();
    const shared = new Map<string, Record<string, unknown>>();
    tables.set("buzz-outbox-v2", shared);
    vi.stubGlobal("navigator", {
      locks: {
        request: async (name: string, ...args: unknown[]): Promise<unknown> => {
          const fn = args.at(-1) as (lock: { name: string }) => unknown;
          return fn({ name });
        },
      },
    });
    const viewer = keypair();
    const relay = keypair();
    const scope = `${ORIGIN}:${viewer.pubkey}`;
    const t = Math.floor(Date.now() / 1000);
    let clock = t * 1000 + 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const locks = createMemoryLocks();

    const makeEvents = () => {
      const root = signed(viewer, {
        kind: 9,
        content: "Root",
        created_at: t - 90,
        tags: [["h", CHANNEL], [...imageIMeta]],
      });
      const other = signed(viewer, {
        kind: 9,
        content: "Other",
        created_at: t - 80,
        tags: [["h", CHANNEL]],
      });
      const reply = signed(viewer, {
        kind: 9,
        content: "Reply",
        created_at: t - 60,
        tags: [
          ["h", CHANNEL],
          ["e", root.id, "", "root"],
          ["e", root.id, "", "reply"],
        ],
      });
      return { root, other, reply };
    };

    try {
      // 1. Reverse peer discard (A creates failed edit, B dismisses it -> A confirms)
      //    plus retained control (B does not dismiss -> A stays pending).
      for (const dismissInPeer of [true, false]) {
        tables.get(THREAD_TITLE_SYNC_DB)?.clear();
        shared.clear();
        const { root, other, reply } = makeEvents();
        const history: RelayEvent[] = [root, other, reply];
        const bus = createMemoryBus();
        let attempts = 0;
        const a = makeHarness({
          viewer,
          relay,
          history,
          bus,
          lock: locks.lock,
          storage: browserThreadTitleSyncStorage(scope),
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
          onWriterPublish: async (_ev, _sig, run) => {
            if (!attempts++) throw new PublishNotSent("offline");
            await run();
          },
        });
        let b: ReturnType<typeof makeHarness> | undefined;
        try {
          a.live.receive([...history], { phase: "live", channelId: CHANNEL });
          await requireSync(a).sync.ready();
          await a.session.outbox?.ready();
          const failedId = await a.session.messages.edit(root.id, "B", root.id);
          await vi.waitFor(() => {
            expect(
              a.session.outbox
                ?.snapshot()
                .find((op) => op.event.id === failedId)?.delivery,
            ).toBe("failed");
          });
          b = makeHarness({
            viewer,
            relay,
            history,
            bus,
            lock: locks.lock,
            storage: browserThreadTitleSyncStorage(scope),
            outboxStorage: browserOutboxStorage(scope),
            now: () => clock,
            retryDelaysMs: [20, 20, 20],
          });
          b.live.receive([...history], { phase: "live", channelId: CHANNEL });
          await requireSync(b).sync.ready();
          await b.session.outbox?.ready();
          if (dismissInPeer) {
            await b.session.outbox?.dismiss(failedId);
            expect(shared.size).toBe(0);
          }
          b.owner.dispose();

          await requireSync(a).set({ id: root.id }, true);
          if (dismissInPeer) {
            await vi.waitFor(() => {
              expect(requireSync(a).sync.get(CHANNEL, root.id)?.status).toBe(
                "confirmed",
              );
            });
            expect(
              a.session.outbox
                ?.snapshot()
                .find((op) => op.event.id === failedId),
            ).toBeUndefined();
          } else {
            await new Promise((resolve) => setTimeout(resolve, 120));
            expect(requireSync(a).sync.get(CHANNEL, root.id)?.status).toBe(
              "pending",
            );
          }
        } finally {
          a.owner.dispose();
          b?.owner.dispose();
        }
      }

      // 2. Peer-settled receipt retention across an unrelated outbox save.
      {
        tables.get(THREAD_TITLE_SYNC_DB)?.clear();
        shared.clear();
        const { root, other, reply } = makeEvents();
        const history: RelayEvent[] = [root, other, reply];
        const bus = createMemoryBus();
        let attempts = 0;
        const a = makeHarness({
          viewer,
          relay,
          history,
          bus,
          lock: locks.lock,
          storage: browserThreadTitleSyncStorage(scope),
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
          onWriterPublish: async (_ev, _sig, run) => {
            if (!attempts++) throw new PublishNotSent("offline");
            await run();
          },
        });
        let b: ReturnType<typeof makeHarness> | undefined;
        try {
          a.live.receive([...history], { phase: "live", channelId: CHANNEL });
          await requireSync(a).sync.ready();
          await a.session.outbox?.ready();
          const id = await a.session.messages.edit(root.id, "B", root.id);
          await vi.waitFor(() => {
            expect(
              a.session.outbox?.snapshot().find((op) => op.event.id === id)
                ?.delivery,
            ).toBe("failed");
          });
          b = makeHarness({
            viewer,
            relay,
            history,
            bus,
            lock: locks.lock,
            storage: browserThreadTitleSyncStorage(scope),
            outboxStorage: browserOutboxStorage(scope),
            now: () => clock,
            retryDelaysMs: [20, 20, 20],
          });
          b.live.receive([...history], { phase: "live", channelId: CHANNEL });
          await requireSync(b).sync.ready();
          await b.session.outbox?.ready();

          a.session.outbox?.retry(id);
          await vi.waitFor(() =>
            expect(history.some((ev) => ev.id === id)).toBe(true),
          );
          const seenEv = history.find((ev) => ev.id === id);
          assert.exists(seenEv);
          a.live.receive([seenEv], { phase: "live", channelId: CHANNEL });
          await vi.waitFor(() => {
            const row = shared.get(encodeKey([scope, id])) as
              | { operation: OutgoingEvent }
              | undefined;
            expect(row?.operation.delivery).toBe("seen");
          });

          const activeB = b;
          await requireSync(activeB).set({ id: root.id }, true);
          await vi.waitFor(() => {
            expect(
              requireSync(activeB).sync.get(CHANNEL, root.id)?.status,
            ).toBe("confirmed");
          });

          const unrelatedId = await activeB.session.messages.edit(
            other.id,
            "unrelated",
            other.id,
          );
          await vi.waitFor(() =>
            expect(history.some((ev) => ev.id === unrelatedId)).toBe(true),
          );
          const unrelatedEv = history.find((ev) => ev.id === unrelatedId);
          assert.exists(unrelatedEv);
          activeB.live.receive([unrelatedEv], {
            phase: "live",
            channelId: CHANNEL,
          });
          await vi.waitFor(() => {
            const row = shared.get(encodeKey([scope, unrelatedId])) as
              | { operation: OutgoingEvent }
              | undefined;
            expect(row?.operation.delivery).toBe("seen");
          });

          const retained = shared.get(encodeKey([scope, id])) as
            | { operation: OutgoingEvent }
            | undefined;
          expect(retained?.operation.delivery).toBe("seen");
        } finally {
          a.owner.dispose();
          b?.owner.dispose();
        }
      }

      // 3. Failed supersession still recognizes newer legacy withdrawal on reload.
      {
        tables.get(THREAD_TITLE_SYNC_DB)?.clear();
        shared.clear();
        const { root, other, reply } = makeEvents();
        const history: RelayEvent[] = [root, other, reply];
        const bus = createMemoryBus();
        const hit = deferred<void>();
        const gate = deferred<void>();
        const storage = browserThreadTitleSyncStorage(scope);
        const failingStorage: ThreadTitleSyncStorage = {
          ...storage,
          supersedePending: async () => {
            throw new Error("failed supersession");
          },
        };
        const a = makeHarness({
          viewer,
          relay,
          history,
          bus,
          lock: locks.lock,
          storage: failingStorage,
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
          onQuery: async (_f, signal, _id, run) => {
            hit.resolve();
            await gate.promise;
            signal.throwIfAborted();
            return run();
          },
        });
        let b: ReturnType<typeof makeHarness> | undefined;
        try {
          a.live.receive([...history], { phase: "live", channelId: CHANNEL });
          await requireSync(a).sync.ready();
          await a.session.outbox?.ready();
          await requireSync(a).set({ id: root.id }, true);
          await hit.promise;
          clock += 1200;
          const legacyId = await a.session.messages.setThreadTitle(
            { id: root.id },
            false,
          );
          await vi.waitFor(() =>
            expect(history.some((ev) => ev.id === legacyId)).toBe(true),
          );
          const legacyEv = history.find((ev) => ev.id === legacyId);
          assert.exists(legacyEv);
          a.live.receive([legacyEv], { phase: "live", channelId: CHANNEL });
          a.owner.dispose();
          gate.resolve();
          clock += 60_000;

          b = makeHarness({
            viewer,
            relay,
            history,
            bus,
            lock: locks.lock,
            storage: browserThreadTitleSyncStorage(scope),
            outboxStorage: browserOutboxStorage(scope),
            now: () => clock,
            retryDelaysMs: [20, 20, 20],
          });
          b.live.receive([...history], { phase: "live", channelId: CHANNEL });
          await requireSync(b).sync.ready();
          await b.session.outbox?.ready();
          await vi.waitFor(() => {
            const active = b;
            assert.exists(active);
            expect(requireSync(active).sync.get(CHANNEL, root.id)?.status).toBe(
              "refused",
            );
          });
          const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
            (row) => row.id === root.id,
          );
          expect(folded?.threadTitle).toBeFalsy();
        } finally {
          gate.resolve();
          a.owner.dispose();
          b?.owner.dispose();
        }
      }

      // 4. Unreadable localStorage on an empty store does not block edits, and
      //    reply edits never hit the title-sync floor guard even on storage error.
      {
        tables.get(THREAD_TITLE_SYNC_DB)?.clear();
        shared.clear();
        const { root, other, reply } = makeEvents();
        const history: RelayEvent[] = [root, other, reply];
        vi.stubGlobal("localStorage", {
          getItem() {
            throw new Error("storage blocked");
          },
          setItem() {},
          removeItem() {},
        });
        const a = makeHarness({
          viewer,
          relay,
          history,
          bus: createMemoryBus(),
          lock: locks.lock,
          storage: browserThreadTitleSyncStorage(scope),
          partitionEpoch: browserThreadTitleSyncEpoch(scope),
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
        });
        try {
          a.live.receive([...history], { phase: "live", channelId: CHANNEL });
          await requireSync(a).sync.ready();
          await a.session.outbox?.ready();
          const replyEditId = await a.session.messages.edit(
            reply.id,
            "new reply",
            reply.id,
          );
          await vi.waitFor(() =>
            expect(history.some((ev) => ev.id === replyEditId)).toBe(true),
          );
          const rootEditId = a.session.messages.edit(
            root.id,
            "new root",
            root.id,
          );
          await vi.waitFor(() =>
            expect(history.some((ev) => ev.id === rootEditId)).toBe(true),
          );
        } finally {
          a.owner.dispose();
          vi.unstubAllGlobals();
        }
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("keeps messages.edit synchronous, preserves ordinary editing when title storage fails, coordinates body-first races across primary and linked copies, and retires superseded follow-ups", async () => {
    const t = Math.floor(Date.now() / 1000);
    const clock = t * 1000 + 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      // 1. Synchronous string ID return + ordinary editing succeeds when title storage fails.
      {
        installStubIndexedDb();
        const viewer = keypair();
        const relay = keypair();
        const scope = `${ORIGIN}:${viewer.pubkey}`;
        const root = signed(viewer, {
          kind: 9,
          content: "A",
          created_at: t - 10,
          tags: [["h", CHANNEL]],
        });
        const history: RelayEvent[] = [root];
        const storage = browserThreadTitleSyncStorage(scope);
        storage.recordBodyAdmission = async () => {
          throw new Error("IndexedDB unavailable");
        };
        const h = makeHarness({
          viewer,
          relay,
          history,
          storage,
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
        });
        try {
          h.live.receive([root], { phase: "live", channelId: CHANNEL });
          await requireSync(h).sync.ready();
          await h.session.outbox?.ready();
          const editId = h.session.messages.edit(root.id, "B", root.id);
          expect(typeof editId).toBe("string");
          await vi.waitFor(() =>
            expect(history.some((ev) => ev.id === editId)).toBe(true),
          );
          const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
            (row) => row.id === root.id,
          );
          expect(folded?.content).toBe("B");
        } finally {
          h.owner.dispose();
        }
      }

      // 2. Body-first before outbox.save completes on both threadTitleSync.set and legacy setThreadTitle.
      for (const api of ["sync", "legacy"] as const) {
        installStubIndexedDb();
        const viewer = keypair();
        const relay = keypair();
        const scope = `${ORIGIN}:${viewer.pubkey}`;
        const root = signed(viewer, {
          kind: 9,
          content: "A",
          created_at: t - 10,
          tags: [["h", CHANNEL]],
        });
        const history: RelayEvent[] = [root];
        const locks = createMemoryLocks();
        const saveHit = deferred<void>();
        const saveGate = deferred<void>();
        const rawOutbox = browserOutboxStorage(scope);
        let held = false;
        const outboxB: OutboxStorage = {
          ...rawOutbox,
          async save(operations, options) {
            if (
              !held &&
              operations.some(
                (item) =>
                  item.event.kind === 40003 &&
                  !item.event.tags.some(([name]) => name === "thread-title"),
              )
            ) {
              held = true;
              saveHit.resolve();
              await saveGate.promise;
            }
            return rawOutbox.save(operations, options);
          },
        };
        const a = makeHarness({
          viewer,
          relay,
          history,
          bus: createMemoryBus(),
          lock: locks.lock,
          storage: browserThreadTitleSyncStorage(scope),
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
        });
        const b = makeHarness({
          viewer,
          relay,
          history,
          bus: createMemoryBus(),
          lock: locks.lock,
          storage: browserThreadTitleSyncStorage(scope),
          outboxStorage: outboxB,
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
        });
        try {
          a.live.receive([root], { phase: "live", channelId: CHANNEL });
          b.live.receive([root], { phase: "live", channelId: CHANNEL });
          await requireSync(a).sync.ready();
          await requireSync(b).sync.ready();
          await a.session.outbox?.ready();
          await b.session.outbox?.ready();

          const bodyId = b.session.messages.edit(root.id, "B", root.id);
          expect(typeof bodyId).toBe("string");
          await saveHit.promise;

          const titlePromise =
            api === "sync"
              ? requireSync(a).set({ id: root.id }, true)
              : a.session.messages.setThreadTitle({ id: root.id }, true);
          await vi.waitFor(() => {
            expect(
              history.some(
                (ev) =>
                  ev.kind === 40003 &&
                  ev.tags.some(([name]) => name === "thread-title"),
              ),
            ).toBe(true);
          });

          saveGate.resolve();
          await titlePromise;
          await vi.waitFor(() => {
            const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
              (row) => row.id === root.id,
            );
            expect(folded?.content).toBe("B");
            expect(Boolean(folded?.threadTitle)).toBe(true);
          });
        } finally {
          saveGate.resolve();
          a.owner.dispose();
          b.owner.dispose();
        }
      }

      // 3. Linked send-to-channel copy edit coordinates with concurrent title claim on the copy.
      {
        installStubIndexedDb();
        const viewer = keypair();
        const relay = keypair();
        const scope = `${ORIGIN}:${viewer.pubkey}`;
        const root = signed(viewer, {
          kind: 9,
          content: "Root",
          created_at: t - 30,
          tags: [["h", CHANNEL]],
        });
        const reply = signed(viewer, {
          kind: 9,
          content: "Reply A",
          created_at: t - 20,
          tags: [
            ["h", CHANNEL],
            ["e", root.id, "", "root"],
          ],
        });
        const copy = signed(viewer, {
          kind: 9,
          content: "Reply A",
          created_at: t - 20,
          tags: [
            ["h", CHANNEL],
            ["buzz:copy-of", reply.id],
          ],
        });
        const history: RelayEvent[] = [root, reply, copy];
        const locks = createMemoryLocks();
        const saveHit = deferred<void>();
        const saveGate = deferred<void>();
        const rawOutbox = browserOutboxStorage(scope);
        let heldCopy = false;
        const outboxB: OutboxStorage = {
          ...rawOutbox,
          async save(operations, options) {
            if (
              !heldCopy &&
              operations.some(
                (item) =>
                  item.event.kind === 40003 &&
                  item.event.tags.some(
                    ([name, id]) => name === "e" && id === copy.id,
                  ),
              )
            ) {
              heldCopy = true;
              saveHit.resolve();
              await saveGate.promise;
            }
            return rawOutbox.save(operations, options);
          },
        };
        const a = makeHarness({
          viewer,
          relay,
          history,
          bus: createMemoryBus(),
          lock: locks.lock,
          storage: browserThreadTitleSyncStorage(scope),
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
        });
        const b = makeHarness({
          viewer,
          relay,
          history,
          bus: createMemoryBus(),
          lock: locks.lock,
          storage: browserThreadTitleSyncStorage(scope),
          outboxStorage: outboxB,
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
        });
        try {
          a.live.receive([root, reply, copy], {
            phase: "live",
            channelId: CHANNEL,
          });
          b.live.receive([root, reply, copy], {
            phase: "live",
            channelId: CHANNEL,
          });
          await requireSync(a).sync.ready();
          await requireSync(b).sync.ready();
          await a.session.outbox?.ready();
          await b.session.outbox?.ready();

          b.session.messages.edit(reply.id, "Edited both", reply.id);
          await saveHit.promise;

          await requireSync(a).set({ id: copy.id }, true);
          await vi.waitFor(() =>
            expect(requireSync(a).sync.get(CHANNEL, copy.id)?.status).toBe(
              "confirmed",
            ),
          );

          saveGate.resolve();
          await vi.waitFor(() => {
            const foldedCopy = foldMessages(
              CHANNEL,
              relay.pubkey,
              history,
            ).find((row) => row.id === copy.id);
            const foldedReply = foldMessages(
              CHANNEL,
              relay.pubkey,
              history,
            ).find((row) => row.id === reply.id);
            expect(foldedReply?.content).toBe("Edited both");
            expect(foldedCopy?.content).toBe("Edited both");
            expect(Boolean(foldedCopy?.threadTitle)).toBe(true);
          });
        } finally {
          saveGate.resolve();
          a.owner.dispose();
          b.owner.dispose();
        }
      }

      // 4. Newer body edit "C" retires a superseded follow-up for "B" cleanly without error banners.
      {
        installStubIndexedDb();
        const viewer = keypair();
        const relay = keypair();
        const scope = `${ORIGIN}:${viewer.pubkey}`;
        const root = signed(viewer, {
          kind: 9,
          content: "A",
          created_at: t - 10,
          tags: [["h", CHANNEL]],
        });
        const history: RelayEvent[] = [root];
        const locks = createMemoryLocks();
        const followUpSaveHit = deferred<void>();
        const followUpSaveGate = deferred<void>();
        const rawOutbox = browserOutboxStorage(scope);
        let firstBId: string | undefined;
        let heldFollowUp = false;
        const outboxB: OutboxStorage = {
          ...rawOutbox,
          async save(operations, options) {
            if (
              !heldFollowUp &&
              firstBId !== undefined &&
              operations.some(
                (item) =>
                  item.event.kind === 40003 &&
                  item.event.content === "B" &&
                  item.event.id !== firstBId,
              )
            ) {
              heldFollowUp = true;
              followUpSaveHit.resolve();
              await followUpSaveGate.promise;
            }
            return rawOutbox.save(operations, options);
          },
        };
        const a = makeHarness({
          viewer,
          relay,
          history,
          bus: createMemoryBus(),
          lock: locks.lock,
          storage: browserThreadTitleSyncStorage(scope),
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
        });
        const b = makeHarness({
          viewer,
          relay,
          history,
          bus: createMemoryBus(),
          lock: locks.lock,
          storage: browserThreadTitleSyncStorage(scope),
          outboxStorage: outboxB,
          now: () => clock,
        });
        try {
          a.live.receive([root], { phase: "live", channelId: CHANNEL });
          b.live.receive([root], { phase: "live", channelId: CHANNEL });
          await requireSync(a).sync.ready();
          await requireSync(b).sync.ready();
          await a.session.outbox?.ready();
          await b.session.outbox?.ready();

          // Claim title at t first so B at t collides and schedules follow-up B at t + 1.
          await requireSync(a).set({ id: root.id }, true);
          await vi.waitFor(() =>
            expect(requireSync(a).sync.get(CHANNEL, root.id)?.status).toBe(
              "confirmed",
            ),
          );

          firstBId = b.session.messages.edit(root.id, "B", root.id);
          await followUpSaveHit.promise;

          // Newer edit "C" lands before B's follow-up publishes.
          const cId = b.session.messages.edit(root.id, "C", root.id);
          followUpSaveGate.resolve();
          await vi.waitFor(() =>
            expect(history.some((ev) => ev.id === cId)).toBe(true),
          );

          await vi.waitFor(() => {
            expect(b.session.outbox?.snapshot() ?? []).toHaveLength(0);
          });
          // Follow-up "B" retired without publishing a second "B" over "C".
          expect(
            history.filter((ev) => ev.kind === 40003 && ev.content === "B"),
          ).toHaveLength(1);
          const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
            (row) => row.id === root.id,
          );
          expect(folded?.content).toBe("C");
          expect(Boolean(folded?.threadTitle)).toBe(true);
        } finally {
          followUpSaveGate.resolve();
          a.owner.dispose();
          b.owner.dispose();
        }
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("revalidates legacy setThreadTitle after readLocalOutboxState and allocateEditTimestamp when a live edit arrives mid-flight", async () => {
    const t = Math.floor(Date.now() / 1000);
    const clock = t * 1000 + 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      for (const hook of [
        "readLocalOutboxState",
        "allocateEditTimestamp",
      ] as const) {
        installStubIndexedDb();
        const viewer = keypair();
        const relay = keypair();
        const scope = `${ORIGIN}:${viewer.pubkey}`;
        const root = signed(viewer, {
          kind: 9,
          content: "A",
          created_at: t - 10,
          tags: [["h", CHANNEL]],
        });
        const liveEdit = signed(viewer, {
          kind: 40003,
          content: "Z",
          created_at: t - 1,
          tags: [
            ["h", CHANNEL],
            ["e", root.id],
          ],
        });
        const history: RelayEvent[] = [root];
        const hit = deferred<void>();
        const gate = deferred<void>();
        const rawStorage = browserThreadTitleSyncStorage(scope);
        let paused = false;
        let hReady = false;
        if (
          hook === "readLocalOutboxState" &&
          rawStorage.readLocalOutboxState
        ) {
          const origRead = rawStorage.readLocalOutboxState.bind(rawStorage);
          rawStorage.readLocalOutboxState = async (messageId) => {
            const res = await origRead(messageId);
            if (!paused && hReady) {
              paused = true;
              hit.resolve();
              await gate.promise;
            }
            return res;
          };
        }
        if (
          hook === "allocateEditTimestamp" &&
          rawStorage.allocateEditTimestamp
        ) {
          const origAlloc = rawStorage.allocateEditTimestamp.bind(rawStorage);
          rawStorage.allocateEditTimestamp = async (input) => {
            const res = await origAlloc(input);
            if (!paused) {
              paused = true;
              hit.resolve();
              await gate.promise;
            }
            return res;
          };
        }
        const h = makeHarness({
          viewer,
          relay,
          history,
          storage: rawStorage,
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
        });
        try {
          h.live.receive([root], { phase: "live", channelId: CHANNEL });
          await requireSync(h).sync.ready();
          await h.session.outbox?.ready();
          hReady = true;

          const promise = h.session.messages.setThreadTitle(
            { id: root.id },
            true,
          );
          await hit.promise;
          history.push(liveEdit);
          h.live.receive([liveEdit], { phase: "live", channelId: CHANNEL });
          gate.resolve();

          const titleEditId = await promise;
          await vi.waitFor(() =>
            expect(history.some((ev) => ev.id === titleEditId)).toBe(true),
          );
          const publishedTitle = history.find((ev) => ev.id === titleEditId);
          assert.exists(publishedTitle);
          expect(publishedTitle.content).toBe("Z");
          const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
            (row) => row.id === root.id,
          );
          expect(folded?.content).toBe("Z");
          expect(Boolean(folded?.threadTitle)).toBe(true);
        } finally {
          gate.resolve();
          h.owner.dispose();
        }
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("guards threadTitleSync.set initial send and uncertain recovery at the last handoff before transport.publish", async () => {
    const t = Math.floor(Date.now() / 1000);
    let clock = t * 1000 + 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      // 1. Initial send: live edit arrives before or after recordPrePublish -> never publishes stale "A".
      for (const timing of ["before", "after"] as const) {
        installStubIndexedDb();
        const viewer = keypair();
        const relay = keypair();
        const scope = `${ORIGIN}:${viewer.pubkey}`;
        const root = signed(viewer, {
          kind: 9,
          content: "A",
          created_at: t - 10,
          tags: [["h", CHANNEL]],
        });
        const liveEdit = signed(viewer, {
          kind: 40003,
          content: "Z",
          created_at: t - 1,
          tags: [
            ["h", CHANNEL],
            ["e", root.id],
          ],
        });
        const history: RelayEvent[] = [root];
        const hit = deferred<void>();
        const gate = deferred<void>();
        const storage = browserThreadTitleSyncStorage(scope);
        const origPre = storage.recordPrePublish.bind(storage);
        let paused = false;
        storage.recordPrePublish = async (input) => {
          if (!paused && timing === "before") {
            paused = true;
            hit.resolve();
            await gate.promise;
          }
          const res = await origPre(input);
          if (!paused && timing === "after") {
            paused = true;
            hit.resolve();
            await gate.promise;
          }
          return res;
        };
        const h = makeHarness({
          viewer,
          relay,
          history,
          storage,
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
        });
        try {
          h.live.receive([root], { phase: "live", channelId: CHANNEL });
          await requireSync(h).sync.ready();
          await h.session.outbox?.ready();

          await requireSync(h).set({ id: root.id }, true);
          await hit.promise;
          history.push(liveEdit);
          h.live.receive([liveEdit], { phase: "live", channelId: CHANNEL });
          gate.resolve();

          await vi.waitFor(() =>
            expect(requireSync(h).sync.get(CHANNEL, root.id)?.status).toBe(
              "confirmed",
            ),
          );
          expect(h.publishCalls.map((ev) => ev.content)).toEqual(["Z"]);
          const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
            (row) => row.id === root.id,
          );
          expect(folded?.content).toBe("Z");
          expect(Boolean(folded?.threadTitle)).toBe(true);
        } finally {
          gate.resolve();
          h.owner.dispose();
        }
      }

      // 2. Uncertain recovery: before/after updateUncertainEdit blocks stale replay and preserves
      // prior unknown, while unchanged-text control replays the exact same edit ID.
      for (const mode of ["before", "after", "control"] as const) {
        installStubIndexedDb();
        const viewer = keypair();
        const relay = keypair();
        const scope = `${ORIGIN}:${viewer.pubkey}`;
        const root = signed(viewer, {
          kind: 9,
          content: "X",
          created_at: t - 10,
          tags: [["h", CHANNEL]],
        });
        const liveEdit = signed(viewer, {
          kind: 40003,
          content: "Z",
          created_at: t - 1,
          tags: [
            ["h", CHANNEL],
            ["e", root.id],
          ],
        });
        const history: RelayEvent[] = [root];
        let failFirst = true;
        const firstEvent = deferred<RelayEvent>();
        const hit = deferred<void>();
        const gate = deferred<void>();
        const storage = browserThreadTitleSyncStorage(scope);
        assert.exists(storage.updateUncertainEdit);
        const origUpdate = storage.updateUncertainEdit.bind(storage);
        let paused = false;
        storage.updateUncertainEdit = async (input) => {
          if (!paused && mode === "before") {
            paused = true;
            hit.resolve();
            await gate.promise;
          }
          const res = await origUpdate(input);
          if (!paused && mode === "after") {
            paused = true;
            hit.resolve();
            await gate.promise;
          }
          return res;
        };
        const replayCalls: RelayEvent[] = [];
        const h = makeHarness({
          viewer,
          relay,
          history,
          storage,
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
          unknownRetransmitDelayMs: 20,
          onPublish: async (event, _signal, defaultPublish) => {
            if (failFirst) {
              failFirst = false;
              firstEvent.resolve(event);
              throw new Error("ambiguous timeout");
            }
            replayCalls.push(event);
            await defaultPublish();
          },
        });
        try {
          h.live.receive([root], { phase: "live", channelId: CHANNEL });
          await requireSync(h).sync.ready();
          await h.session.outbox?.ready();

          await requireSync(h).set({ id: root.id }, true);
          const initialEv = await firstEvent.promise;
          await vi.waitFor(() =>
            expect(requireSync(h).sync.get(CHANNEL, root.id)?.status).toBe(
              "unknown",
            ),
          );
          clock += 100;
          h.live.state({ status: "retrying", routes: [] });
          h.live.state({ status: "connected", routes: [] });

          if (mode === "control") {
            await vi.waitFor(() =>
              expect(requireSync(h).sync.get(CHANNEL, root.id)?.status).toBe(
                "confirmed",
              ),
            );
            expect(replayCalls.map((ev) => ev.id)).toEqual([initialEv.id]);
            expect(replayCalls.map((ev) => ev.content)).toEqual(["X"]);
          } else {
            await hit.promise;
            history.push(liveEdit);
            h.live.receive([liveEdit], { phase: "live", channelId: CHANNEL });
            gate.resolve();

            // Wait for recovery to abort stale replay and confirm via fresh "Z" or stay unknown preserving prior E0.
            await vi.waitFor(() => {
              const snap = requireSync(h).sync.get(CHANNEL, root.id);
              expect(
                snap?.status === "unknown" || snap?.status === "confirmed",
              ).toBe(true);
            });
            // Even after another wake, stale "X" must never replay once "Z" is live,
            // and the prior uncertain edit ID remains tracked until resolved.
            clock += 100;
            h.live.state({ status: "retrying", routes: [] });
            h.live.state({ status: "connected", routes: [] });
            await new Promise((r) => setTimeout(r, 80));
            expect(replayCalls.some((ev) => ev.content === "X")).toBe(false);
            const stored = await storage.get(root.id);
            expect(
              stored?.uncertainEdits?.some((u) => u.editId === initialEv.id),
            ).toBe(true);
          }
        } finally {
          gate.resolve();
          h.owner.dispose();
        }
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("handles same-second and in-flight legacy withdrawals, disconnected peer settled readback, and clearViewScope edit-floor cleanup", async () => {
    const t = Math.floor(Date.now() / 1000);
    const clock = t * 1000 + 100;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      // 1. Same-second legacy withdrawal after failed supersession AND in-flight claim receiving
      // legacy withdrawal then PublishNotSent converge to claimed: false without breaking Undo.
      for (const scenario of ["same-second", "inflight-not-sent"] as const) {
        installStubIndexedDb();
        const viewer = keypair();
        const relay = keypair();
        const scope = `${ORIGIN}:${viewer.pubkey}`;
        const root = signed(viewer, {
          kind: 9,
          content: "Root",
          created_at: t - 20,
          tags: [["h", CHANNEL]],
        });
        const history: RelayEvent[] = [root];
        const locks = createMemoryLocks();
        const storage = browserThreadTitleSyncStorage(scope);
        const publishHit = deferred<void>();
        const publishGate = deferred<void>();
        let attempts = 0;

        const a = makeHarness({
          viewer,
          relay,
          history,
          bus: createMemoryBus(),
          lock: locks.lock,
          storage,
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
          onPublish: async (_event, _signal, defaultPublish) => {
            attempts += 1;
            if (attempts === 1) {
              publishHit.resolve();
              await publishGate.promise;
              throw new PublishNotSent("offline before send");
            }
            await defaultPublish();
          },
        });
        try {
          a.live.receive([root], { phase: "live", channelId: CHANNEL });
          await requireSync(a).sync.ready();
          await a.session.outbox?.ready();

          if (scenario === "same-second") {
            await requireSync(a).set({ id: root.id }, true);
            await publishHit.promise;
            publishGate.resolve();
            await vi.waitFor(() => expect(attempts).toBe(1));
            const legacyId = await a.session.messages.setThreadTitle(
              { id: root.id },
              false,
            );
            await vi.waitFor(() =>
              expect(history.some((ev) => ev.id === legacyId)).toBe(true),
            );
          } else {
            await requireSync(a).set({ id: root.id }, true);
            await publishHit.promise;
            const legacyId = await a.session.messages.setThreadTitle(
              { id: root.id },
              false,
            );
            await vi.waitFor(() =>
              expect(history.some((ev) => ev.id === legacyId)).toBe(true),
            );
            publishGate.resolve();
          }

          await vi.waitFor(() => {
            const snap = requireSync(a).sync.get(CHANNEL, root.id);
            expect(snap?.status).toBe("refused");
          });
          // Never republished the superseded claim after legacy withdrawal.
          expect(attempts).toBe(1);
          const folded = foldMessages(CHANNEL, relay.pubkey, history).find(
            (row) => row.id === root.id,
          );
          expect(folded?.threadTitle).toBeFalsy();

          // Undo of a subsequent confirmed claim still works normally.
          await requireSync(a).set({ id: root.id }, true);
          await vi.waitFor(() => {
            const snap = requireSync(a).sync.get(CHANNEL, root.id);
            expect(snap?.status).toBe("confirmed");
            expect(snap?.claimed).toBe(true);
          });
          await requireSync(a).set({ id: root.id }, false);
          await vi.waitFor(() => {
            const snap = requireSync(a).sync.get(CHANNEL, root.id);
            expect(snap?.status).toBe("confirmed");
            expect(snap?.claimed).toBe(false);
          });
        } finally {
          publishGate.resolve();
          a.owner.dispose();
        }
      }

      // 2. Disconnected peer window updates stale pending snapshot on readback without republishing.
      {
        installStubIndexedDb();
        const viewer = keypair();
        const relay = keypair();
        const scope = `${ORIGIN}:${viewer.pubkey}`;
        const root = signed(viewer, {
          kind: 9,
          content: "Root",
          created_at: t - 20,
          tags: [["h", CHANNEL]],
        });
        const history: RelayEvent[] = [root];
        const locks = createMemoryLocks();
        const storageA = browserThreadTitleSyncStorage(scope);
        const storageB = browserThreadTitleSyncStorage(scope);
        const a = makeHarness({
          viewer,
          relay,
          history,
          bus: createMemoryBus(),
          lock: locks.lock,
          storage: storageA,
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
          onPublish: async () => {
            throw new PublishNotSent("offline in window A");
          },
        });
        const b = makeHarness({
          viewer,
          relay,
          history,
          bus: createMemoryBus(),
          lock: locks.lock,
          storage: storageB,
          outboxStorage: browserOutboxStorage(scope),
          now: () => clock,
          retryDelaysMs: [20, 20, 20],
        });
        try {
          a.live.receive([root], { phase: "live", channelId: CHANNEL });
          b.live.receive([root], { phase: "live", channelId: CHANNEL });
          await requireSync(a).sync.ready();
          await requireSync(b).sync.ready();

          // Window A saves claim while offline (pending).
          await requireSync(a).set({ id: root.id }, true);
          await vi.waitFor(() =>
            expect(requireSync(a).sync.get(CHANNEL, root.id)?.status).toBe(
              "pending",
            ),
          );
          const aPublishesBefore = a.publishCalls.length;

          // Window B (no shared BroadcastChannel) confirms a newer withdrawal.
          await requireSync(b).set({ id: root.id }, false);
          await vi.waitFor(() => {
            const snap = requireSync(b).sync.get(CHANNEL, root.id);
            expect(snap?.status).toBe("confirmed");
            expect(snap?.claimed).toBe(false);
          });

          // Window A wakes / reads back without broadcasting or republishing.
          a.live.state({ status: "retrying", routes: [] });
          a.live.state({ status: "connected", routes: [] });
          await vi.waitFor(() => {
            const snap = requireSync(a).sync.get(CHANNEL, root.id);
            expect(snap?.status).toBe("confirmed");
            expect(snap?.claimed).toBe(false);
          });
          expect(a.publishCalls.length).toBe(aPublishesBefore);
        } finally {
          a.owner.dispose();
          b.owner.dispose();
        }
      }

      // 3. clearViewScope purges edit-floor: rows after a completed title publish AND after
      // a body edit alone, while preserving rows when the localStorage epoch marker is unreadable.
      for (const mode of ["title-publish", "body-only"] as const) {
        const localStore = new Map<string, string>();
        const memoryLocalStorage = {
          get length() {
            return localStore.size;
          },
          key: (index: number) => [...localStore.keys()][index] ?? null,
          getItem: (key: string) => localStore.get(key) ?? null,
          setItem: (key: string, value: string) => {
            localStore.set(key, value);
          },
          removeItem: (key: string) => {
            localStore.delete(key);
          },
          clear: () => {
            localStore.clear();
          },
        };
        vi.stubGlobal("localStorage", memoryLocalStorage);
        const { tables } = installStubIndexedDb();
        const viewer = keypair();
        const relay = keypair();
        const scope = `${ORIGIN}:${viewer.pubkey}`;
        const root = signed(viewer, {
          kind: 9,
          content: "Root",
          created_at: t - 20,
          tags: [["h", CHANNEL]],
        });
        const history: RelayEvent[] = [root];
        const locks = createMemoryLocks();

        try {
          const first = makeHarness({
            viewer,
            relay,
            history,
            bus: createMemoryBus(),
            lock: locks.lock,
            storage: browserThreadTitleSyncStorage(scope),
            partitionEpoch: browserThreadTitleSyncEpoch(scope),
            outboxStorage: browserOutboxStorage(scope),
            now: () => clock,
          });
          try {
            first.live.receive([root], { phase: "live", channelId: CHANNEL });
            await requireSync(first).sync.ready();
            await first.session.outbox?.ready();
            if (mode === "title-publish") {
              await requireSync(first).set({ id: root.id }, true);
              await vi.waitFor(() =>
                expect(
                  requireSync(first).sync.get(CHANNEL, root.id)?.status,
                ).toBe("confirmed"),
              );
            } else {
              const editId = first.session.messages.edit(
                root.id,
                "Edited body",
                root.id,
              );
              await vi.waitFor(() =>
                expect(history.some((ev) => ev.id === editId)).toBe(true),
              );
            }
          } finally {
            first.owner.dispose();
          }

          const hasEditFloor = () =>
            [...(tables.get(THREAD_TITLE_SYNC_DB)?.keys() ?? [])].some((key) =>
              key.includes("edit-floor:"),
            );
          expect(hasEditFloor()).toBe(true);

          // Unreadable localStorage marker preserves edit-floor rows instead of deleting them.
          vi.stubGlobal("localStorage", {
            getItem() {
              throw new Error("storage blocked");
            },
            setItem() {},
            removeItem() {},
          });
          const unreadable = makeHarness({
            viewer,
            relay,
            history,
            bus: createMemoryBus(),
            lock: locks.lock,
            storage: browserThreadTitleSyncStorage(scope),
            partitionEpoch: browserThreadTitleSyncEpoch(scope),
            outboxStorage: browserOutboxStorage(scope),
            now: () => clock,
          });
          try {
            unreadable.live.receive([root], {
              phase: "live",
              channelId: CHANNEL,
            });
            await requireSync(unreadable).sync.ready();
            expect(hasEditFloor()).toBe(true);
          } finally {
            unreadable.owner.dispose();
            vi.stubGlobal("localStorage", memoryLocalStorage);
          }

          // Older-build removal (clearViewScope) purges edit-floor rows on rejoin.
          clearViewScope(scope);
          const rejoined = makeHarness({
            viewer,
            relay,
            history,
            bus: createMemoryBus(),
            lock: locks.lock,
            storage: browserThreadTitleSyncStorage(scope),
            partitionEpoch: browserThreadTitleSyncEpoch(scope),
            outboxStorage: browserOutboxStorage(scope),
            now: () => clock,
          });
          try {
            rejoined.live.receive([root], {
              phase: "live",
              channelId: CHANNEL,
            });
            await requireSync(rejoined).sync.ready();
            expect(hasEditFloor()).toBe(false);
          } finally {
            rejoined.owner.dispose();
          }
        } finally {
          vi.unstubAllGlobals();
        }
      }
    } finally {
      nowSpy.mockRestore();
    }
  });
});
