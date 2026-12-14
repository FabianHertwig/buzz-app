import type { EventTemplate } from "nostr-tools";
import {
  viewRevision,
  viewScopePurgeToken,
  writeView,
} from "../../shared/view-state";
import { canClaimThreadTitle } from "../messages/thread-title-line";
import type { ChannelMessage } from "./contracts";
import {
  eventDto,
  type EventData,
  type RelayEvent,
  type SignatureVerifier,
} from "./events";
import { foldMessages } from "./fold";
import { PublishNotSent, PublishRejected } from "./outbox";
import { threadReference } from "./thread-reference";
import {
  SUPERSEDED_BY_NEWER_TITLE_ERROR,
  THREAD_TITLE_SYNC_CHANNEL,
  type ThreadTitleSyncBroadcastMessage,
  type ThreadTitleSyncCoordinatorDecision,
  type WorkerInMessage,
  type WorkerOutMessage,
} from "./thread-title-sync-engine";
import {
  samePublicThreadTitleSyncRecord,
  toPublicThreadTitleSyncRecord,
} from "./thread-title-sync-storage";
import type {
  ThreadTitleSync,
  ThreadTitleSyncAllocateTimestampInput,
  ThreadTitleSyncBodyAdmissionInput,
  ThreadTitleSyncBroadcaster,
  ThreadTitleSyncEpoch,
  ThreadTitleSyncEpochRead,
  ThreadTitleSyncHost,
  ThreadTitleSyncReceipt,
  ThreadTitleSyncRecord,
  ThreadTitleSyncStatus,
  ThreadTitleSyncStorage,
  ThreadTitleSyncWorkerFactory,
  ThreadTitleSyncWorkerPort,
} from "./thread-title-sync-types";

const WORKER_RESPAWN_DELAYS_MS = [1_000, 5_000, 15_000] as const;
const HYDRATION_RETRY_DELAYS_MS = [1_000, 5_000, 15_000, 30_000] as const;
const WORKER_HEALTHY_RESET_MS = 30_000;
const PASSIVE_TAKEOVER_DELAY_MS = 10_000;
const WORKER_UNAVAILABLE_ERROR =
  "Background sync is unavailable right now; your change is saved locally";
const PARTITION_EPOCH_VIEW_KEY = "thread-title-sync-epoch";

function parseEpochRevision(raw: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "string" && parsed.length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Partition-scoped epoch stored in `buzz-view.v1` so older builds whose
 * `purgeRelayPartition` clears view state without knowing about
 * `buzz-thread-title-sync-v1` automatically invalidate stale sync records
 * across downgrade / remove-community / rejoin while `clearCache` preserves
 * them. Main-thread only; never imported by the worker bundle. */
export function browserThreadTitleSyncEpoch(
  scope: string,
): ThreadTitleSyncEpoch {
  const read = (): ThreadTitleSyncEpochRead => {
    const raw = viewRevision(scope, PARTITION_EPOCH_VIEW_KEY);
    if (raw === undefined) return { status: "unreadable" };
    if (raw !== null) {
      const epoch = parseEpochRevision(raw);
      if (epoch) return { status: "present", epoch };
    }
    const purgeToken = viewScopePurgeToken(scope);
    if (purgeToken === undefined) return { status: "unreadable" };
    return { status: "absent", purged: purgeToken !== null };
  };
  return {
    read,
    ensure() {
      const current = read();
      if (current.status === "unreadable") {
        throw new Error(
          "Could not verify local thread-title storage marker; local storage is unavailable",
        );
      }
      if (current.status === "present") return current.epoch;
      const created = crypto.randomUUID();
      if (!writeView(scope, PARTITION_EPOCH_VIEW_KEY, created)) {
        const raced = read();
        if (raced.status === "present") return raced.epoch;
        throw new Error(
          "Could not save local thread-title storage marker; browser storage may be full",
        );
      }
      const verified = read();
      if (verified.status !== "present") {
        throw new Error(
          "Could not verify local thread-title storage marker after write",
        );
      }
      return verified.epoch;
    },
  };
}

function statusRank(status: ThreadTitleSyncStatus): number {
  if (status === "confirmed" || status === "refused") return 2;
  if (status === "unknown") return 1;
  return 0;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function keyOf(channelId: string, messageId: string) {
  return `${channelId}\0${messageId}`;
}

function defaultWorkerFactory(): ThreadTitleSyncWorkerFactory | undefined {
  if (typeof Worker !== "function") return undefined;
  return () => {
    const worker = new Worker(
      new URL("./thread-title-sync.worker.ts", import.meta.url),
      { type: "module" },
    );
    let onmessage: ((event: { data: unknown }) => void) | null = null;
    let onerror: ((event: unknown) => void) | null = null;
    let onmessageerror: ((event: unknown) => void) | null = null;
    return {
      postMessage(message) {
        worker.postMessage(message);
      },
      get onmessage() {
        return onmessage;
      },
      set onmessage(fn) {
        onmessage = fn;
        worker.onmessage = fn ? (event) => fn({ data: event.data }) : null;
      },
      get onerror() {
        return onerror;
      },
      set onerror(fn) {
        onerror = fn;
        worker.onerror = fn ? (event) => fn(event) : null;
      },
      get onmessageerror() {
        return onmessageerror;
      },
      set onmessageerror(fn) {
        onmessageerror = fn;
        worker.onmessageerror = fn ? (event) => fn(event) : null;
      },
      terminate() {
        worker.terminate();
      },
    };
  };
}

function defaultBroadcaster(): ThreadTitleSyncBroadcaster | undefined {
  if (typeof BroadcastChannel === "undefined") return undefined;
  try {
    const channel = new BroadcastChannel(THREAD_TITLE_SYNC_CHANNEL);
    let handler: ((event: { data: unknown }) => void) | null = null;
    return {
      postMessage(message) {
        channel.postMessage(message);
      },
      get onmessage() {
        return handler;
      },
      set onmessage(fn) {
        handler = fn;
        channel.onmessage = fn ? (event) => fn({ data: event.data }) : null;
      },
      close() {
        channel.close();
      },
    };
  } catch {
    return undefined;
  }
}

function validateThreadTitleEditShape(
  event: Pick<EventData, "kind" | "tags">,
): string {
  if (event.kind !== 40003)
    throw new Error("Thread-title sync only signs kind 40003 edits");
  const channelId = event.tags.find(([name]) => name === "h")?.[1];
  const targetId = event.tags.find(([name]) => name === "e")?.[1];
  const claims = event.tags.filter(([name]) => name === "thread-title");
  if (
    !channelId ||
    !targetId ||
    claims.length !== 1 ||
    (claims[0]?.[1] !== "1" && claims[0]?.[1] !== "0")
  )
    throw new Error("Invalid thread-title edit template");
  return channelId;
}

export function createThreadTitleSync(options: {
  scope: string;
  origin: string;
  viewer: string;
  relayAuthor?: string | undefined;
  archiveAuthority?: string | undefined;
  storage: ThreadTitleSyncStorage;
  partitionEpoch?: ThreadTitleSyncEpoch | undefined;
  host?: ThreadTitleSyncHost | undefined;
  workerFactory?: ThreadTitleSyncWorkerFactory | undefined;
  createBroadcaster?: (() => ThreadTitleSyncBroadcaster) | undefined;
  canReadChannel: (channelId: string) => boolean;
  canWriteChannel: (channelId: string) => boolean;
  isCacheClearing?: (() => boolean) | undefined;
  validateChannelWrite: (event: Pick<EventData, "kind" | "tags">) => void;
  writableChannels: () => readonly string[];
  isRosterReady: () => boolean;
  supportsEdit: () => boolean;
  findOriginal: (id: string) => EventData | undefined;
  findLoadedMessage?: (
    channelId: string,
    id: string,
  ) => ChannelMessage | undefined;
  findLiveTitleAfter?: (channelId: string, id: string) => number | undefined;
  findOwnTitleEditIds?: (channelId: string, id: string) => readonly string[];
  beginPreflight?: (input: {
    messageId: string;
    channelId: string;
    operationId: string;
  }) =>
    | ThreadTitleSyncCoordinatorDecision
    | Promise<ThreadTitleSyncCoordinatorDecision>;
  reserveEdit?: (input: {
    messageId: string;
    channelId: string;
    operationId: string;
    createdAt: number;
    preflightEpoch: number;
  }) =>
    | ThreadTitleSyncCoordinatorDecision
    | Promise<ThreadTitleSyncCoordinatorDecision>;
  authorizePublish?: (input: {
    messageId: string;
    channelId: string;
    operationId: string;
    createdAt: number;
    preflightEpoch: number;
  }) =>
    | ThreadTitleSyncCoordinatorDecision
    | Promise<ThreadTitleSyncCoordinatorDecision>;
  releaseEdit?: (input: { messageId: string; operationId: string }) => void;
  releaseAllEdits?: () => void;
  onPeerOutboxActivity?:
    | ((input: {
        messageId: string;
        channelId?: string | undefined;
        createdAt?: number | undefined;
      }) => void)
    | undefined;
  onPeerOutboxDismissed?: ((messageId: string) => void) | undefined;
  onConfirmedEvents?: ((events: readonly RelayEvent[]) => void) | undefined;
  notifyListener?: ((listener: () => void) => void) | undefined;
  now?: (() => number) | undefined;
  workerRespawnDelaysMs?: readonly number[] | undefined;
  hydrationRetryDelaysMs?: readonly number[] | undefined;
  workerHealthyResetMs?: number | undefined;
  passiveTakeoverDelayMs?: number | undefined;
}) {
  const {
    scope,
    origin,
    viewer,
    relayAuthor,
    archiveAuthority,
    storage,
    partitionEpoch,
    host,
    canReadChannel,
    canWriteChannel,
    isCacheClearing,
    validateChannelWrite,
    writableChannels,
    isRosterReady,
    supportsEdit,
    findOriginal,
    findLoadedMessage,
    findLiveTitleAfter,
    findOwnTitleEditIds,
    beginPreflight,
    reserveEdit,
    authorizePublish,
    releaseEdit,
    releaseAllEdits,
    onPeerOutboxActivity,
    onPeerOutboxDismissed,
    onConfirmedEvents,
  } = options;
  const now = options.now ?? (() => Date.now());
  const invokeListener = options.notifyListener ?? ((fn: () => void) => fn());
  const respawnDelays =
    options.workerRespawnDelaysMs ?? WORKER_RESPAWN_DELAYS_MS;
  const hydrationRetryDelays =
    options.hydrationRetryDelaysMs ?? HYDRATION_RETRY_DELAYS_MS;
  const workerHealthyResetMs =
    options.workerHealthyResetMs ?? WORKER_HEALTHY_RESET_MS;
  const passiveTakeoverDelayMs =
    options.passiveTakeoverDelayMs ?? PASSIVE_TAKEOVER_DELAY_MS;
  const windowId = crypto.randomUUID();

  let closed = false;
  let pageSuspended = false;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  const page = typeof window === "undefined" ? undefined : window;
  let lastLiveId = host?.kind === "broker" ? host.liveId() : "";
  const listeners = new Set<() => void>();
  const rawRecords = new Map<string, ThreadTitleSyncRecord>();
  const rawVersions = new Map<string, number>();
  const authorizedRecords = new Map<string, ThreadTitleSyncRecord>();
  const lastReadByChannel = new Map<string, boolean>();
  const rpcControllers = new Map<string, AbortController>();
  const passiveTakeovers = new Map<string, ReturnType<typeof setTimeout>>();
  const localTitleEditIds = new Map<string, string[]>();
  const hydratedEditTimestamps = new Map<string, number>();
  const activeUncertainMessages = new Set<string>();

  function recordHydratedEditTimestamp(
    messageId: string,
    createdAt: number | undefined,
  ) {
    if (
      createdAt === undefined ||
      !Number.isSafeInteger(createdAt) ||
      createdAt < 0
    )
      return;
    const prev = hydratedEditTimestamps.get(messageId);
    if (prev === undefined || createdAt > prev) {
      hydratedEditTimestamps.set(messageId, createdAt);
    }
  }

  function recordLocalTitleEditLocal(messageId: string, editId: string) {
    if (closed || !editId) return;
    const existing = localTitleEditIds.get(messageId) ?? [];
    if (existing.includes(editId)) return;
    localTitleEditIds.set(messageId, [...existing, editId].slice(-32));
  }

  function postBroadcast(message: ThreadTitleSyncBroadcastMessage) {
    if (closed) return;
    try {
      broadcaster?.postMessage(message);
    } catch {}
  }

  const broadcaster = options.createBroadcaster
    ? options.createBroadcaster()
    : defaultBroadcaster();

  const workerFactory =
    host && supportsEdit()
      ? (options.workerFactory ?? defaultWorkerFactory())
      : undefined;
  let worker: ThreadTitleSyncWorkerPort | undefined;
  let hasWork = false;
  let workerCrashCount = 0;
  let workerRespawnTimer: ReturnType<typeof setTimeout> | undefined;
  let workerHealthTimer: ReturnType<typeof setTimeout> | undefined;
  let lastPostedChannels: readonly string[] | undefined;
  let lastPostedRosterReady: boolean | undefined;
  let lastPostedEpoch: string | undefined;

  function notify() {
    for (const listener of [...listeners]) invokeListener(listener);
  }

  function clearPassiveTakeover(messageId: string) {
    const timer = passiveTakeovers.get(messageId);
    if (timer !== undefined) {
      clearTimeout(timer);
      passiveTakeovers.delete(messageId);
    }
  }

  function clearRespawnTimer() {
    if (workerRespawnTimer !== undefined) {
      clearTimeout(workerRespawnTimer);
      workerRespawnTimer = undefined;
    }
  }

  function clearHealthTimer() {
    if (workerHealthTimer !== undefined) {
      clearTimeout(workerHealthTimer);
      workerHealthTimer = undefined;
    }
  }

  function authorizeWrite(
    event: Pick<EventData, "kind" | "tags"> & { pubkey?: string | undefined },
  ) {
    let channelId: string;
    try {
      channelId = validateThreadTitleEditShape(event);
    } catch {
      throw new PublishRejected("Invalid thread-title edit template");
    }
    if (event.pubkey !== undefined && event.pubkey !== viewer)
      throw new PublishRejected("Only your own messages can be thread titles");
    if (isCacheClearing?.())
      throw new PublishNotSent("Cache clear in progress");
    if (!canWriteChannel(channelId))
      throw new PublishRejected(
        "You no longer have write access to this channel",
      );
    try {
      validateChannelWrite(event);
    } catch {
      throw new PublishRejected("You can’t edit messages in this channel");
    }
  }

  function isRecordAuthorized(record: ThreadTitleSyncRecord): boolean {
    if (closed) return false;
    if (record.origin !== origin || record.viewer !== viewer) return false;
    if (!canReadChannel(record.channelId)) return false;
    const loaded = findOriginal(record.messageId);
    if (loaded) {
      const channelId = loaded.tags.find(([name]) => name === "h")?.[1];
      if (
        loaded.kind !== 9 ||
        threadReference(loaded) ||
        loaded.pubkey !== viewer ||
        channelId !== record.channelId
      )
        return false;
    }
    return true;
  }

  function recomputeAuthorized(): boolean {
    let changed = false;
    const nextKeys = new Set<string>();
    lastReadByChannel.clear();
    if (!closed) {
      for (const record of rawRecords.values()) {
        let readable = lastReadByChannel.get(record.channelId);
        if (readable === undefined) {
          readable = canReadChannel(record.channelId);
          lastReadByChannel.set(record.channelId, readable);
        }
        if (!readable || !isRecordAuthorized(record)) continue;
        const key = keyOf(record.channelId, record.messageId);
        nextKeys.add(key);
        const existing = authorizedRecords.get(key);
        if (!samePublicThreadTitleSyncRecord(existing, record)) {
          authorizedRecords.set(key, record);
          changed = true;
        }
      }
    }
    for (const key of [...authorizedRecords.keys()]) {
      if (!nextKeys.has(key)) {
        authorizedRecords.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  function hasReadAccessChanged(): boolean {
    if (rawRecords.size === 0 && authorizedRecords.size === 0) return false;
    for (const [channelId, prev] of lastReadByChannel) {
      if (canReadChannel(channelId) !== prev) return true;
    }
    // Also detect newly loaded original evidence that invalidates a previously
    // authorized record (e.g., non-author or reply loaded after hydration).
    for (const record of rawRecords.values()) {
      const key = keyOf(record.channelId, record.messageId);
      const currentlyAuthorized = authorizedRecords.has(key);
      const readable = lastReadByChannel.get(record.channelId);
      if (readable === undefined) return true;
      if (readable && currentlyAuthorized !== isRecordAuthorized(record))
        return true;
    }
    return false;
  }

  function applyPublicRecords(
    records: readonly ThreadTitleSyncRecord[],
    versions?: Readonly<Record<string, number>>,
    allowSameVersionUpdate = false,
  ) {
    if (closed) return;
    let rawChanged = false;
    for (const incoming of records) {
      if (incoming.origin !== origin || incoming.viewer !== viewer) continue;
      const existing = rawRecords.get(incoming.messageId);
      const existingVersion = rawVersions.get(incoming.messageId);
      const incomingVersion = versions?.[incoming.messageId];
      // Never regress to an older local revision or an older same-revision
      // transition when hydration, worker updates, and cross-window broadcasts
      // arrive out of order.
      if (existing) {
        if (incoming.revision < existing.revision) continue;
        if (incoming.revision === existing.revision) {
          if (incomingVersion !== undefined && existingVersion !== undefined) {
            if (incomingVersion < existingVersion) continue;
            if (
              !allowSameVersionUpdate &&
              incomingVersion === existingVersion &&
              statusRank(incoming.status) < statusRank(existing.status)
            )
              continue;
          } else if (
            !allowSameVersionUpdate &&
            statusRank(incoming.status) < statusRank(existing.status)
          ) {
            continue;
          }
        }
      }
      if (incomingVersion !== undefined) {
        rawVersions.set(incoming.messageId, incomingVersion);
      } else if (existing && incoming.revision > existing.revision) {
        rawVersions.delete(incoming.messageId);
      }
      if (!samePublicThreadTitleSyncRecord(existing, incoming)) {
        rawRecords.set(incoming.messageId, Object.freeze({ ...incoming }));
        rawChanged = true;
      }
    }
    if (rawChanged && recomputeAuthorized()) notify();
  }

  function acceptConfirmedEvents(events: readonly RelayEvent[] | undefined) {
    if (closed || !events?.length || !onConfirmedEvents) return;
    const verified: RelayEvent[] = [];
    for (const raw of events) {
      try {
        const verifiedEvent = eventDto(raw);
        if (verifiedEvent.kind === 40003 && verifiedEvent.pubkey === viewer)
          verified.push(verifiedEvent);
      } catch {
        // Ignore malformed events across worker/broadcast boundary.
      }
    }
    if (verified.length) onConfirmedEvents(verified);
  }

  function syncLiveId() {
    if (closed || !worker || host?.kind !== "broker") return;
    const next = host.liveId();
    if (next !== lastLiveId) {
      lastLiveId = next;
      worker.postMessage({
        type: "live-id",
        liveId: next,
      } satisfies WorkerInMessage);
    }
  }

  function postToWorker(message: WorkerInMessage) {
    if (closed || !worker) return;
    if (message.type === "wake" || message.type === "access") syncLiveId();
    worker.postMessage(message);
  }

  function surfaceWorkerUnavailable() {
    const degraded: ThreadTitleSyncRecord[] = [];
    for (const record of rawRecords.values()) {
      if (record.status === "pending" && !record.error) {
        degraded.push(
          Object.freeze({
            ...record,
            error: WORKER_UNAVAILABLE_ERROR,
          }),
        );
      }
    }
    if (degraded.length) applyPublicRecords(degraded, undefined, true);
  }

  function syncPartitionEpoch() {
    if (closed || !worker || !partitionEpoch) return;
    const current = partitionEpoch.read();
    if (current.status === "unreadable") return;
    const next = current.status === "present" ? current.epoch : undefined;
    if (next !== lastPostedEpoch) {
      lastPostedEpoch = next;
      postToWorker({
        type: "epoch",
        ...(next !== undefined ? { partitionEpoch: next } : {}),
      });
    }
  }

  function handleWorkerFailure(
    failed: ThreadTitleSyncWorkerPort | undefined,
    reason: string,
    event?: unknown,
  ) {
    if (closed || pageSuspended) return;
    if (failed && worker !== failed) return;
    console.warn("Thread-title sync worker failed:", reason, event);
    clearHealthTimer();
    releaseAllEdits?.();
    for (const controller of rpcControllers.values()) controller.abort();
    rpcControllers.clear();
    if (worker) {
      try {
        worker.terminate();
      } catch {}
      worker = undefined;
    }
    lastPostedChannels = undefined;
    lastPostedRosterReady = undefined;
    lastPostedEpoch = undefined;
    workerCrashCount++;
    if (!hasWork) return;
    const delay = respawnDelays[workerCrashCount - 1];
    if (delay !== undefined) {
      clearRespawnTimer();
      workerRespawnTimer = setTimeout(() => {
        workerRespawnTimer = undefined;
        if (!closed && !pageSuspended && hasWork) {
          if (ensureWorker()) postToWorker({ type: "wake" });
        }
      }, delay);
    } else {
      surfaceWorkerUnavailable();
    }
  }

  function ensureWorker(): ThreadTitleSyncWorkerPort | undefined {
    if (
      closed ||
      pageSuspended ||
      worker ||
      !host ||
      !workerFactory ||
      !supportsEdit()
    )
      return worker;
    try {
      worker = workerFactory();
    } catch (error) {
      worker = undefined;
      handleWorkerFailure(undefined, "spawn", error);
      return undefined;
    }
    const created = worker;
    clearHealthTimer();
    if (workerCrashCount > 0 && workerHealthyResetMs > 0) {
      workerHealthTimer = setTimeout(() => {
        workerHealthTimer = undefined;
        if (!closed && worker === created) workerCrashCount = 0;
      }, workerHealthyResetMs);
    }
    created.onmessage = (event) => {
      if (closed || worker !== created) return;
      const message = event.data as WorkerOutMessage | undefined;
      if (!message) return;
      if (message.type === "sync-update") {
        if (message.editTimestamps) {
          for (const [messageId, createdAt] of Object.entries(
            message.editTimestamps,
          )) {
            recordHydratedEditTimestamp(messageId, createdAt);
          }
        }
        if (message.confirmedEvents?.length) {
          for (const ev of message.confirmedEvents) {
            const target = ev.tags.find(([name]) => name === "e")?.[1];
            if (target) recordHydratedEditTimestamp(target, ev.created_at);
          }
        }
        applyPublicRecords(message.records, message.versions);
        acceptConfirmedEvents(message.confirmedEvents);
        let settled = false;
        for (const rec of message.records) {
          if (rec.status === "confirmed" || rec.status === "refused") {
            settled = true;
            clearPassiveTakeover(rec.messageId);
            activeUncertainMessages.delete(rec.messageId);
          }
        }
        if (settled) {
          workerCrashCount = 0;
          clearHealthTimer();
        }
        return;
      }
      if (message.type === "rpc-cancel") {
        const controller = rpcControllers.get(message.id);
        if (controller) {
          rpcControllers.delete(message.id);
          controller.abort();
        }
        return;
      }
      if (message.type === "edit-released") {
        releaseEdit?.({
          messageId: message.messageId,
          operationId: message.operationId,
        });
        return;
      }
      if (message.type === "rpc-request") {
        const controller = new AbortController();
        rpcControllers.set(message.id, controller);
        const isWriteHttp =
          message.op === "http" &&
          (message.payload as { path?: unknown } | undefined)?.path ===
            "/events";
        void (async () => {
          try {
            let value: unknown;
            if (message.op === "authorize-write") {
              const { event: writeEvent } = message.payload as {
                event: Pick<EventData, "kind" | "tags"> & {
                  pubkey?: string | undefined;
                };
              };
              authorizeWrite(writeEvent);
              value = true;
            } else if (message.op === "validate-epoch") {
              value = await validateAndPurgeEpoch();
            } else if (message.op === "begin-preflight") {
              const input = message.payload as {
                messageId: string;
                channelId: string;
                operationId: string;
              };
              value = beginPreflight
                ? await beginPreflight(input)
                : ({
                    ok: true,
                    epoch: 0,
                  } satisfies ThreadTitleSyncCoordinatorDecision);
            } else if (message.op === "reserve-edit") {
              const input = message.payload as {
                messageId: string;
                channelId: string;
                operationId: string;
                createdAt: number;
                preflightEpoch: number;
                event: Pick<EventData, "kind" | "tags">;
              };
              authorizeWrite(input.event);
              const decision = reserveEdit
                ? await reserveEdit(input)
                : ({
                    ok: true,
                    epoch: input.preflightEpoch,
                  } satisfies ThreadTitleSyncCoordinatorDecision);
              if (decision.ok) {
                recordHydratedEditTimestamp(input.messageId, input.createdAt);
                postBroadcast({
                  type: "edit-reserved",
                  scope,
                  senderId: windowId,
                  channelId: input.channelId,
                  messageId: input.messageId,
                  createdAt: input.createdAt,
                });
              }
              value = decision;
            } else if (message.op === "authorize-publish") {
              const input = message.payload as {
                messageId: string;
                channelId: string;
                operationId: string;
                createdAt: number;
                preflightEpoch: number;
                event: Pick<EventData, "kind" | "tags"> & {
                  id?: string | undefined;
                  pubkey?: string | undefined;
                };
              };
              authorizeWrite(input.event);
              const decision = authorizePublish
                ? await authorizePublish(input)
                : ({
                    ok: true,
                    epoch: input.preflightEpoch,
                  } satisfies ThreadTitleSyncCoordinatorDecision);
              if (decision.ok) {
                recordHydratedEditTimestamp(input.messageId, input.createdAt);
                postBroadcast({
                  type: "edit-reserved",
                  scope,
                  senderId: windowId,
                  channelId: input.channelId,
                  messageId: input.messageId,
                  createdAt: input.createdAt,
                });
              }
              value = decision;
            } else if (host.kind === "native-ipc") {
              if (message.op === "http") {
                const { path, body } = message.payload as {
                  path: "/query" | "/events";
                  body: unknown;
                };
                if (path === "/events") {
                  authorizeWrite(body as RelayEvent);
                } else if (path !== "/query") {
                  throw new Error("Unsupported thread-title sync path");
                }
                value = await host.http(path, body, controller.signal);
              } else if (message.op === "sign") {
                const { template } = message.payload as {
                  template: EventTemplate;
                };
                authorizeWrite(template);
                value = await host.sign(template, controller.signal);
              } else if (message.op === "verify-signatures") {
                if (!host.verifySignatures)
                  throw new Error(
                    "Native signature verification is unavailable",
                  );
                const { claims } = message.payload as {
                  claims: Parameters<SignatureVerifier>[0];
                };
                value = await host.verifySignatures(claims, controller.signal);
              } else {
                throw new Error("Unsupported thread-title sync operation");
              }
            } else {
              throw new Error("Unsupported thread-title sync operation");
            }
            if (
              !closed &&
              worker === created &&
              rpcControllers.delete(message.id)
            ) {
              postToWorker({
                type: "rpc-response",
                id: message.id,
                ok: true,
                value,
              });
            }
          } catch (error) {
            if (
              !closed &&
              worker === created &&
              rpcControllers.delete(message.id)
            ) {
              const isNotSent =
                error instanceof PublishNotSent ||
                ((message.op !== "http" || isWriteHttp) &&
                  host.kind === "native-ipc" &&
                  Boolean(host.isNotSent?.(error)));
              const kind = isNotSent
                ? "not-sent"
                : error instanceof PublishRejected
                  ? "rejected"
                  : "error";
              const retryAfterMs =
                error &&
                typeof error === "object" &&
                "retryAfterMs" in error &&
                typeof (error as { retryAfterMs?: unknown }).retryAfterMs ===
                  "number"
                  ? (error as { retryAfterMs: number }).retryAfterMs
                  : undefined;
              postToWorker({
                type: "rpc-response",
                id: message.id,
                ok: false,
                kind,
                message:
                  error instanceof Error
                    ? error.message
                    : "Thread-title sync request failed",
                ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
              });
            }
          }
        })();
      }
    };
    created.onerror = (event) => {
      handleWorkerFailure(created, "error", event);
    };
    created.onmessageerror = (event) => {
      handleWorkerFailure(created, "messageerror", event);
    };

    lastLiveId = host.kind === "broker" ? host.liveId() : "";
    const initialChannels = [...writableChannels()].sort();
    const initialRosterReady = isRosterReady();
    const initialEpochRead = partitionEpoch?.read();
    const initialEpoch =
      initialEpochRead?.status === "present"
        ? initialEpochRead.epoch
        : undefined;
    lastPostedChannels = initialChannels;
    lastPostedRosterReady = initialRosterReady;
    lastPostedEpoch = initialEpoch;
    postToWorker({
      type: "init",
      scope,
      windowId,
      origin,
      viewer,
      relayAuthor: relayAuthor ?? "",
      archiveAuthority,
      mode: host.kind,
      ...(host.kind === "native-ipc"
        ? { nativeVerify: Boolean(host.verifySignatures) }
        : {}),
      ...(host.kind === "broker"
        ? {
            broker: {
              base: host.base,
              endpoint: host.endpoint,
              liveId: lastLiveId,
            },
          }
        : {}),
      writableChannels: initialChannels,
      rosterReady: initialRosterReady,
      ...(partitionEpoch
        ? {
            enforcePartitionEpoch: true,
            ...(initialEpoch !== undefined
              ? { partitionEpoch: initialEpoch }
              : {}),
          }
        : {}),
    });
    return created;
  }

  function wakeWorker(messageId?: string) {
    if (closed) return;
    hasWork = true;
    if (pageSuspended) return;
    clearRespawnTimer();
    workerCrashCount = 0;
    if (ensureWorker()) postToWorker({ type: "wake", messageId });
  }

  // Pause worker read-only preflight fetches while the document is navigating
  // away (matching `reader.ts`), so WebKit does not log console access-control
  // errors for worker `/query` requests cancelled mid-reload. Reversible
  // `beforeunload` stays suspended past reload teardown and resumes after a
  // bounded delay or on `pageshow`.
  const cancelResume = () => {
    if (resumeTimer !== undefined) {
      clearTimeout(resumeTimer);
      resumeTimer = undefined;
    }
  };
  const resumePage = () => {
    cancelResume();
    if (closed || !pageSuspended) return;
    pageSuspended = false;
    if (worker) postToWorker({ type: "suspend", suspended: false });
    if (!hydrationSucceeded) {
      void runHydration(false);
    } else if (hasWork) {
      wakeWorker();
    }
  };
  const hidePage = () => {
    cancelResume();
    if (closed) return;
    pageSuspended = true;
    clearRespawnTimer();
    clearHydrationRetry();
    if (worker) postToWorker({ type: "suspend", suspended: true });
  };
  const leavePage = () => {
    hidePage();
    resumeTimer = setTimeout(resumePage, 1_000);
  };
  page?.addEventListener("beforeunload", leavePage);
  page?.addEventListener("pagehide", hidePage);
  page?.addEventListener("pageshow", resumePage);

  if (broadcaster) {
    broadcaster.onmessage = (event) => {
      if (closed) return;
      const message = event.data as ThreadTitleSyncBroadcastMessage | undefined;
      if (!message || message.scope !== scope) return;
      if (message.senderId && message.senderId === windowId) return;
      if (message.type === "outbox-activity") {
        recordHydratedEditTimestamp(message.messageId, message.createdAt);
        onPeerOutboxActivity?.({
          messageId: message.messageId,
          ...(message.channelId ? { channelId: message.channelId } : {}),
          ...(message.createdAt !== undefined
            ? { createdAt: message.createdAt }
            : {}),
        });
        return;
      }
      if (message.type === "outbox-dismissed") {
        onPeerOutboxDismissed?.(message.messageId);
        const record = rawRecords.get(message.messageId);
        if (
          record &&
          (record.status === "pending" || record.status === "unknown")
        ) {
          wakeWorker(message.messageId);
        }
        return;
      }
      if (message.type === "edit-reserved") {
        recordHydratedEditTimestamp(message.messageId, message.createdAt);
        return;
      }
      if (message.type === "local-title-edit") {
        recordLocalTitleEditLocal(message.messageId, message.editId);
        return;
      }
      if (message.type !== "record") return;
      const messageId = message.record.messageId;
      recordHydratedEditTimestamp(messageId, message.confirmedEditCreatedAt);
      if (message.confirmedEvents?.length) {
        for (const ev of message.confirmedEvents) {
          recordHydratedEditTimestamp(messageId, ev.created_at);
        }
      }
      const versions =
        message.version !== undefined
          ? { [messageId]: message.version }
          : undefined;
      applyPublicRecords([message.record], versions);
      acceptConfirmedEvents(message.confirmedEvents);
      if (message.source === "local-choice") {
        // Sync partition epoch in case another window initialized it first.
        syncPartitionEpoch();
        // If this window already owns a live worker, forward the wake so any
        // older preflight for this message aborts immediately. Otherwise avoid
        // spawning N workers across passive windows: schedule a deferred
        // takeover only if the originating window fails to settle.
        if (worker) {
          if (!pageSuspended) postToWorker({ type: "wake", messageId });
        } else if (workerFactory && host && supportsEdit()) {
          clearPassiveTakeover(messageId);
          const timer = setTimeout(() => {
            passiveTakeovers.delete(messageId);
            if (closed) return;
            void storage
              .get(messageId)
              .then((stored) => {
                if (closed || !stored) return;
                if (
                  stored.status === "pending" ||
                  stored.status === "unknown" ||
                  (stored.uncertainEdits?.length ?? 0) > 0
                ) {
                  wakeWorker(messageId);
                  return;
                }
                applyPublicRecords(
                  [toPublicThreadTitleSyncRecord(stored)],
                  stored.version !== undefined
                    ? { [messageId]: stored.version }
                    : undefined,
                );
              })
              .catch(() => {});
          }, passiveTakeoverDelayMs);
          passiveTakeovers.set(messageId, timer);
        }
        return;
      }
      if (
        message.record.status === "confirmed" ||
        message.record.status === "refused"
      ) {
        clearPassiveTakeover(messageId);
      }
    };
  }

  let hydrationSucceeded = false;
  let hydrationState: "loading" | "ready" | "error" = "loading";
  let hydrationInFlight: Promise<{ ok: boolean; error?: unknown }> | undefined;
  let hydrationRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let hydrationRetryAttempt = 0;

  function clearHydrationRetry() {
    if (hydrationRetryTimer !== undefined) {
      clearTimeout(hydrationRetryTimer);
      hydrationRetryTimer = undefined;
    }
  }

  function scheduleHydrationRetry() {
    if (
      closed ||
      pageSuspended ||
      hydrationSucceeded ||
      hydrationRetryTimer !== undefined
    )
      return;
    const delay =
      hydrationRetryDelays[
        Math.min(hydrationRetryAttempt, hydrationRetryDelays.length - 1)
      ] ?? 30_000;
    hydrationRetryAttempt++;
    hydrationRetryTimer = setTimeout(() => {
      hydrationRetryTimer = undefined;
      if (!closed && !pageSuspended && !hydrationSucceeded)
        void runHydration(false);
    }, delay);
  }

  /** Validate/purge stale partition rows atomically inside storage using the
   * live main-thread epoch read so concurrent first saves never lose to a stale
   * snapshot and unreadable localStorage never deletes valid saves. */
  async function validateAndPurgeEpoch(): Promise<string | undefined> {
    if (!partitionEpoch) return undefined;
    let observed: ThreadTitleSyncEpochRead | undefined;
    const readLive = () => {
      observed = partitionEpoch.read();
      return observed;
    };
    if (storage.purgeInvalidEpoch) {
      await storage.purgeInvalidEpoch(readLive);
    } else {
      const current = readLive();
      if (current.status === "unreadable") {
        throw new Error(
          "Could not verify local thread-title storage marker; local storage is unavailable",
        );
      }
    }
    const finalRead = observed ?? partitionEpoch.read();
    if (observed !== undefined && finalRead.status === "unreadable") {
      throw new Error(
        "Could not verify local thread-title storage marker; local storage is unavailable",
      );
    }
    const nextEpoch =
      finalRead.status === "present" ? finalRead.epoch : undefined;
    if (worker && nextEpoch !== lastPostedEpoch) {
      lastPostedEpoch = nextEpoch;
      postToWorker({
        type: "epoch",
        ...(nextEpoch !== undefined ? { partitionEpoch: nextEpoch } : {}),
      });
    }
    return nextEpoch;
  }

  // Run partition-epoch validation and storage hydration together so failed
  // cleanup never exposes unvalidated rows and failed hydration retries via
  // bounded backoff and on reconnect `wake()`.
  async function runHydration(throwOnError: boolean): Promise<boolean> {
    if (closed) return false;
    if (hydrationSucceeded) return true;
    if (hydrationInFlight) {
      const outcome = await hydrationInFlight;
      if (!outcome.ok && throwOnError) {
        throw (
          outcome.error ??
          new Error("Could not validate local thread-title storage")
        );
      }
      return outcome.ok;
    }
    clearHydrationRetry();
    let attempt: Promise<{ ok: boolean; error?: unknown }> | undefined;
    attempt = (async (): Promise<{ ok: boolean; error?: unknown }> => {
      try {
        await validateAndPurgeEpoch();
        if (closed) return { ok: false };
        const records = await storage.loadAll();
        if (closed) return { ok: false };
        hydrationSucceeded = true;
        hydrationState = "ready";
        hydrationRetryAttempt = 0;
        const versions: Record<string, number> = {};
        for (const record of records) {
          if (record.version !== undefined)
            versions[record.messageId] = record.version;
          recordHydratedEditTimestamp(
            record.messageId,
            record.confirmedEditCreatedAt,
          );
          if (record.uncertainEdits?.length) {
            activeUncertainMessages.add(record.messageId);
            for (const entry of record.uncertainEdits) {
              recordHydratedEditTimestamp(record.messageId, entry.createdAt);
            }
          }
        }
        applyPublicRecords(
          records.map(toPublicThreadTitleSyncRecord),
          versions,
        );
        if (
          records.some(
            (record) =>
              record.status === "pending" ||
              record.status === "unknown" ||
              (record.uncertainEdits?.length ?? 0) > 0,
          )
        )
          wakeWorker();
        return { ok: true };
      } catch (error) {
        if (!hydrationSucceeded) hydrationState = "error";
        scheduleHydrationRetry();
        return { ok: false, error };
      } finally {
        if (hydrationInFlight === attempt) hydrationInFlight = undefined;
      }
    })();
    hydrationInFlight = attempt;
    const outcome = await attempt;
    if (!outcome.ok && throwOnError) {
      throw (
        outcome.error ??
        new Error("Could not validate local thread-title storage")
      );
    }
    return outcome.ok;
  }

  const hydrated = runHydration(false).then(() => undefined);

  const set =
    workerFactory && host && supportsEdit()
      ? async (
          message: Pick<{ id: string }, "id">,
          claimed: boolean,
        ): Promise<ThreadTitleSyncReceipt> => {
          if (closed || !supportsEdit())
            throw new Error("This connection can’t save thread-title updates");
          const original = findOriginal(message.id);
          if (original?.kind !== 9 || threadReference(original))
            throw new Error(
              "Only a loaded top-level message can be a thread title",
            );
          if (original.pubkey !== viewer)
            throw new Error("Only your own messages can be thread titles");
          const channelId = original.tags.find(([name]) => name === "h")?.[1];
          if (!channelId) throw new Error("Message has no channel");
          if (!canWriteChannel(channelId))
            throw new Error("You can’t edit messages in this channel");
          validateChannelWrite({
            kind: 40003,
            tags: [
              ["h", channelId],
              ["e", original.id],
            ],
          });

          // Fast O(1) local eligibility checks from already-folded window state,
          // falling back to folding only `original` when its channel window is
          // not mounted. Authoritative edit folding and reconciliation run off
          // the UI thread inside the sync worker.
          const row =
            findLoadedMessage?.(channelId, original.id) ??
            foldMessages(channelId, relayAuthor ?? "", [original], {
              signingAuthority: archiveAuthority,
            }).find((item) => item.id === original.id);
          if (!row) throw new Error("This message was deleted");
          if (
            row.editId &&
            findOriginal(row.editId)?.pubkey !== original.pubkey
          )
            throw new Error("This message shows an edit by someone else");
          if (claimed && !canClaimThreadTitle(row))
            throw new Error("This message can’t be shown as a thread title");
          if (!claimed && row.messageData)
            throw new Error(
              "This message’s structured data can’t be kept in an edit",
            );
          if (!(row.sourceContent ?? row.content).trim())
            throw new Error("Message is empty");

          await runHydration(true);
          if (closed || !supportsEdit())
            throw new Error("This connection can’t save thread-title updates");
          const baseLiveTitleAfter = findLiveTitleAfter?.(
            channelId,
            original.id,
          );
          const ownEditIdSet = new Set<string>(
            localTitleEditIds.get(original.id) ?? [],
          );
          for (const id of findOwnTitleEditIds?.(channelId, original.id) ??
            []) {
            ownEditIdSet.add(id);
          }
          if (storage.readLocalOutboxState) {
            try {
              const localOutbox = await storage.readLocalOutboxState(
                original.id,
              );
              for (const ev of [...localOutbox.pending, ...localOutbox.seen]) {
                if (
                  ev.kind === 40003 &&
                  ev.pubkey === viewer &&
                  ev.tags.some(([n, v]) => n === "h" && v === channelId) &&
                  ev.tags.some(([n, v]) => n === "e" && v === original.id) &&
                  ev.tags.some(([n]) => n === "thread-title")
                ) {
                  ownEditIdSet.add(ev.id);
                }
              }
            } catch {
              // Local peek is best-effort; worker preflight re-reads shared outbox.
            }
          }
          const knownOwnEditIds = ownEditIdSet.size
            ? [...ownEditIdSet]
            : undefined;

          // Durable local commit BEFORE returning; never waits on a relay lock.
          // Resolve and verify the partition epoch marker inside storage's
          // serialized write transaction so quota/read failures abort the save
          // cleanly and concurrent first saves share one epoch.
          const stored = await storage.saveLocalChoice({
            origin,
            viewer,
            channelId,
            messageId: original.id,
            claimed,
            now: now(),
            ...(partitionEpoch
              ? { resolvePartitionEpoch: () => partitionEpoch.ensure() }
              : {}),
            ...(baseLiveTitleAfter !== undefined ? { baseLiveTitleAfter } : {}),
            ...(knownOwnEditIds ? { knownOwnEditIds } : {}),
          });
          const receipt = toPublicThreadTitleSyncRecord(stored);
          if (closed) return receipt;
          clearPassiveTakeover(original.id);
          applyPublicRecords(
            [receipt],
            stored.version !== undefined
              ? { [original.id]: stored.version }
              : undefined,
          );
          const broadcast: ThreadTitleSyncBroadcastMessage = {
            type: "record",
            scope,
            senderId: windowId,
            source: "local-choice",
            record: receipt,
            ...(stored.version !== undefined
              ? { version: stored.version }
              : {}),
          };
          try {
            broadcaster?.postMessage(broadcast);
          } catch {}
          syncPartitionEpoch();
          wakeWorker(original.id);
          return receipt;
        }
      : undefined;

  const api: ThreadTitleSync = Object.freeze({
    ...(set ? { set } : {}),
    get(channelId: string, messageId: string) {
      if (closed) return undefined;
      return authorizedRecords.get(keyOf(channelId, messageId));
    },
    subscribe(listener: () => void) {
      if (closed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ready: () => hydrated,
  });

  return {
    api,
    syncAccess() {
      if (closed) return;
      if (hasReadAccessChanged() && recomputeAuthorized()) notify();
      if (!worker) return;
      const nextChannels = [...writableChannels()].sort();
      const nextRosterReady = isRosterReady();
      if (
        lastPostedRosterReady === nextRosterReady &&
        lastPostedChannels &&
        sameStringList(lastPostedChannels, nextChannels)
      )
        return;
      lastPostedChannels = nextChannels;
      lastPostedRosterReady = nextRosterReady;
      postToWorker({
        type: "access",
        writableChannels: nextChannels,
        rosterReady: nextRosterReady,
      });
    },
    updateLiveId(nextLiveId: string) {
      if (closed) return;
      postToWorker({ type: "live-id", liveId: nextLiveId });
    },
    wake(messageId?: string) {
      if (closed) return;
      if (!hydrationSucceeded) {
        hydrationRetryAttempt = 0;
        void runHydration(false).then((ok) => {
          if (ok && !closed && (messageId || worker || hasWork))
            wakeWorker(messageId);
        });
        return;
      }
      if (worker || hasWork) wakeWorker(messageId);
    },
    wakeIfPending(messageId: string) {
      if (closed) return;
      const record = rawRecords.get(messageId);
      if (
        record &&
        (record.status === "pending" || record.status === "unknown")
      ) {
        wakeWorker(messageId);
      }
    },
    async recordLocalTitleEdit(
      messageId: string,
      editId: string,
      createdAt?: number,
    ) {
      if (closed || !editId) return;
      recordLocalTitleEditLocal(messageId, editId);
      if (createdAt !== undefined) {
        recordHydratedEditTimestamp(messageId, createdAt);
      }
      postBroadcast({
        type: "local-title-edit",
        scope,
        senderId: windowId,
        messageId,
        editId,
      });
      if (storage.recordLocalTitleEditId) {
        try {
          if (partitionEpoch) await validateAndPurgeEpoch();
          await storage.recordLocalTitleEditId(messageId, editId, now(), {
            ...(createdAt !== undefined ? { createdAt } : {}),
            ...(partitionEpoch
              ? { resolvePartitionEpoch: () => partitionEpoch.ensure() }
              : {}),
          });
          syncPartitionEpoch();
        } catch {
          // Best-effort durable floor marker; local cache and broadcast already updated.
        }
      }
    },
    notifyOutboxActivity(
      messageId: string,
      epoch: number,
      peerBroadcast?: {
        channelId?: string | undefined;
        createdAt?: number | undefined;
      },
    ) {
      if (closed) return;
      if (peerBroadcast) {
        recordHydratedEditTimestamp(messageId, peerBroadcast.createdAt);
        postBroadcast({
          type: "outbox-activity",
          scope,
          senderId: windowId,
          messageId,
          ...(peerBroadcast.channelId
            ? { channelId: peerBroadcast.channelId }
            : {}),
          ...(peerBroadcast.createdAt !== undefined
            ? { createdAt: peerBroadcast.createdAt }
            : {}),
        });
      }
      if (worker) {
        postToWorker({ type: "outbox-activity", messageId, epoch });
      }
    },
    broadcastOutboxDismissed(messageId: string) {
      if (closed) return;
      postBroadcast({
        type: "outbox-dismissed",
        scope,
        senderId: windowId,
        messageId,
      });
    },
    isEditFloorReady() {
      return hydrationSucceeded;
    },
    editFloorState() {
      return hydrationState;
    },
    hasRecord(messageId: string) {
      if (closed) return false;
      return (
        rawRecords.has(messageId) || activeUncertainMessages.has(messageId)
      );
    },
    readEditFloor(messageId: string) {
      if (closed || !storage.readEditFloor) return Promise.resolve(undefined);
      return storage.readEditFloor(messageId);
    },
    async allocateEditTimestamp(input: ThreadTitleSyncAllocateTimestampInput) {
      if (closed || !storage.allocateEditTimestamp) return undefined;
      if (partitionEpoch) await validateAndPurgeEpoch();
      const result = await storage.allocateEditTimestamp({
        ...input,
        ...(partitionEpoch && !input.resolvePartitionEpoch
          ? { resolvePartitionEpoch: () => partitionEpoch.ensure() }
          : {}),
      });
      syncPartitionEpoch();
      return result;
    },
    async recordBodyAdmission(input: ThreadTitleSyncBodyAdmissionInput) {
      if (closed || !storage.recordBodyAdmission) return undefined;
      if (partitionEpoch) await validateAndPurgeEpoch();
      const result = await storage.recordBodyAdmission({
        ...input,
        ...(partitionEpoch && !input.resolvePartitionEpoch
          ? { resolvePartitionEpoch: () => partitionEpoch.ensure() }
          : {}),
      });
      syncPartitionEpoch();
      return result;
    },
    readLocalOutboxState(messageId: string) {
      if (closed || !storage.readLocalOutboxState)
        return Promise.resolve(undefined);
      return storage.readLocalOutboxState(messageId);
    },
    hasActiveWork(messageId: string) {
      if (closed) return false;
      const record = rawRecords.get(messageId);
      return Boolean(
        (record &&
          (record.status === "pending" || record.status === "unknown")) ||
          activeUncertainMessages.has(messageId),
      );
    },
    hydratedEditTimestamp(messageId: string) {
      return hydratedEditTimestamps.get(messageId);
    },
    async supersedePending(
      messageId: string,
      beforeMs: number,
      editId?: string,
    ) {
      if (closed) return;
      if (editId) {
        recordLocalTitleEditLocal(messageId, editId);
      }
      if (!storage.supersedePending) return;
      try {
        const updated = await storage.supersedePending({
          messageId,
          beforeMs,
          error: SUPERSEDED_BY_NEWER_TITLE_ERROR,
          ...(editId !== undefined ? { editId } : {}),
          now: now(),
        });
        if (!updated || closed) return;
        const receipt = toPublicThreadTitleSyncRecord(updated);
        clearPassiveTakeover(messageId);
        applyPublicRecords(
          [receipt],
          updated.version !== undefined
            ? { [messageId]: updated.version }
            : undefined,
        );
        const broadcast: ThreadTitleSyncBroadcastMessage = {
          type: "record",
          scope,
          senderId: windowId,
          source: "sync-transition",
          record: receipt,
          ...(updated.version !== undefined
            ? { version: updated.version }
            : {}),
        };
        try {
          broadcaster?.postMessage(broadcast);
        } catch {}
        if (worker && !pageSuspended) postToWorker({ type: "wake", messageId });
      } catch {
        // Best-effort local supersession; cross-session preflight also detects
        // newer live title edits on the relay.
      }
    },
    dispose() {
      if (closed) return;
      closed = true;
      releaseAllEdits?.();
      cancelResume();
      page?.removeEventListener("beforeunload", leavePage);
      page?.removeEventListener("pagehide", hidePage);
      page?.removeEventListener("pageshow", resumePage);
      clearRespawnTimer();
      clearHealthTimer();
      clearHydrationRetry();
      for (const timer of passiveTakeovers.values()) clearTimeout(timer);
      passiveTakeovers.clear();
      localTitleEditIds.clear();
      hydratedEditTimestamps.clear();
      activeUncertainMessages.clear();
      const hadAuthorized = authorizedRecords.size > 0;
      rawRecords.clear();
      rawVersions.clear();
      authorizedRecords.clear();
      lastReadByChannel.clear();
      for (const controller of rpcControllers.values()) controller.abort();
      rpcControllers.clear();
      if (worker) {
        try {
          worker.postMessage({ type: "dispose" } satisfies WorkerInMessage);
        } catch {}
        try {
          worker.terminate();
        } catch {}
        worker = undefined;
      }
      try {
        broadcaster?.close();
      } catch {}
      if (hadAuthorized) notify();
      listeners.clear();
    },
  };
}
