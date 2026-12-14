import type { EventTemplate } from "nostr-tools";
import { attestedOwner } from "../agents/owner-attestation";
import { canClaimThreadTitle } from "../messages/thread-title-line";
import { OUTBOX_INPUT_MAX_BYTES } from "./budget";
import type { ChannelMessage } from "./contracts";
import { ReadError } from "./errors";
import {
  createEventVerifier,
  eventDto,
  hasEventProof,
  type EventData,
  type EventVerifier,
  type ReadFilter,
  type RelayEvent,
  type SignatureVerifier,
} from "./events";
import {
  foldMessages,
  liveThreadTitleDecision,
  messageAuthor,
  threadTitleDecision,
} from "./fold";
import { readApiFailure } from "./http-admission";
import { PublishNotSent, PublishRejected } from "./outbox";
import { acceptPublish } from "./receipt";
import { RECOVERY_DELAYS_MS } from "./recovery";
import { threadReference } from "./thread-reference";
import {
  samePublicThreadTitleSyncRecord,
  toPublicThreadTitleSyncRecord,
} from "./thread-title-sync-storage";
import type {
  StoredThreadTitleSyncRecord,
  ThreadTitleSyncBroadcaster,
  ThreadTitleSyncLock,
  ThreadTitleSyncRawHttpResponse,
  ThreadTitleSyncRecord,
  ThreadTitleSyncStorage,
  ThreadTitleSyncWorkerPort,
  UncertainThreadTitleEdit,
} from "./thread-title-sync-types";

export const THREAD_TITLE_SYNC_CHANNEL = "buzz-thread-title-sync-v1";
const QUERY_TIMEOUT_MS = 15_000;
const PUBLISH_TIMEOUT_MS = 15_000;
const OLD_EVENT_WINDOW_MS = 15 * 60 * 1000;
const UNCERTAIN_ORDERING_TTL_MS = 20 * 60 * 1000;
const UNCERTAIN_ATTEMPT_GRACE_MS = 10 * 60 * 1000;
const UNKNOWN_RETRANSMIT_DELAY_MS = 5_000;
const UNVERIFIABLE_MAX_CHECKS = 3;
const UNVERIFIABLE_MAX_AGE_MS = 60_000;
const DENIED_READ_MAX_ATTEMPTS = 3;
const MAX_STALE_PREFLIGHT_RETRIES = 3;
const MAX_CONCURRENT_SYNCS = 3;
const MULTI_WINDOW_LEASE_MS = 30_000;
const RELAY_EVENT_MAX_BYTES = 64 * 1024;
const SIGNED_EVENT_ENVELOPE_OVERHEAD_BYTES = 512;
const utf8Encoder = new TextEncoder();

export const MESSAGE_TOO_LARGE_ERROR = "This message is too large to edit";
export const SUPERSEDED_BY_NEWER_TITLE_ERROR =
  "A newer thread-title change was already published";

const LOCAL_REFUSAL_ERRORS = new Set([
  "Invalid thread-title edit template",
  "Only your own messages can be thread titles",
  "You no longer have write access to this channel",
  "You can’t edit messages in this channel",
  MESSAGE_TOO_LARGE_ERROR,
  SUPERSEDED_BY_NEWER_TITLE_ERROR,
]);

/** Pre-sign validation matching broker (`OUTBOX_INPUT_MAX_BYTES`) and native
 * (`MESSAGE_CONTENT_BYTES` / 64 KiB event frame) limits so permanently
 * unsignable messages settle as `refused` instead of retrying forever. */
export function validateThreadTitleEditTemplate(
  template: Pick<EventTemplate, "kind" | "content" | "tags">,
): void {
  if (template.kind !== 40003)
    throw new PublishRejected("Invalid thread-title edit template");
  const contentBytes = utf8Encoder.encode(template.content).byteLength;
  if (contentBytes > OUTBOX_INPUT_MAX_BYTES)
    throw new PublishRejected(MESSAGE_TOO_LARGE_ERROR);
  const frameBytes =
    utf8Encoder.encode(JSON.stringify(template)).byteLength +
    SIGNED_EVENT_ENVELOPE_OVERHEAD_BYTES;
  if (frameBytes > RELAY_EVENT_MAX_BYTES)
    throw new PublishRejected(MESSAGE_TOO_LARGE_ERROR);
}
const RELAY_REFUSED_ERROR = "The relay refused this thread-title update";
const RELAY_CONFLICT_ERROR =
  "The relay state changed; reload before updating this thread title";
const RELAY_AUTH_REQUIRED_ERROR =
  "Sign in again to sync this thread-title update";
const RELAY_RATE_LIMITED_ERROR =
  "The relay rate-limited this thread-title update";
const DELIVERY_UNKNOWN_ERROR =
  "Could not confirm whether the relay saved this thread-title update";
const WAITING_PRIOR_EDIT_ERROR =
  "Waiting to confirm an earlier edit on the relay";

/** Map publish rejections to safe, locally defined receipt errors so untrusted
 * relay refusal text (which may echo message content or attachment URLs) is
 * never written to local storage or exposed on public receipts. */
function safeRefusalError(error: PublishRejected): string {
  if (LOCAL_REFUSAL_ERRORS.has(error.message)) return error.message;
  const source = (error.reason ?? error.message).trim();
  const prefix = /^(conflict|auth-required|rate-limited):/.exec(source)?.[1];
  if (prefix === "conflict") return RELAY_CONFLICT_ERROR;
  if (prefix === "auth-required") return RELAY_AUTH_REQUIRED_ERROR;
  if (prefix === "rate-limited") return RELAY_RATE_LIMITED_ERROR;
  return RELAY_REFUSED_ERROR;
}

export async function parseWorkerEvents(
  raw: unknown,
  verify: EventVerifier,
  signal?: AbortSignal,
): Promise<RelayEvent[]> {
  if (!Array.isArray(raw))
    throw new ReadError(
      "invalid-response",
      "Relay response is not an event array",
    );
  const prepared = [];
  for (const item of raw) {
    if (signal?.aborted) throw new DOMException("Read cancelled", "AbortError");
    prepared.push(verify.prepare(item));
  }
  const events = await verify.settle(prepared, signal);
  if (signal?.aborted) throw new DOMException("Read cancelled", "AbortError");
  if (!events.every((event) => event !== undefined))
    throw new ReadError(
      "invalid-response",
      "Relay supplied a malformed or invalidly signed event",
    );
  return events;
}

export interface ThreadTitleSyncTransport {
  query(
    filters: readonly ReadFilter[],
    signal: AbortSignal,
    requestId: string,
  ): Promise<RelayEvent[]>;
  sign(template: EventTemplate, signal: AbortSignal): Promise<RelayEvent>;
  publish(
    event: RelayEvent,
    signal: AbortSignal,
  ): Promise<string> | Promise<void>;
  isNotSent?(error: unknown): boolean;
}

export type ThreadTitleSyncCoordinatorDecision =
  | Readonly<{ ok: true; epoch: number }>
  | Readonly<{ ok: false; reason: "pending-outbox" | "stale-preflight" }>;

export interface ThreadTitleSyncEditCoordinator {
  beginPreflight(
    input: {
      messageId: string;
      channelId: string;
      operationId: string;
    },
    signal: AbortSignal,
  ): Promise<ThreadTitleSyncCoordinatorDecision>;
  reserveEdit(
    input: {
      messageId: string;
      channelId: string;
      operationId: string;
      createdAt: number;
      preflightEpoch: number;
      event: Pick<EventData, "kind" | "tags">;
    },
    signal: AbortSignal,
  ): Promise<ThreadTitleSyncCoordinatorDecision>;
  authorizePublish(
    input: {
      messageId: string;
      channelId: string;
      operationId: string;
      createdAt: number;
      preflightEpoch: number;
      event: Pick<EventData, "kind" | "tags"> & {
        id?: string | undefined;
        pubkey?: string | undefined;
      };
    },
    signal: AbortSignal,
  ): Promise<ThreadTitleSyncCoordinatorDecision>;
  releaseEdit(input: { messageId: string; operationId: string }): void;
}

export type ThreadTitleSyncBroadcastMessage =
  | Readonly<{
      type: "record";
      scope: string;
      senderId?: string | undefined;
      source: "local-choice" | "sync-transition";
      record: ThreadTitleSyncRecord;
      version?: number | undefined;
      confirmedEditCreatedAt?: number | undefined;
      confirmedEvents?: readonly RelayEvent[];
    }>
  | Readonly<{
      type: "outbox-activity";
      scope: string;
      senderId?: string | undefined;
      messageId: string;
      channelId?: string | undefined;
      createdAt?: number | undefined;
    }>
  | Readonly<{
      type: "outbox-dismissed";
      scope: string;
      senderId?: string | undefined;
      messageId: string;
    }>
  | Readonly<{
      type: "edit-reserved";
      scope: string;
      senderId?: string | undefined;
      channelId: string;
      messageId: string;
      createdAt: number;
    }>
  | Readonly<{
      type: "local-title-edit";
      scope: string;
      senderId?: string | undefined;
      messageId: string;
      editId: string;
    }>;

export type WorkerInMessage =
  | Readonly<{
      type: "init";
      scope: string;
      windowId?: string | undefined;
      origin: string;
      viewer: string;
      relayAuthor: string;
      archiveAuthority?: string | undefined;
      mode: "broker" | "native-ipc";
      nativeVerify?: boolean | undefined;
      broker?: Readonly<{ base: string; endpoint: string; liveId: string }>;
      writableChannels: readonly string[];
      rosterReady: boolean;
      enforcePartitionEpoch?: boolean | undefined;
      partitionEpoch?: string | undefined;
    }>
  | Readonly<{
      type: "access";
      writableChannels: readonly string[];
      rosterReady: boolean;
    }>
  | Readonly<{ type: "epoch"; partitionEpoch?: string | undefined }>
  | Readonly<{ type: "suspend"; suspended: boolean }>
  | Readonly<{ type: "live-id"; liveId: string }>
  | Readonly<{ type: "wake"; messageId?: string | undefined }>
  | Readonly<{ type: "outbox-activity"; messageId: string; epoch: number }>
  | Readonly<{
      type: "rpc-response";
      id: string;
      ok: true;
      value: unknown;
    }>
  | Readonly<{
      type: "rpc-response";
      id: string;
      ok: false;
      kind: "rejected" | "not-sent" | "error";
      message: string;
      retryAfterMs?: number | undefined;
    }>
  | Readonly<{ type: "dispose" }>;

export type WorkerOutMessage =
  | Readonly<{
      type: "sync-update";
      records: readonly ThreadTitleSyncRecord[];
      versions?: Readonly<Record<string, number>> | undefined;
      editTimestamps?: Readonly<Record<string, number>> | undefined;
      confirmedEvents?: readonly RelayEvent[];
    }>
  | Readonly<{
      type: "rpc-request";
      id: string;
      op:
        | "http"
        | "sign"
        | "verify-signatures"
        | "authorize-write"
        | "validate-epoch"
        | "begin-preflight"
        | "reserve-edit"
        | "authorize-publish";
      payload: unknown;
    }>
  | Readonly<{ type: "rpc-cancel"; id: string }>
  | Readonly<{ type: "edit-released"; messageId: string; operationId: string }>;

function rawToResponse(raw: ThreadTitleSyncRawHttpResponse): Response {
  return new Response([204, 205, 304].includes(raw.status) ? null : raw.body, {
    status: raw.status,
    headers: raw.headers,
  });
}

/** Worker-side transport over thin native IPC (`http`, `sign`, optional
 * `verify-signatures`). JSON parsing, event verification/admission, failure
 * classification and publish receipt handling all execute inside the worker. */
export function createNativeIpcThreadTitleSyncTransport(
  rpc: <T>(
    op: "http" | "sign" | "verify-signatures",
    payload: unknown,
    signal: AbortSignal,
  ) => Promise<T>,
  viewer: string,
  useRemoteVerify: boolean,
): ThreadTitleSyncTransport {
  const verify = useRemoteVerify
    ? createEventVerifier(((claims, signal) =>
        rpc<boolean[]>(
          "verify-signatures",
          { claims },
          signal ?? new AbortController().signal,
        )) satisfies SignatureVerifier)
    : undefined;

  return {
    async query(filters, signal, requestId) {
      const raw = await rpc<ThreadTitleSyncRawHttpResponse>(
        "http",
        { path: "/query", body: filters, requestId },
        signal,
      );
      const response = rawToResponse(raw);
      if (!response.ok) {
        const failure = await readApiFailure(response);
        throw new ReadError(
          response.status === 401 || response.status === 403
            ? "denied"
            : "unavailable",
          failure.error,
          response.status,
          failure.retryAfterMs,
        );
      }
      const body: unknown = JSON.parse(raw.body);
      if (!Array.isArray(body))
        throw new ReadError("invalid-response", "Relay response is malformed");
      if (verify) return parseWorkerEvents(body, verify, signal);
      const events: RelayEvent[] = [];
      for (const item of body) events.push(eventDto(item));
      return events;
    },
    async sign(template, signal) {
      const signed = eventDto(await rpc<unknown>("sign", { template }, signal));
      if (signed.kind !== 40003 || signed.pubkey !== viewer)
        throw new Error("Invalid thread-title edit signature");
      return signed;
    },
    async publish(event, signal) {
      const raw = await rpc<ThreadTitleSyncRawHttpResponse>(
        "http",
        { path: "/events", body: event },
        signal,
      );
      return acceptPublish(rawToResponse(raw), event.id);
    },
  };
}

function newerProfile(
  current: RelayEvent | undefined,
  candidate: RelayEvent,
): RelayEvent {
  if (!current) return candidate;
  if (candidate.created_at !== current.created_at)
    return candidate.created_at > current.created_at ? candidate : current;
  return candidate.id > current.id ? candidate : current;
}

function defaultLock(): ThreadTitleSyncLock {
  const inProcess = new Set<string>();
  return async <T>(name: string, run: () => Promise<T>) => {
    if (
      typeof navigator !== "undefined" &&
      navigator.locks &&
      typeof navigator.locks.request === "function"
    ) {
      let result: { acquired: false } | { acquired: true; value: T } = {
        acquired: false,
      };
      await navigator.locks.request(name, { ifAvailable: true }, async (lk) => {
        if (!lk) return;
        result = { acquired: true, value: await run() };
      });
      return result;
    }
    if (inProcess.has(name)) return { acquired: false };
    inProcess.add(name);
    try {
      return { acquired: true, value: await run() };
    } finally {
      inProcess.delete(name);
    }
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

function retryAfterMsOf(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function isUncertainExpiredForSend(
  entry: UncertainThreadTitleEdit,
  currentNow: number,
): boolean {
  return currentNow >= entry.createdAt * 1000 + OLD_EVENT_WINDOW_MS;
}

function isOrderingConstraintActive(
  entry: UncertainThreadTitleEdit,
  currentNow: number,
  liveTitleAfter: number | undefined,
): boolean {
  if (liveTitleAfter !== undefined && liveTitleAfter > entry.createdAt)
    return false;
  const lastAttempt =
    entry.lastAttemptAt ?? entry.recordedAt ?? entry.createdAt * 1000;
  const expiresAt = Math.max(
    entry.createdAt * 1000 + UNCERTAIN_ORDERING_TTL_MS,
    lastAttempt + UNCERTAIN_ATTEMPT_GRACE_MS,
  );
  return currentNow < expiresAt;
}

export function createThreadTitleSyncEngine(options: {
  scope: string;
  windowId?: string | undefined;
  origin: string;
  viewer: string;
  relayAuthor: string;
  archiveAuthority?: string | undefined;
  storage: ThreadTitleSyncStorage;
  transport: ThreadTitleSyncTransport;
  onUpdate: (
    records: readonly ThreadTitleSyncRecord[],
    confirmedEvents?: readonly RelayEvent[],
    versions?: Readonly<Record<string, number>>,
    editTimestamps?: Readonly<Record<string, number>>,
  ) => void;
  broadcaster?: ThreadTitleSyncBroadcaster | undefined;
  lock?: ThreadTitleSyncLock | undefined;
  now?: (() => number) | undefined;
  retryDelaysMs?: readonly number[] | undefined;
  unknownRetransmitDelayMs?: number | undefined;
  multiWindowLeaseMs?: number | undefined;
  maxConcurrentSyncs?: number | undefined;
  enforcePartitionEpoch?: boolean | undefined;
  partitionEpoch?: string | undefined;
  validateEpoch?:
    | ((signal: AbortSignal) => Promise<string | undefined>)
    | undefined;
  coordinator?: ThreadTitleSyncEditCoordinator | undefined;
}) {
  const {
    scope,
    viewer,
    relayAuthor,
    archiveAuthority,
    storage,
    transport,
    onUpdate,
    validateEpoch,
    coordinator,
  } = options;
  const senderId = options.windowId ?? crypto.randomUUID();
  const now = options.now ?? (() => Date.now());
  const lock = options.lock ?? defaultLock();
  const delays = options.retryDelaysMs ?? RECOVERY_DELAYS_MS;
  const unknownRetransmitDelayMs =
    options.unknownRetransmitDelayMs ?? UNKNOWN_RETRANSMIT_DELAY_MS;
  const multiWindowLeaseMs =
    options.multiWindowLeaseMs ?? MULTI_WINDOW_LEASE_MS;
  const maxConcurrentSyncs = Math.max(
    1,
    options.maxConcurrentSyncs ?? MAX_CONCURRENT_SYNCS,
  );
  const enforcePartitionEpoch = Boolean(options.enforcePartitionEpoch);
  let partitionEpoch = options.partitionEpoch;
  const broadcaster =
    options.broadcaster === undefined
      ? defaultBroadcaster()
      : options.broadcaster;

  let closed = false;
  let suspended = false;
  let rosterReady = false;
  let writableChannels = new Set<string>();
  const lifetime = new AbortController();
  let suspendController = new AbortController();
  type ActiveRun = {
    operationId: string;
    channelId: string;
    controller: AbortController;
    publishing: boolean;
    preflightEpoch?: number | undefined;
    stalePreflight?: boolean | undefined;
  };
  const activeRuns = new Map<string, ActiveRun>();
  const inFlightSyncs = new Set<string>();
  const pendingFollowUp = new Set<string>();
  const stalePreflightRetries = new Map<string, number>();
  const retryAttempts = new Map<string, number>();
  const deniedReadAttempts = new Map<string, number>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const lastBroadcast = new Map<string, ThreadTitleSyncRecord>();
  const lastBroadcastEditAt = new Map<string, number>();
  const syncQueue: string[] = [];
  const syncQueued = new Set<string>();
  let activeSyncCount = 0;
  let wakeRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeRetryAttempt = 0;

  function clearWakeRetry() {
    if (wakeRetryTimer !== undefined) {
      clearTimeout(wakeRetryTimer);
      wakeRetryTimer = undefined;
    }
  }

  function scheduleWakeRetry() {
    if (closed || suspended || wakeRetryTimer !== undefined) return;
    const delay =
      delays[Math.min(wakeRetryAttempt, delays.length - 1)] ?? 30_000;
    wakeRetryAttempt++;
    wakeRetryTimer = setTimeout(() => {
      wakeRetryTimer = undefined;
      if (!closed && !suspended) void wake();
    }, delay);
  }

  function emit(
    record: StoredThreadTitleSyncRecord,
    confirmedEvents?: readonly RelayEvent[],
    broadcast = true,
  ) {
    if (closed) return;
    const pub = toPublicThreadTitleSyncRecord(record);
    const previous = lastBroadcast.get(record.messageId);
    const changed = !samePublicThreadTitleSyncRecord(previous, pub);
    const prevEditAt = lastBroadcastEditAt.get(record.messageId);
    const editAtChanged =
      record.confirmedEditCreatedAt !== undefined &&
      (prevEditAt === undefined || record.confirmedEditCreatedAt > prevEditAt);
    if (changed) lastBroadcast.set(record.messageId, pub);
    if (editAtChanged && record.confirmedEditCreatedAt !== undefined) {
      lastBroadcastEditAt.set(record.messageId, record.confirmedEditCreatedAt);
    }
    if (changed || editAtChanged || confirmedEvents?.length) {
      const versions =
        record.version !== undefined
          ? { [record.messageId]: record.version }
          : undefined;
      const editTimestamps =
        record.confirmedEditCreatedAt !== undefined
          ? { [record.messageId]: record.confirmedEditCreatedAt }
          : undefined;
      onUpdate([pub], confirmedEvents, versions, editTimestamps);
      if (broadcast) {
        const message: ThreadTitleSyncBroadcastMessage = {
          type: "record",
          scope,
          senderId,
          source: "sync-transition",
          record: pub,
          ...(record.version !== undefined ? { version: record.version } : {}),
          ...(record.confirmedEditCreatedAt !== undefined
            ? { confirmedEditCreatedAt: record.confirmedEditCreatedAt }
            : {}),
          ...(confirmedEvents?.length ? { confirmedEvents } : {}),
        };
        try {
          broadcaster?.postMessage(message);
        } catch {}
      }
    }
  }

  function clearRetry(messageId: string) {
    const timer = retryTimers.get(messageId);
    if (timer !== undefined) {
      clearTimeout(timer);
      retryTimers.delete(messageId);
    }
  }

  function scheduleRetry(messageId: string, minDelayMs?: number) {
    if (closed || suspended || retryTimers.has(messageId)) return;
    const attempt = retryAttempts.get(messageId) ?? 0;
    const backoff = delays[Math.min(attempt, delays.length - 1)] ?? 30_000;
    const delay = Math.max(backoff, minDelayMs ?? 0);
    retryAttempts.set(messageId, attempt + 1);
    const timer = setTimeout(() => {
      retryTimers.delete(messageId);
      if (!closed && !suspended) enqueueSync(messageId);
    }, delay);
    retryTimers.set(messageId, timer);
  }

  function scheduleDelayedCheck(messageId: string, delayMs: number) {
    if (closed || suspended || retryTimers.has(messageId)) return;
    const timer = setTimeout(
      () => {
        retryTimers.delete(messageId);
        if (!closed && !suspended) enqueueSync(messageId);
      },
      Math.max(50, delayMs),
    );
    retryTimers.set(messageId, timer);
  }

  function scheduleStalePreflightFollowUp(messageId: string) {
    if (closed || suspended) return;
    const count = (stalePreflightRetries.get(messageId) ?? 0) + 1;
    if (count <= MAX_STALE_PREFLIGHT_RETRIES) {
      stalePreflightRetries.set(messageId, count);
      pendingFollowUp.add(messageId);
    } else {
      stalePreflightRetries.delete(messageId);
      scheduleRetry(messageId);
    }
  }

  function readQuerySignal(baseSignal: AbortSignal): AbortSignal {
    return AbortSignal.any([
      baseSignal,
      suspendController.signal,
      AbortSignal.timeout(QUERY_TIMEOUT_MS),
    ]);
  }

  function needsWork(record: StoredThreadTitleSyncRecord): boolean {
    if (record.status === "pending") return true;
    return (
      record.uncertainEdits?.some((entry) => !entry.recoveryStopped) ?? false
    );
  }

  async function ensureEpochValid(
    record?: StoredThreadTitleSyncRecord,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!enforcePartitionEpoch) return true;
    if (record && partitionEpoch && record.partitionEpoch === partitionEpoch)
      return true;
    if (validateEpoch) {
      partitionEpoch = await validateEpoch(signal ?? lifetime.signal);
      if (!partitionEpoch) return false;
      return record ? record.partitionEpoch === partitionEpoch : true;
    }
    if (storage.purgeInvalidEpoch) {
      await storage.purgeInvalidEpoch(
        partitionEpoch
          ? { status: "present", epoch: partitionEpoch }
          : { status: "absent", purged: false },
      );
    }
    if (!partitionEpoch) return false;
    return record ? record.partitionEpoch === partitionEpoch : true;
  }

  async function reconcileUncertain(
    record: StoredThreadTitleSyncRecord,
    signal: AbortSignal,
  ): Promise<{
    record: StoredThreadTitleSyncRecord;
    resolvedIds: readonly string[];
    confirmedEvents: readonly RelayEvent[];
  }> {
    const uncertain = record.uncertainEdits;
    if (!uncertain?.length)
      return { record, resolvedIds: [], confirmedEvents: [] };
    const ids = uncertain.map((entry) => entry.editId);
    const querySignal = readQuerySignal(signal);
    const found = await transport.query(
      [{ ids, limit: ids.length, consistency: "strong" }],
      querySignal,
      `thread-title-reconcile:${record.messageId}`,
    );
    const byId = new Map<string, RelayEvent>();
    for (const event of found) {
      if (
        event.kind === 40003 &&
        event.pubkey === viewer &&
        event.tags.some(([n, v]) => n === "h" && v === record.channelId) &&
        event.tags.some(([n, v]) => n === "e" && v === record.messageId)
      )
        byId.set(event.id, event);
    }
    const resolvedIds: string[] = [];
    const stopPollingIds: string[] = [];
    const confirmedEvents: RelayEvent[] = [];
    let matchedCurrent: RelayEvent | undefined;
    const currentNow = now();
    for (const entry of uncertain) {
      const event = byId.get(entry.editId);
      if (event) {
        resolvedIds.push(entry.editId);
        confirmedEvents.push(event);
        if (
          (record.status === "unknown" || record.status === "pending") &&
          (entry.operationId === record.operationId ||
            record.editId === entry.editId)
        )
          matchedCurrent = event;
        continue;
      }
      // Retain the ordering constraint until past both the relay acceptance
      // window (+margin) and the post-retransmit grace window, even if active
      // polling stops earlier once the signed event ages past 15 minutes.
      const isSuperseded =
        entry.operationId !== record.operationId &&
        record.editId !== entry.editId;
      if (
        isSuperseded &&
        !isOrderingConstraintActive(entry, currentNow, undefined)
      ) {
        resolvedIds.push(entry.editId);
      } else if (
        isSuperseded &&
        !entry.recoveryStopped &&
        isUncertainExpiredForSend(entry, currentNow)
      ) {
        stopPollingIds.push(entry.editId);
      }
    }
    let updated = record;
    if (resolvedIds.length) {
      const maxConfirmedCreatedAt = confirmedEvents.reduce<number | undefined>(
        (max, event) =>
          max === undefined || event.created_at > max ? event.created_at : max,
        undefined,
      );
      let next: StoredThreadTitleSyncRecord | undefined;
      if (matchedCurrent) {
        next = await storage.recordTransition({
          messageId: record.messageId,
          operationId: record.operationId,
          status: "confirmed",
          editId: matchedCurrent.id,
          ...(maxConfirmedCreatedAt !== undefined
            ? { confirmedEditCreatedAt: maxConfirmedCreatedAt }
            : {}),
          removeUncertainEditIds: resolvedIds,
          clearLease: true,
          now: now(),
        });
      } else {
        next = await storage.pruneUncertainEdits({
          messageId: record.messageId,
          editIds: resolvedIds,
          ...(maxConfirmedCreatedAt !== undefined
            ? { confirmedEditCreatedAt: maxConfirmedCreatedAt }
            : {}),
          now: now(),
        });
      }
      updated = next ?? (await storage.get(record.messageId)) ?? record;
      emit(updated, confirmedEvents);
    }
    if (stopPollingIds.length && storage.updateUncertainEdit) {
      for (const editId of stopPollingIds) {
        const stopped = await storage.updateUncertainEdit({
          messageId: record.messageId,
          editId,
          recoveryStopped: true,
          now: now(),
        });
        if (stopped) updated = stopped;
      }
    }
    return { record: updated, resolvedIds, confirmedEvents };
  }

  async function preserveUnknown(
    record: StoredThreadTitleSyncRecord,
    editId: string | undefined,
    error: string,
    schedule = true,
    minDelayMs?: number,
  ) {
    const latest = await storage.get(record.messageId);
    if (!latest || closed) return;
    if (latest.operationId !== record.operationId) {
      pendingFollowUp.add(record.messageId);
      return;
    }
    if (latest.status === "confirmed") {
      emit(latest);
      retryAttempts.delete(record.messageId);
      return;
    }
    const targetEditId = editId ?? latest.editId;
    if (
      latest.status !== "unknown" ||
      latest.editId !== targetEditId ||
      latest.error !== error ||
      latest.leaseOwner === senderId
    ) {
      const unknown = await storage.recordTransition({
        messageId: record.messageId,
        operationId: record.operationId,
        status: "unknown",
        ...(targetEditId !== undefined ? { editId: targetEditId } : {}),
        error,
        clearLease: true,
        clearLeaseOwner: senderId,
        now: now(),
      });
      if (unknown) {
        emit(unknown);
        if (unknown.operationId !== record.operationId) {
          pendingFollowUp.add(record.messageId);
          return;
        }
      }
    }
    if (schedule) scheduleRetry(record.messageId, minDelayMs);
    else retryAttempts.delete(record.messageId);
  }

  async function stopUncertainRecovery(
    record: StoredThreadTitleSyncRecord,
    editId: string,
    error: string,
  ) {
    if (storage.updateUncertainEdit) {
      await storage.updateUncertainEdit({
        messageId: record.messageId,
        editId,
        expectedOperationId: record.operationId,
        recoveryStopped: true,
        clearLease: true,
        clearLeaseOwner: senderId,
        now: now(),
      });
    }
    await preserveUnknown(record, editId, error, false);
  }

  async function publishSignedEvent(
    record: StoredThreadTitleSyncRecord,
    signedEvent: RelayEvent,
    run: ActiveRun,
    previousStatus: "pending" | "unknown",
  ) {
    if (
      closed ||
      suspended ||
      run.stalePreflight ||
      run.controller.signal.aborted
    ) {
      return;
    }
    const { messageId } = record;
    // Once entering wire publish, do not abort on Undo — let publish settle
    // and let CAS preserve the newer local choice + independent recovery.
    run.publishing = true;
    const publishSignal = AbortSignal.any([
      lifetime.signal,
      AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    ]);
    try {
      await transport.publish(signedEvent, publishSignal);
      const retiredIds = [
        signedEvent.id,
        ...(record.uncertainEdits ?? [])
          .filter((entry) => entry.createdAt < signedEvent.created_at)
          .map((entry) => entry.editId),
      ];
      const confirmed = await storage.recordTransition({
        messageId,
        operationId: record.operationId,
        status: "confirmed",
        editId: signedEvent.id,
        confirmedEditCreatedAt: signedEvent.created_at,
        removeUncertainEditIds: retiredIds,
        clearLease: true,
        now: now(),
      });
      if (confirmed) {
        emit(confirmed, [signedEvent]);
        if (confirmed.operationId !== record.operationId) {
          pendingFollowUp.add(messageId);
          return;
        }
      }
      deniedReadAttempts.delete(messageId);
      if (confirmed && needsWork(confirmed)) scheduleRetry(messageId);
      else retryAttempts.delete(messageId);
    } catch (error) {
      if (closed) return;
      const retryAfter = retryAfterMsOf(error);
      if (error instanceof PublishNotSent || transport.isNotSent?.(error)) {
        if (previousStatus === "unknown") {
          // A prior send failed ambiguously on the wire; keep unknown + uncertain
          // entry so readback/idempotent retransmit never mints a duplicate ID.
          await preserveUnknown(
            record,
            signedEvent.id,
            WAITING_PRIOR_EDIT_ERROR,
            true,
            retryAfter,
          );
          return;
        }
        const retryable = await storage.recordTransition({
          messageId,
          operationId: record.operationId,
          status: "pending",
          clearEditId: true,
          removeUncertainEditIds: [signedEvent.id],
          clearLease: true,
          clearLeaseOwner: senderId,
          now: now(),
        });
        if (retryable) {
          emit(retryable);
          if (retryable.operationId !== record.operationId) {
            pendingFollowUp.add(messageId);
            return;
          }
        }
        scheduleRetry(messageId, retryAfter);
        return;
      }
      if (error instanceof PublishRejected) {
        if (previousStatus === "unknown") {
          // An earlier transmit of this exact editId was already uncertain; a
          // rejected retry cannot prove the earlier send never landed, so stop
          // automatic retransmits while preserving `uncertainEdits` for ordering
          // of any compensating Undo or fresh user choice.
          await stopUncertainRecovery(
            record,
            signedEvent.id,
            WAITING_PRIOR_EDIT_ERROR,
          );
          return;
        }
        const refused = await storage.recordTransition({
          messageId,
          operationId: record.operationId,
          status: "refused",
          clearEditId: true,
          error: safeRefusalError(error),
          removeUncertainEditIds: [signedEvent.id],
          clearLease: true,
          now: now(),
        });
        if (refused) {
          emit(refused);
          if (refused.operationId !== record.operationId) {
            pendingFollowUp.add(messageId);
            return;
          }
        }
        if (refused && needsWork(refused)) scheduleRetry(messageId);
        else retryAttempts.delete(messageId);
        return;
      }
      // Ambiguous failure after wire entry: preserve editId + sig in
      // uncertainEdits (never message plaintext or raw transport error text)
      // and transition to unknown.
      await preserveUnknown(
        record,
        signedEvent.id,
        DELIVERY_UNKNOWN_ERROR,
        true,
        retryAfter,
      );
    }
  }

  type PreflightState =
    | {
        kind: "deferred";
        reason: "pending-outbox";
      }
    | {
        kind: "stale";
      }
    | {
        kind: "refused";
        reason: string;
        overlays?: readonly RelayEvent[];
      }
    | {
        kind: "ready";
        original: RelayEvent;
        channelId: string;
        overlays: readonly RelayEvent[];
        edits: readonly RelayEvent[];
        relayEvents: readonly EventData[];
        relayRow: ChannelMessage;
        liveTitle:
          | { editId: string; createdAt: number; claimed: boolean }
          | undefined;
        seenIdsBefore: ReadonlySet<string>;
        loadedIds: ReadonlySet<string>;
        outboxTargets: ReadonlySet<string>;
        maxSeenEditCreatedAt: number;
      };

  async function readOutboxSnapshot(
    originalId: string,
  ): Promise<{ pending: readonly EventData[]; seen: readonly EventData[] }> {
    if (storage.readLocalOutboxState) {
      return storage.readLocalOutboxState(originalId);
    }
    const pending = (await storage.readLocalPendingOutbox?.(originalId)) ?? [];
    return { pending, seen: [] };
  }

  function matchesOutboxTargets(
    event: EventData,
    originalId: string,
    targets: ReadonlySet<string>,
  ): boolean {
    if (event.kind === 9) return event.id === originalId;
    return event.tags.some(
      ([name, value]) =>
        name === "e" &&
        !!value &&
        targets.has(value) &&
        (event.kind === 5 || event.kind === 9005 || value === originalId),
    );
  }

  async function checkPreWireOutbox(
    originalId: string,
    outboxTargets: ReadonlySet<string>,
    seenIdsBefore: ReadonlySet<string>,
    loadedIds: ReadonlySet<string>,
  ): Promise<"ok" | "pending-outbox" | "stale-preflight"> {
    const outboxBeforePublish = await readOutboxSnapshot(originalId);
    const publishTargets = new Set(outboxTargets);
    for (const event of [
      ...outboxBeforePublish.pending,
      ...outboxBeforePublish.seen,
    ]) {
      if (
        event.kind === 40003 &&
        event.tags.some(([name, value]) => name === "e" && value === originalId)
      ) {
        publishTargets.add(event.id);
      }
    }
    if (
      outboxBeforePublish.pending.some((event) =>
        matchesOutboxTargets(event, originalId, publishTargets),
      )
    ) {
      return "pending-outbox";
    }
    if (
      outboxBeforePublish.seen.some(
        (event) =>
          !seenIdsBefore.has(event.id) &&
          !loadedIds.has(event.id) &&
          matchesOutboxTargets(event, originalId, publishTargets),
      )
    ) {
      return "stale-preflight";
    }
    return "ok";
  }

  async function checkLastHandoffBeforePublish(input: {
    run: ActiveRun;
    runSignal: AbortSignal;
    preflightSignal: AbortSignal;
    messageId: string;
    channelId: string;
    operationId: string;
    signedEvent: RelayEvent;
    originalId: string;
    outboxTargets: ReadonlySet<string>;
    seenIdsBefore: ReadonlySet<string>;
    loadedIds: ReadonlySet<string>;
  }): Promise<"ok" | "stale-preflight" | "pending-outbox" | "stopped"> {
    const {
      run,
      runSignal,
      preflightSignal,
      messageId,
      channelId,
      operationId,
      signedEvent,
      originalId,
      outboxTargets,
      seenIdsBefore,
      loadedIds,
    } = input;
    if (closed || suspended) return "stopped";
    if (run.stalePreflight || runSignal.aborted) return "stale-preflight";
    try {
      const outboxStatus = await checkPreWireOutbox(
        originalId,
        outboxTargets,
        seenIdsBefore,
        loadedIds,
      );
      if (outboxStatus !== "ok") return outboxStatus;
      if (closed || suspended) return "stopped";
      if (run.stalePreflight || runSignal.aborted) return "stale-preflight";
      if (coordinator) {
        const pubGate = await coordinator.authorizePublish(
          {
            messageId,
            channelId,
            operationId,
            createdAt: signedEvent.created_at,
            preflightEpoch: run.preflightEpoch ?? 0,
            event: signedEvent,
          },
          preflightSignal,
        );
        if (!pubGate.ok) {
          return pubGate.reason === "stale-preflight"
            ? "stale-preflight"
            : "pending-outbox";
        }
      }
      if (closed || suspended) return "stopped";
      if (run.stalePreflight || runSignal.aborted) return "stale-preflight";
      return "ok";
    } catch {
      if (closed || suspended) return "stopped";
      if (run.stalePreflight || runSignal.aborted) return "stale-preflight";
      return "pending-outbox";
    }
  }

  function hasKnownPendingRelatedOp(
    localPending: readonly EventData[],
    record: StoredThreadTitleSyncRecord,
  ): boolean {
    const targetMessageId = record.messageId;
    const knownTargets = new Set<string>([
      targetMessageId,
      ...(record.knownOwnEditIds ?? []),
      ...(record.uncertainEdits?.map((entry) => entry.editId) ?? []),
    ]);
    if (record.editId) knownTargets.add(record.editId);
    return localPending.some((event) => {
      if (event.kind === 9) return event.id === targetMessageId;
      if (event.kind === 40003) {
        return event.tags.some(
          ([name, value]) => name === "e" && value === targetMessageId,
        );
      }
      if (event.kind === 5 || event.kind === 9005) {
        return event.tags.some(
          ([name, value]) => name === "e" && !!value && knownTargets.has(value),
        );
      }
      return false;
    });
  }

  async function loadPreflightState(
    record: StoredThreadTitleSyncRecord,
    preflightSignal: AbortSignal,
  ): Promise<PreflightState> {
    const targetMessageId = record.messageId;
    // Read-only peek at local unsettled outbox entries BEFORE querying relay so
    // an unreadable outbox fails closed (retrying rather than signing stale
    // text) and any known unsettled original, body edit or deletion defers
    // with zero relay reads. Also snapshot already-settled `seen` IDs so older
    // settled rows never block, while edits settling to `seen` in another window
    // during preflight force a fresh read instead of signing stale text.
    const outboxBefore = await readOutboxSnapshot(targetMessageId);
    if (hasKnownPendingRelatedOp(outboxBefore.pending, record))
      return { kind: "deferred", reason: "pending-outbox" };
    const seenIdsBefore = new Set(outboxBefore.seen.map((event) => event.id));

    const originalEvents = await transport.query(
      [{ ids: [targetMessageId], limit: 1, consistency: "strong" }],
      preflightSignal,
      `thread-title-original:${targetMessageId}`,
    );
    const original = originalEvents.find(
      (event) => event.id === targetMessageId,
    );
    if (!original) {
      const recheck = await readOutboxSnapshot(targetMessageId);
      if (hasKnownPendingRelatedOp(recheck.pending, record))
        return { kind: "deferred", reason: "pending-outbox" };
      return { kind: "refused", reason: "This message was deleted" };
    }
    if (original.kind !== 9 || threadReference(original))
      return {
        kind: "refused",
        reason: "Only a loaded top-level message can be a thread title",
      };
    if (original.pubkey !== viewer)
      return {
        kind: "refused",
        reason: "Only your own messages can be thread titles",
      };
    const channelId = original.tags.find(([name]) => name === "h")?.[1];
    if (!channelId || channelId !== record.channelId)
      return { kind: "refused", reason: "Message has no channel" };

    // Verified profile for agent-owner attestation (background priority).
    const author = messageAuthor(original, archiveAuthority);
    const profileEvents = await transport.query(
      [{ kinds: [0], authors: [author], limit: 10 }],
      preflightSignal,
      `thread-title-profile:${author}`,
    );
    let newestProfile: RelayEvent | undefined;
    for (const candidate of profileEvents) {
      if (candidate.kind === 0 && candidate.pubkey === author)
        newestProfile = newerProfile(newestProfile, candidate);
    }
    const owner =
      newestProfile && hasEventProof(newestProfile)
        ? await attestedOwner(newestProfile)
        : undefined;

    // Strong overlay and edit-removal reads (mirrors session.currentMessage).
    const scopeFilter = { limit: 500, consistency: "strong" } as const;
    const overlays = await transport.query(
      [{ kinds: [5, 9005, 40003], "#e": [original.id], ...scopeFilter }],
      preflightSignal,
      `thread-title-overlays:${original.id}`,
    );
    const edits = overlays.filter((event) => event.kind === 40003);
    const removals = edits.length
      ? await transport.query(
          [
            {
              kinds: [5, 9005],
              "#e": edits.map((event) => event.id),
              ...scopeFilter,
            },
          ],
          preflightSignal,
          `thread-title-removals:${original.id}`,
        )
      : [];

    // Re-check shared local outbox entries targeting this message or its edits:
    // defer while any ordinary edit or deletion is unsettled (including
    // retryable refused rows), and force a fresh preflight if another window
    // settled a new edit/deletion to `seen` after our relay reads missed it.
    const outboxAfter = await readOutboxSnapshot(original.id);
    const targets = new Set([original.id, ...edits.map((event) => event.id)]);
    for (const event of [...outboxAfter.pending, ...outboxAfter.seen]) {
      if (
        event.kind === 40003 &&
        event.tags.some(
          ([name, value]) => name === "e" && value === original.id,
        )
      )
        targets.add(event.id);
    }
    if (
      outboxAfter.pending.some((event) =>
        matchesOutboxTargets(event, original.id, targets),
      )
    )
      return { kind: "deferred", reason: "pending-outbox" };

    const loadedIds = new Set<string>([
      original.id,
      ...overlays.map((event) => event.id),
      ...removals.map((event) => event.id),
    ]);
    if (
      outboxAfter.seen.some(
        (event) =>
          !seenIdsBefore.has(event.id) &&
          !loadedIds.has(event.id) &&
          matchesOutboxTargets(event, original.id, targets),
      )
    )
      return { kind: "stale" };

    let maxSeenEditCreatedAt = 0;
    for (const event of [...outboxBefore.seen, ...outboxAfter.seen]) {
      if (
        event.kind === 40003 &&
        event.pubkey === viewer &&
        event.tags.some(
          ([name, value]) => name === "e" && value === original.id,
        )
      ) {
        if (event.created_at > maxSeenEditCreatedAt)
          maxSeenEditCreatedAt = event.created_at;
      }
    }

    const foldOptions = {
      signingAuthority: archiveAuthority,
      agentOwner: (pubkey: string) => (pubkey === author ? owner : undefined),
    };
    const relayEvents: EventData[] = [
      ...new Map(
        [original, ...overlays, ...removals].map((event) => [event.id, event]),
      ).values(),
    ];
    const relayRow = foldMessages(
      channelId,
      relayAuthor,
      relayEvents,
      foldOptions,
    ).find((item) => item.id === original.id);

    if (!relayRow)
      return {
        kind: "refused",
        reason: "This message was deleted",
        overlays,
      };

    const liveTitle = liveThreadTitleDecision(
      original,
      relayEvents,
      archiveAuthority,
    );

    return {
      kind: "ready",
      original,
      channelId,
      overlays,
      edits,
      relayEvents,
      relayRow,
      liveTitle,
      seenIdsBefore,
      loadedIds,
      outboxTargets: targets,
      maxSeenEditCreatedAt,
    };
  }

  /** Deterministically reconstruct a previously signed kind-40003 edit from
   * live relay state + stored `(editId, createdAt, claimed, operationId, sig)`
   * without persisting message plaintext or attachment metadata. Returns
   * `matched` only when the reconstructed NIP-01 hash and signature verify
   * against `entry.editId` and no newer relay edit already supersedes it. */
  function reconstructSignedEdit(
    record: StoredThreadTitleSyncRecord,
    entry: UncertainThreadTitleEdit,
    preflight: PreflightState,
  ):
    | { kind: "already_on_relay"; event: RelayEvent }
    | { kind: "matched"; signedEvent: RelayEvent }
    | { kind: "unverifiable" } {
    if (preflight.kind === "deferred" || preflight.kind === "stale")
      return { kind: "unverifiable" };
    const existing = preflight.overlays?.find(
      (event) =>
        event.id === entry.editId &&
        event.kind === 40003 &&
        event.pubkey === viewer &&
        event.tags.some(([n, v]) => n === "h" && v === record.channelId) &&
        event.tags.some(([n, v]) => n === "e" && v === record.messageId),
    );
    if (existing) return { kind: "already_on_relay", event: existing };
    if (preflight.kind !== "ready" || !entry.sig)
      return { kind: "unverifiable" };

    const decision = threadTitleDecision(
      preflight.original,
      preflight.relayEvents,
      entry.claimed,
      preflight.relayRow.attachmentSourceId,
    );
    if (decision.after !== undefined && entry.createdAt <= decision.after)
      return { kind: "unverifiable" };
    const candidate = {
      id: entry.editId,
      pubkey: viewer,
      created_at: entry.createdAt,
      kind: 40003,
      tags: [
        ["h", record.channelId],
        ["e", preflight.original.id],
        ...decision.tags,
        ["client-id", entry.operationId],
      ],
      content: decision.content,
      sig: entry.sig,
    };
    try {
      const verified = eventDto(candidate);
      if (verified.id === entry.editId && verified.pubkey === viewer)
        return { kind: "matched", signedEvent: verified };
    } catch {
      // Content or tags changed on the relay; candidate cannot verify.
    }
    return { kind: "unverifiable" };
  }

  async function recoverUncertainEdit(
    record: StoredThreadTitleSyncRecord,
    entry: UncertainThreadTitleEdit,
    run: ActiveRun,
    runSignal: AbortSignal,
  ) {
    const { messageId } = record;
    const currentNow = now();
    // Respect the relay's 15-minute OLD_EVENT_WINDOW: once past it, never
    // retransmit an expired signed edit; Step 1 already ran a strong readback
    // so stop automatic polling while preserving uncertainty until a new choice.
    if (isUncertainExpiredForSend(entry, currentNow)) {
      await stopUncertainRecovery(record, entry.editId, DELIVERY_UNKNOWN_ERROR);
      return;
    }

    const preflightSignal = readQuerySignal(runSignal);
    if (coordinator) {
      const gate = await coordinator.beginPreflight(
        {
          messageId,
          channelId: record.channelId,
          operationId: run.operationId,
        },
        preflightSignal,
      );
      if (!gate.ok) {
        if (gate.reason === "stale-preflight")
          scheduleStalePreflightFollowUp(messageId);
        else {
          stalePreflightRetries.delete(messageId);
          scheduleRetry(messageId);
        }
        return;
      }
      run.preflightEpoch = gate.epoch;
    }
    const preflight = await loadPreflightState(record, preflightSignal);
    if (runSignal.aborted || run.stalePreflight || preflight.kind === "stale") {
      scheduleStalePreflightFollowUp(messageId);
      return;
    }
    if (preflight.kind === "deferred") {
      stalePreflightRetries.delete(messageId);
      scheduleRetry(messageId);
      return;
    }
    const latest = await storage.get(messageId);
    if (!latest || closed || suspended) return;
    if (latest.operationId !== run.operationId) {
      pendingFollowUp.add(messageId);
      return;
    }
    if (latest.status === "confirmed") {
      emit(latest);
      retryAttempts.delete(messageId);
      return;
    }

    const reconstructed = reconstructSignedEdit(latest, entry, preflight);
    if (reconstructed.kind === "already_on_relay") {
      const confirmed = await storage.recordTransition({
        messageId,
        operationId: latest.operationId,
        status: "confirmed",
        editId: reconstructed.event.id,
        confirmedEditCreatedAt: reconstructed.event.created_at,
        removeUncertainEditIds: [reconstructed.event.id],
        clearLease: true,
        now: now(),
      });
      if (confirmed) emit(confirmed, [reconstructed.event]);
      stalePreflightRetries.delete(messageId);
      if (confirmed && needsWork(confirmed)) scheduleRetry(messageId);
      else retryAttempts.delete(messageId);
      return;
    }

    if (preflight.kind === "refused") {
      // Original message is confirmed deleted or ineligible on relay and the
      // uncertain edit did not appear in strong readback: stop polling forever
      // while preserving `unknown` + `uncertainEdits`.
      await stopUncertainRecovery(latest, entry.editId, DELIVERY_UNKNOWN_ERROR);
      return;
    }

    if (reconstructed.kind === "matched") {
      if (coordinator) {
        const pubGate = await coordinator.authorizePublish(
          {
            messageId,
            channelId: latest.channelId,
            operationId: latest.operationId,
            createdAt: reconstructed.signedEvent.created_at,
            preflightEpoch: run.preflightEpoch ?? 0,
            event: reconstructed.signedEvent,
          },
          preflightSignal,
        );
        if (!pubGate.ok) {
          if (pubGate.reason === "stale-preflight")
            scheduleStalePreflightFollowUp(messageId);
          else {
            stalePreflightRetries.delete(messageId);
            scheduleRetry(messageId);
          }
          return;
        }
      }
      if (runSignal.aborted || run.stalePreflight) {
        scheduleStalePreflightFollowUp(messageId);
        return;
      }
      const previousLastAttemptAt =
        entry.lastAttemptAt ?? entry.recordedAt ?? 0;
      const attemptNow = now();
      const attemptLeaseExpiresAt = attemptNow + multiWindowLeaseMs;
      let publishRecord = latest;
      if (storage.updateUncertainEdit) {
        const leased = await storage.updateUncertainEdit({
          messageId,
          editId: entry.editId,
          expectedOperationId: latest.operationId,
          requireActiveUncertain: true,
          lastAttemptAt: attemptNow,
          leaseOwner: senderId,
          leaseExpiresAt: attemptLeaseExpiresAt,
          now: attemptNow,
        });
        if (!leased || closed) return;
        if (leased.operationId !== latest.operationId) {
          pendingFollowUp.add(messageId);
          return;
        }
        if (leased.status !== "pending" && leased.status !== "unknown") {
          emit(leased);
          retryAttempts.delete(messageId);
          return;
        }
        const activeEntry = leased.uncertainEdits?.find(
          (item) => item.editId === entry.editId && !item.recoveryStopped,
        );
        if (!activeEntry) {
          emit(leased);
          if (needsWork(leased)) scheduleRetry(messageId);
          else retryAttempts.delete(messageId);
          return;
        }
        if (leased.leaseOwner !== senderId) {
          if (
            leased.leaseOwner !== undefined &&
            leased.leaseExpiresAt !== undefined &&
            leased.leaseExpiresAt > now()
          ) {
            scheduleDelayedCheck(messageId, leased.leaseExpiresAt - now());
          }
          return;
        }
        publishRecord = leased;
      }
      const handoff = await checkLastHandoffBeforePublish({
        run,
        runSignal,
        preflightSignal,
        messageId,
        channelId: latest.channelId,
        operationId: latest.operationId,
        signedEvent: reconstructed.signedEvent,
        originalId: preflight.original.id,
        outboxTargets: preflight.outboxTargets,
        seenIdsBefore: preflight.seenIdsBefore,
        loadedIds: preflight.loadedIds,
      });
      if (handoff !== "ok") {
        // Release only our lease and restore lastAttemptAt without removing the
        // uncertain edit (its earlier send may still land on the relay).
        if (storage.updateUncertainEdit) {
          try {
            await storage.updateUncertainEdit({
              messageId,
              editId: entry.editId,
              expectedOperationId: latest.operationId,
              expectedLeaseOwner: senderId,
              expectedLeaseExpiresAt: attemptLeaseExpiresAt,
              lastAttemptAt: previousLastAttemptAt,
              clearLease: true,
              clearLeaseOwner: senderId,
              now: now(),
            });
          } catch {
            // Lease expires naturally; keep uncertain tracking intact.
          }
        }
        if (handoff === "stopped") return;
        if (handoff === "stale-preflight") {
          scheduleStalePreflightFollowUp(messageId);
        } else {
          stalePreflightRetries.delete(messageId);
          scheduleRetry(messageId);
        }
        return;
      }
      stalePreflightRetries.delete(messageId);
      // Pass "unknown" because this editId was already persisted before a
      // crash or uncertain wire result; even an offline PublishNotSent must
      // keep the edit tracked in uncertainEdits rather than minting a new ID.
      await publishSignedEvent(
        publishRecord,
        reconstructed.signedEvent,
        run,
        "unknown",
      );
      return;
    }

    // Unverifiable earlier send (message content/tags changed or no valid
    // signature): bound readback retries rather than polling forever, while
    // preserving uncertainty and never minting a duplicate edit ID.
    const checkNow = now();
    const startedAt = entry.recoveryStartedAt ?? checkNow;
    const nextChecks = (entry.recoveryChecks ?? 0) + 1;
    const exhausted =
      nextChecks >= UNVERIFIABLE_MAX_CHECKS ||
      checkNow - startedAt >= UNVERIFIABLE_MAX_AGE_MS;
    if (storage.updateUncertainEdit) {
      await storage.updateUncertainEdit({
        messageId,
        editId: entry.editId,
        expectedOperationId: latest.operationId,
        recoveryChecks: nextChecks,
        recoveryStartedAt: startedAt,
        ...(exhausted ? { recoveryStopped: true as const } : {}),
        clearLease: true,
        clearLeaseOwner: senderId,
        now: checkNow,
      });
    }
    await preserveUnknown(
      latest,
      entry.editId,
      WAITING_PRIOR_EDIT_ERROR,
      !exhausted,
    );
  }

  async function processMessage(messageId: string) {
    if (closed || suspended) return;
    const initial = await storage.get(messageId);
    if (!initial || !needsWork(initial) || closed || suspended) return;
    if (!(await ensureEpochValid(initial))) {
      clearRetry(messageId);
      retryAttempts.delete(messageId);
      return;
    }
    if (closed || suspended) return;
    let record = initial;

    // Wait for roster before refusing on missing channel write access.
    if (!writableChannels.has(record.channelId)) {
      if (!rosterReady) return;
      if (record.status === "pending") {
        const crashedCurrent = record.uncertainEdits?.find(
          (entry) => entry.operationId === record.operationId,
        );
        if (crashedCurrent) {
          // Earlier pre-publish may have hit the wire before crash; keep it
          // uncertain rather than erasing ambiguity on write-access loss.
          await preserveUnknown(
            record,
            crashedCurrent.editId,
            WAITING_PRIOR_EDIT_ERROR,
            false,
          );
          return;
        }
        const refused = await storage.recordTransition({
          messageId,
          operationId: record.operationId,
          status: "refused",
          clearEditId: true,
          clearLease: true,
          error: "You no longer have write access to this channel",
          now: now(),
        });
        if (refused) emit(refused);
      }
      return;
    }

    const controller = new AbortController();
    const run: ActiveRun = {
      operationId: record.operationId,
      channelId: record.channelId,
      controller,
      publishing: false,
    };
    activeRuns.set(messageId, run);
    const runSignal = AbortSignal.any([lifetime.signal, controller.signal]);

    try {
      // Multi-window lease guard (when Web Locks is unavailable): if another
      // window holds a live publish lease for this exact pending/unknown edit,
      // wait for its lease window before taking over crash recovery.
      if (
        (record.status === "pending" || record.status === "unknown") &&
        record.editId &&
        record.leaseOwner &&
        record.leaseOwner !== senderId &&
        record.leaseExpiresAt !== undefined &&
        record.leaseExpiresAt > now()
      ) {
        scheduleDelayedCheck(messageId, record.leaseExpiresAt - now());
        return;
      }

      // Step 1: Independent recovery of any uncertain prior edits, even if a
      // newer choice superseded their operationId.
      if (record.uncertainEdits?.length) {
        const reconciled = await reconcileUncertain(record, runSignal);
        record = reconciled.record;
      }

      // Reload fresh record in case a newer local choice arrived during recovery.
      const freshAfterRecovery = await storage.get(messageId);
      if (!freshAfterRecovery || closed) return;
      record = freshAfterRecovery;
      if (record.operationId !== run.operationId) {
        pendingFollowUp.add(messageId);
        return;
      }

      // Crash-before-send recovery: if pre-publish persisted an editId for this
      // exact pending operationId and strong relay readback confirmed it absent,
      // reconstruct the identical signed edit from live relay state (zero stored
      // plaintext) and publish it idempotently, or keep it uncertain if content
      // changed or aged out.
      if (freshAfterRecovery.status === "pending") {
        const crashedPrePublish = freshAfterRecovery.uncertainEdits?.find(
          (entry) => entry.operationId === freshAfterRecovery.operationId,
        );
        if (crashedPrePublish) {
          if (crashedPrePublish.recoveryStopped) {
            await preserveUnknown(
              freshAfterRecovery,
              crashedPrePublish.editId,
              DELIVERY_UNKNOWN_ERROR,
              false,
            );
            return;
          }
          await recoverUncertainEdit(
            freshAfterRecovery,
            crashedPrePublish,
            run,
            runSignal,
          );
          return;
        }
      }

      if (freshAfterRecovery.status === "unknown") {
        const currentUncertain = freshAfterRecovery.uncertainEdits?.find(
          (entry) =>
            (freshAfterRecovery.editId &&
              entry.editId === freshAfterRecovery.editId) ||
            entry.operationId === freshAfterRecovery.operationId,
        );
        if (!currentUncertain || currentUncertain.recoveryStopped) {
          if (needsWork(freshAfterRecovery)) scheduleRetry(messageId);
          else retryAttempts.delete(messageId);
          return;
        }
        const currentNow = now();
        if (isUncertainExpiredForSend(currentUncertain, currentNow)) {
          await stopUncertainRecovery(
            freshAfterRecovery,
            currentUncertain.editId,
            DELIVERY_UNKNOWN_ERROR,
          );
          return;
        }
        const recordedAt =
          currentUncertain.recordedAt ?? currentUncertain.createdAt * 1000;
        if (
          currentUncertain.sig &&
          currentNow - recordedAt >= unknownRetransmitDelayMs
        ) {
          await recoverUncertainEdit(
            freshAfterRecovery,
            currentUncertain,
            run,
            runSignal,
          );
          return;
        }
        // Still absent on relay within grace window (or no recoverable sig):
        // never publish a duplicate; schedule readback.
        scheduleRetry(messageId);
        return;
      }

      if (record.status !== "pending") {
        // Confirmed/refused, but if an older uncertain edit is still unresolved
        // and actively polling, keep bounded independent recovery alive.
        if (needsWork(record)) scheduleRetry(messageId);
        else retryAttempts.delete(messageId);
        return;
      }

      // Step 2: Authoritative background preflight (survives reload even when
      // the channel was never opened in this window).
      const preflightSignal = readQuerySignal(runSignal);
      if (coordinator) {
        const gate = await coordinator.beginPreflight(
          {
            messageId,
            channelId: record.channelId,
            operationId: record.operationId,
          },
          preflightSignal,
        );
        if (!gate.ok) {
          if (gate.reason === "stale-preflight")
            scheduleStalePreflightFollowUp(messageId);
          else {
            stalePreflightRetries.delete(messageId);
            scheduleRetry(messageId);
          }
          return;
        }
        run.preflightEpoch = gate.epoch;
      }
      const editFloorBefore = await storage.readEditFloor?.(messageId);
      const bodyEditRevisionBefore = editFloorBefore?.bodyEditRevision ?? 0;
      const preflight = await loadPreflightState(record, preflightSignal);
      if (
        runSignal.aborted ||
        run.stalePreflight ||
        preflight.kind === "stale"
      ) {
        scheduleStalePreflightFollowUp(messageId);
        return;
      }
      if (preflight.kind === "deferred") {
        stalePreflightRetries.delete(messageId);
        scheduleRetry(messageId);
        return;
      }
      if (preflight.kind === "refused") {
        await refuse(record, preflight.reason);
        return;
      }
      const {
        original,
        channelId,
        overlays,
        edits,
        relayEvents,
        relayRow,
        liveTitle,
        seenIdsBefore,
        loadedIds,
        outboxTargets,
        maxSeenEditCreatedAt,
      } = preflight;
      deniedReadAttempts.delete(messageId);

      // Prune uncertain edits that appeared in overlays OR are strictly
      // superseded by a live relay title decision.
      if (record.uncertainEdits?.length) {
        const seenOwnById = new Map<string, RelayEvent>();
        for (const e of overlays) {
          if (e.kind === 40003 && e.pubkey === viewer) seenOwnById.set(e.id, e);
        }
        const pruneIds = record.uncertainEdits
          .filter(
            (u) =>
              seenOwnById.has(u.editId) ||
              (liveTitle !== undefined && liveTitle.createdAt > u.createdAt),
          )
          .map((u) => u.editId);
        if (pruneIds.length) {
          let confirmedEditCreatedAt: number | undefined;
          for (const id of pruneIds) {
            const ev = seenOwnById.get(id);
            if (
              ev &&
              (confirmedEditCreatedAt === undefined ||
                ev.created_at > confirmedEditCreatedAt)
            ) {
              confirmedEditCreatedAt = ev.created_at;
            }
          }
          const pruned = await storage.pruneUncertainEdits({
            messageId,
            editIds: pruneIds,
            ...(confirmedEditCreatedAt !== undefined
              ? { confirmedEditCreatedAt }
              : {}),
            now: now(),
          });
          if (pruned) record = pruned;
        }
      }

      if (
        relayRow.editId &&
        relayEvents.find((event) => event.id === relayRow.editId)?.pubkey !==
          original.pubkey
      ) {
        await refuse(record, "This message shows an edit by someone else");
        return;
      }
      if (record.claimed && !canClaimThreadTitle(relayRow)) {
        await refuse(record, "This message can’t be shown as a thread title");
        return;
      }
      if (!record.claimed && relayRow.messageData) {
        await refuse(
          record,
          "This message’s structured data can’t be kept in an edit",
        );
        return;
      }

      // Re-check local storage before signing: if superseded by Undo/re-choice, abort!
      const beforeSign = await storage.get(messageId);
      if (!beforeSign || beforeSign.operationId !== record.operationId) {
        pendingFollowUp.add(messageId);
        return;
      }
      record = beforeSign;
      const editFloorBeforeSign = await storage.readEditFloor?.(messageId);

      const decision = threadTitleDecision(
        original,
        relayEvents,
        record.claimed,
        relayRow.attachmentSourceId,
      );
      const desiredClaimed = record.claimed;
      const currentNow = now();
      const uncertainEdits = record.uncertainEdits ?? [];
      const liveTitleAfter = liveTitle?.createdAt;

      // Cross-session / legacy setThreadTitle write-ordering protection: if a
      // newer author title decision (including a same-second local successor
      // recorded via supersededByEditIds or edit-floor decisionSeq, or an
      // external title edit committed after this choice was saved) disagrees
      // with this choice, refuse instead of overwriting the newer decision.
      const choiceSavedAt = record.choiceSavedAt ?? record.updatedAt;
      const knownOwnEditIds = record.knownOwnEditIds ?? [];
      const supersededByEditIds = record.supersededByEditIds ?? [];
      const recordDecisionSeq = record.decisionSeq ?? 0;
      const isLocalSuccessorTitle =
        liveTitle !== undefined &&
        liveTitle.editId !== record.editId &&
        !uncertainEdits.some((u) => u.editId === liveTitle.editId) &&
        (supersededByEditIds.includes(liveTitle.editId) ||
          (editFloorBeforeSign?.titleDecisions?.some(
            (entry) =>
              entry.editId === liveTitle.editId &&
              entry.seq > recordDecisionSeq,
          ) ??
            false));
      const isExternalNewerTitle =
        liveTitle !== undefined &&
        liveTitle.editId !== record.editId &&
        !uncertainEdits.some((u) => u.editId === liveTitle.editId) &&
        !knownOwnEditIds.includes(liveTitle.editId) &&
        liveTitle.createdAt > Math.floor(choiceSavedAt / 1000) &&
        (record.baseLiveTitleAfter === undefined ||
          liveTitle.createdAt > record.baseLiveTitleAfter);
      if (
        (isLocalSuccessorTitle || isExternalNewerTitle) &&
        liveTitle.claimed !== desiredClaimed
      ) {
        await refuse(record, SUPERSEDED_BY_NEWER_TITLE_ERROR);
        return;
      }

      // Compare opposite uncertain edits against the latest live TITLE decision
      // (liveTitleAfter), NOT `decision.after` (which also advances on ordinary
      // untagged body edits that leave `threadTitleSource` unchanged).
      const hasOppositeUncertain = uncertainEdits.some(
        (entry) =>
          entry.claimed !== desiredClaimed &&
          isOrderingConstraintActive(entry, currentNow, liveTitleAfter) &&
          (liveTitleAfter === undefined || entry.createdAt >= liveTitleAfter),
      );
      // Only reuse a same-claim uncertain edit when it is still recoverable
      // (not stopped/expired) AND strictly outranks both all observed edits
      // (body and title) and every active opposite uncertain edit.
      const maxOppositeUncertainCreatedAt = uncertainEdits.reduce(
        (max, entry) =>
          entry.claimed !== desiredClaimed &&
          isOrderingConstraintActive(entry, currentNow, liveTitleAfter)
            ? Math.max(max, entry.createdAt)
            : max,
        0,
      );
      const sameUncertain = uncertainEdits
        .filter(
          (entry) =>
            entry.claimed === desiredClaimed &&
            !entry.recoveryStopped &&
            !isUncertainExpiredForSend(entry, currentNow) &&
            (decision.after === undefined ||
              entry.createdAt > decision.after) &&
            entry.createdAt > maxOppositeUncertainCreatedAt,
        )
        .sort((a, b) => b.createdAt - a.createdAt)[0];

      // No-op confirmation: authoritative relay state already matches desired
      // claim AND no unresolved opposite uncertain edit could land later to
      // flip it back.
      if (
        Boolean(relayRow.threadTitle) === record.claimed &&
        !hasOppositeUncertain
      ) {
        const confirmingEdit = relayRow.editId
          ? edits.find(
              (event) =>
                event.id === relayRow.editId && event.pubkey === viewer,
            )
          : undefined;
        const confirmedEditCreatedAt =
          confirmingEdit?.created_at ?? liveTitle?.createdAt;
        const confirmed = await storage.recordTransition({
          messageId,
          operationId: record.operationId,
          status: "confirmed",
          ...(relayRow.editId ? { editId: relayRow.editId } : {}),
          ...(confirmedEditCreatedAt !== undefined
            ? { confirmedEditCreatedAt }
            : {}),
          clearLease: true,
          now: now(),
        });
        if (confirmed)
          emit(confirmed, confirmingEdit ? [confirmingEdit] : undefined);
        if (confirmed && needsWork(confirmed)) scheduleRetry(messageId);
        else retryAttempts.delete(messageId);
        return;
      }

      // Never duplicate an already-dispatched uncertain edit that could still
      // win on the relay with the same claim.
      if (sameUncertain) {
        await preserveUnknown(
          record,
          sameUncertain.editId,
          WAITING_PRIOR_EDIT_ERROR,
        );
        return;
      }

      if (!decision.content.trim()) {
        await refuse(record, "Message is empty");
        return;
      }

      // Strictly after all observed edits AND all unresolved uncertain edits so
      // a late-arriving prior uncertain edit can never roll back this choice.
      const maxUncertainCreatedAt = uncertainEdits.reduce(
        (max, entry) => Math.max(max, entry.createdAt),
        0,
      );
      const floor = Math.max(
        decision.after ?? 0,
        maxUncertainCreatedAt,
        record.confirmedEditCreatedAt ?? 0,
        maxSeenEditCreatedAt,
      );
      const nowSeconds = Math.floor(now() / 1000);
      const minCreatedAt =
        floor > 0 ? Math.max(nowSeconds, floor + 1) : nowSeconds;

      const templateTags = [
        ["h", channelId],
        ["e", original.id],
        ...decision.tags,
        ["client-id", record.operationId],
      ];

      // Pre-sign validation against broker/native size limits (32 KiB content /
      // 64 KiB frame) BEFORE allocating a shared edit timestamp so permanently
      // unsignable edits settle as `refused` without advancing the floor.
      validateThreadTitleEditTemplate({
        kind: 40003,
        content: decision.content,
        tags: templateTags,
      });

      let created_at = minCreatedAt;
      if (storage.allocateEditTimestamp) {
        const allocated = await storage.allocateEditTimestamp({
          messageId,
          minCreatedAt,
          now: now(),
          source: "title",
          expectedBodyEditRevision: bodyEditRevisionBefore,
          ...(partitionEpoch !== undefined ? { partitionEpoch } : {}),
        });
        if (closed || suspended) return;
        if (runSignal.aborted || run.stalePreflight) {
          scheduleStalePreflightFollowUp(messageId);
          return;
        }
        if (!allocated.allocated) {
          if (allocated.reason === "body-edit-raced") {
            scheduleStalePreflightFollowUp(messageId);
          } else {
            stalePreflightRetries.delete(messageId);
            scheduleRetry(messageId);
          }
          return;
        }
        created_at = allocated.createdAt;
      }

      const template: EventTemplate = {
        kind: 40003,
        created_at,
        content: decision.content,
        tags: templateTags,
      };

      if (coordinator) {
        const resGate = await coordinator.reserveEdit(
          {
            messageId,
            channelId,
            operationId: record.operationId,
            createdAt: created_at,
            preflightEpoch: run.preflightEpoch ?? 0,
            event: template,
          },
          preflightSignal,
        );
        if (!resGate.ok) {
          if (resGate.reason === "stale-preflight")
            scheduleStalePreflightFollowUp(messageId);
          else {
            stalePreflightRetries.delete(messageId);
            scheduleRetry(messageId);
          }
          return;
        }
      }

      const signedEvent = await transport.sign(template, preflightSignal);
      if (closed || suspended) return;

      if (coordinator) {
        const pubGate = await coordinator.authorizePublish(
          {
            messageId,
            channelId,
            operationId: record.operationId,
            createdAt: signedEvent.created_at,
            preflightEpoch: run.preflightEpoch ?? 0,
            event: signedEvent,
          },
          preflightSignal,
        );
        if (!pubGate.ok) {
          if (pubGate.reason === "stale-preflight")
            scheduleStalePreflightFollowUp(messageId);
          else {
            stalePreflightRetries.delete(messageId);
            scheduleRetry(messageId);
          }
          return;
        }
      }

      // Final shared-outbox recheck right before pre-publish commit so a peer
      // window edit/deletion that entered or settled to `seen` while signing
      // never gets overwritten even without BroadcastChannel or a retained root.
      const preOutboxStatus = await checkPreWireOutbox(
        original.id,
        outboxTargets,
        seenIdsBefore,
        loadedIds,
      );
      if (preOutboxStatus === "pending-outbox") {
        stalePreflightRetries.delete(messageId);
        scheduleRetry(messageId);
        return;
      }
      if (
        preOutboxStatus === "stale-preflight" ||
        runSignal.aborted ||
        run.stalePreflight
      ) {
        scheduleStalePreflightFollowUp(messageId);
        return;
      }

      // Atomic CAS commit BEFORE wire publish so reload/crash never duplicates
      // and any Undo saved during preflight/signing aborts publication cleanly.
      // Store only bound IDs and sig (never message text or attachment tags).
      const preNow = now();
      const preLeaseExpiresAt = preNow + multiWindowLeaseMs;
      const pre = await storage.recordPrePublish({
        messageId,
        operationId: record.operationId,
        editId: signedEvent.id,
        createdAt: signedEvent.created_at,
        claimed: record.claimed,
        sig: signedEvent.sig,
        leaseOwner: senderId,
        leaseExpiresAt: preLeaseExpiresAt,
        expectedBodyEditRevision: bodyEditRevisionBefore,
        now: preNow,
      });
      if (pre.superseded) {
        if (pre.bodyEditRaced) {
          scheduleStalePreflightFollowUp(messageId);
        } else if (pre.alreadyClaimed) {
          scheduleRetry(messageId);
        } else {
          pendingFollowUp.add(messageId);
        }
        return;
      }

      const handoff = await checkLastHandoffBeforePublish({
        run,
        runSignal,
        preflightSignal,
        messageId,
        channelId,
        operationId: record.operationId,
        signedEvent,
        originalId: original.id,
        outboxTargets,
        seenIdsBefore,
        loadedIds,
      });
      if (handoff !== "ok") {
        // Reconcile the proven-unsent reservation via CAS without discarding
        // any prior uncertain edits or clobbering another window's takeover.
        try {
          const reconciled = await storage.recordTransition({
            messageId,
            operationId: record.operationId,
            status: "pending",
            clearEditId: true,
            removeUncertainEditIds: [signedEvent.id],
            expectedEditId: signedEvent.id,
            expectedLeaseOwner: senderId,
            expectedLeaseExpiresAt: preLeaseExpiresAt,
            expectedUncertainLastAttemptAt: preNow,
            provenUnsentBefore: true,
            clearLease: true,
            clearLeaseOwner: senderId,
            now: now(),
          });
          if (reconciled) emit(reconciled);
        } catch {
          // Keep the reservation conservative; retry/readback reconciles it.
        }
        if (handoff === "stopped") return;
        if (handoff === "stale-preflight") {
          scheduleStalePreflightFollowUp(messageId);
        } else {
          stalePreflightRetries.delete(messageId);
          scheduleRetry(messageId);
        }
        return;
      }

      stalePreflightRetries.delete(messageId);
      await publishSignedEvent(pre.record, signedEvent, run, "pending");
    } catch (error) {
      if (closed) return;
      // Cleanly aborted by page navigation suspension: do not schedule retries
      // or downgrade record status while the page is unloading.
      if (suspendController.signal.aborted || suspended) return;
      // Superseded, revoked, or stale-preflight abort: follow-up will run the
      // newer choice, re-preflight fresh relay text, or refuse.
      if (controller.signal.aborted) {
        if (run.stalePreflight) {
          scheduleStalePreflightFollowUp(messageId);
        } else {
          pendingFollowUp.add(messageId);
        }
        return;
      }
      // `PublishNotSent` extends `PublishRejected`: check it FIRST so a paused
      // pre-sign / pre-send write (e.g., Clear Cache in progress) retries
      // instead of permanently refusing the saved choice.
      if (error instanceof PublishNotSent || transport.isNotSent?.(error)) {
        scheduleRetry(messageId, retryAfterMsOf(error));
        return;
      }
      if (error instanceof PublishRejected) {
        const currentUncertain = record.uncertainEdits?.find(
          (entry) =>
            entry.operationId === record.operationId ||
            (record.editId && entry.editId === record.editId),
        );
        if (record.status === "unknown" || currentUncertain) {
          const targetId = currentUncertain?.editId ?? record.editId;
          if (targetId) {
            await stopUncertainRecovery(
              record,
              targetId,
              WAITING_PRIOR_EDIT_ERROR,
            );
          } else {
            await preserveUnknown(
              record,
              undefined,
              WAITING_PRIOR_EDIT_ERROR,
              false,
            );
          }
          return;
        }
        await refuse(record, safeRefusalError(error));
        return;
      }
      // Denied preflight reads (401/403): bound retries so an unrecoverable
      // permission error doesn't poll forever; access/reconnect wakes resume it.
      if (error instanceof ReadError && error.kind === "denied") {
        const deniedCount = (deniedReadAttempts.get(messageId) ?? 0) + 1;
        deniedReadAttempts.set(messageId, deniedCount);
        if (deniedCount >= DENIED_READ_MAX_ATTEMPTS) return;
      }
      // Transient preflight failure: keep pending/unknown and schedule backoff
      // honoring any server-supplied Retry-After delay.
      scheduleRetry(messageId, retryAfterMsOf(error));
    } finally {
      coordinator?.releaseEdit({ messageId, operationId: run.operationId });
      if (activeRuns.get(messageId) === run) activeRuns.delete(messageId);
    }
  }

  async function refuse(record: StoredThreadTitleSyncRecord, error: string) {
    const refused = await storage.recordTransition({
      messageId: record.messageId,
      operationId: record.operationId,
      status: "refused",
      clearEditId: true,
      clearLease: true,
      error,
      now: now(),
    });
    if (refused) emit(refused);
    if (refused && needsWork(refused)) scheduleRetry(record.messageId);
    else retryAttempts.delete(record.messageId);
  }

  function enqueueSync(messageId: string, prioritize = false) {
    if (closed || suspended) return;
    if (!syncQueued.has(messageId)) {
      syncQueued.add(messageId);
      if (prioritize) syncQueue.unshift(messageId);
      else syncQueue.push(messageId);
    }
    drainSyncQueue();
  }

  function drainSyncQueue() {
    while (
      !closed &&
      !suspended &&
      activeSyncCount < maxConcurrentSyncs &&
      syncQueue.length
    ) {
      const nextId = syncQueue.shift();
      if (!nextId) break;
      syncQueued.delete(nextId);
      activeSyncCount++;
      void syncMessage(nextId).finally(() => {
        activeSyncCount--;
        drainSyncQueue();
      });
    }
  }

  async function syncMessage(messageId: string) {
    if (closed || suspended) return;
    if (inFlightSyncs.has(messageId)) {
      const existing = activeRuns.get(messageId);
      if (existing) {
        try {
          const latest = await storage.get(messageId);
          if (latest && latest.operationId !== existing.operationId) {
            if (!existing.publishing) existing.controller.abort();
            pendingFollowUp.add(messageId);
          }
        } catch {
          pendingFollowUp.add(messageId);
        }
      }
      return;
    }
    inFlightSyncs.add(messageId);
    try {
      clearRetry(messageId);
      let current: StoredThreadTitleSyncRecord | undefined;
      try {
        current = await storage.get(messageId);
      } catch {
        // Transient storage read failure: schedule retry so durable work is
        // never stranded without a reconnect or another save.
        scheduleRetry(messageId);
        return;
      }
      if (!current) return;
      if (!needsWork(current)) {
        emit(current, undefined, false);
        return;
      }

      // If an active preflight is running for an OLDER operationId, cancel it
      // immediately so the newer Undo/choice does not wait on a stalled query.
      // A duplicate wake for the same operationId is a no-op so retries keep
      // their backoff instead of immediately looping.
      const existing = activeRuns.get(messageId);
      if (existing) {
        if (existing.operationId !== current.operationId) {
          if (!existing.publishing) existing.controller.abort();
          pendingFollowUp.add(messageId);
        }
        return;
      }

      let acquired: { acquired: false } | { acquired: true; value: unknown };
      try {
        acquired = await lock(
          `buzz-thread-title-sync-run:${scope}:${messageId}`,
          () => processMessage(messageId),
        );
      } catch {
        scheduleRetry(messageId);
        return;
      }
      if (!acquired.acquired) {
        // Another window owns relay I/O for this message; recheck after a delay
        // in case that window closes before finishing.
        scheduleRetry(messageId);
        return;
      }
    } finally {
      inFlightSyncs.delete(messageId);
      if (!closed && !suspended && pendingFollowUp.delete(messageId)) {
        enqueueSync(messageId, true);
      }
    }
  }

  async function wake(messageId?: string) {
    if (closed || suspended) return;
    if (messageId) {
      retryAttempts.delete(messageId);
      deniedReadAttempts.delete(messageId);
      clearRetry(messageId);
      // Immediately cancel any stale non-publishing preflight before waiting
      // on the concurrency queue so Undo never sits behind slow peers.
      if (inFlightSyncs.has(messageId)) {
        const existing = activeRuns.get(messageId);
        if (!existing) {
          pendingFollowUp.add(messageId);
          return;
        }
        if (!existing.publishing) {
          try {
            const latest = await storage.get(messageId);
            if (latest && latest.operationId !== existing.operationId) {
              existing.controller.abort();
              pendingFollowUp.add(messageId);
              return;
            }
          } catch {
            scheduleRetry(messageId);
            return;
          }
        }
      }
      enqueueSync(messageId, true);
      return;
    }
    clearWakeRetry();
    let all: readonly StoredThreadTitleSyncRecord[];
    try {
      if (enforcePartitionEpoch) {
        if (validateEpoch) {
          partitionEpoch = await validateEpoch(lifetime.signal);
        } else {
          await storage.purgeInvalidEpoch?.(
            partitionEpoch
              ? { status: "present", epoch: partitionEpoch }
              : { status: "absent", purged: false },
          );
        }
      }
      all = await storage.loadAll();
      wakeRetryAttempt = 0;
    } catch {
      scheduleWakeRetry();
      return;
    }
    if (closed || suspended) return;
    for (const record of all) {
      if (!needsWork(record)) {
        emit(record, undefined, false);
        continue;
      }
      deniedReadAttempts.delete(record.messageId);
      // On bulk reconnect wake, clear pending backoff timers and queue work
      // through the bounded concurrency pool without resetting retryAttempts
      // on records that are already mid-backoff.
      clearRetry(record.messageId);
      enqueueSync(record.messageId);
    }
  }

  if (broadcaster) {
    broadcaster.onmessage = (event) => {
      if (closed) return;
      const data = event.data as ThreadTitleSyncBroadcastMessage | undefined;
      if (data?.type !== "record" || data.scope !== scope) return;
      if (data.senderId && data.senderId === senderId) return;
      const messageId = data.record.messageId;
      if (data.source === "local-choice") {
        const running = activeRuns.get(messageId);
        if (
          running &&
          running.operationId !== data.record.operationId &&
          !running.publishing
        ) {
          running.controller.abort();
        }
        void wake(messageId);
        return;
      }
      // Sync transitions from another window never trigger an immediate retry
      // loop; if the other window settled the record, stop redundant backoff.
      if (
        data.record.status === "confirmed" ||
        data.record.status === "refused"
      ) {
        void storage
          .get(messageId)
          .then((stored) => {
            if (!closed && (!stored || !needsWork(stored))) {
              clearRetry(messageId);
              retryAttempts.delete(messageId);
            }
          })
          .catch(() => {});
      }
    };
  }

  return {
    setPartitionEpoch(nextEpoch: string | undefined) {
      partitionEpoch = nextEpoch;
    },
    setSuspended(nextSuspended: boolean) {
      if (closed || suspended === nextSuspended) return;
      suspended = nextSuspended;
      if (suspended) {
        suspendController.abort();
        clearWakeRetry();
        syncQueue.length = 0;
        syncQueued.clear();
        for (const timer of retryTimers.values()) clearTimeout(timer);
        retryTimers.clear();
        for (const run of activeRuns.values()) {
          if (!run.publishing) run.controller.abort();
        }
        pendingFollowUp.clear();
      } else {
        if (suspendController.signal.aborted)
          suspendController = new AbortController();
        void wake();
      }
    },
    onOutboxActivity(messageId: string, epoch: number) {
      if (closed) return;
      const run = activeRuns.get(messageId);
      if (
        run &&
        !run.publishing &&
        run.preflightEpoch !== undefined &&
        epoch > run.preflightEpoch
      ) {
        run.stalePreflight = true;
        run.controller.abort();
      }
    },
    setAccess(channels: readonly string[], ready: boolean) {
      const nextWritable = new Set(channels);
      const added = new Set<string>();
      const removed = new Set<string>();
      for (const id of nextWritable) {
        if (!writableChannels.has(id)) added.add(id);
      }
      for (const id of writableChannels) {
        if (!nextWritable.has(id)) removed.add(id);
      }
      const rosterBecameReady = !rosterReady && ready;
      writableChannels = nextWritable;
      rosterReady = ready;
      if (closed) return;

      // Immediately cancel any active non-publishing preflight whose channel
      // just lost write access.
      if (removed.size) {
        for (const [messageId, run] of activeRuns) {
          if (removed.has(run.channelId) && !run.publishing) {
            run.controller.abort();
            pendingFollowUp.add(messageId);
          }
        }
      }

      // Only wake records affected by an actual access change; unrelated
      // channel-list ticks must not reset retry backoff or re-query unknown work.
      if (!added.size && !rosterBecameReady && !(removed.size && ready)) return;
      void storage
        .loadAll()
        .then((all) => {
          if (closed) return;
          for (const record of all) {
            if (!needsWork(record)) continue;
            if (added.has(record.channelId)) {
              retryAttempts.delete(record.messageId);
              deniedReadAttempts.delete(record.messageId);
              clearRetry(record.messageId);
              enqueueSync(record.messageId);
            } else if (
              rosterBecameReady &&
              (writableChannels.has(record.channelId) ||
                record.status === "pending")
            ) {
              if (!retryTimers.has(record.messageId))
                enqueueSync(record.messageId);
            } else if (
              ready &&
              removed.has(record.channelId) &&
              record.status === "pending"
            ) {
              enqueueSync(record.messageId);
            }
          }
        })
        .catch(() => {
          scheduleWakeRetry();
        });
    },
    wake,
    dispose() {
      closed = true;
      lifetime.abort();
      suspendController.abort();
      clearWakeRetry();
      syncQueue.length = 0;
      syncQueued.clear();
      for (const run of activeRuns.values()) run.controller.abort();
      activeRuns.clear();
      pendingFollowUp.clear();
      stalePreflightRetries.clear();
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      retryAttempts.clear();
      deniedReadAttempts.clear();
      try {
        broadcaster?.close();
      } catch {}
    },
  };
}

/** In-process worker adapter for unit tests where Web `Worker` is unavailable,
 * speaking the exact same `WorkerInMessage` / `WorkerOutMessage` protocol as
 * `thread-title-sync.worker.ts`. */
export function createInProcessThreadTitleSyncWorker(options: {
  storage: ThreadTitleSyncStorage;
  createBroadcaster?: (() => ThreadTitleSyncBroadcaster) | undefined;
  lock?: ThreadTitleSyncLock | undefined;
  now?: (() => number) | undefined;
  retryDelaysMs?: readonly number[] | undefined;
  unknownRetransmitDelayMs?: number | undefined;
  multiWindowLeaseMs?: number | undefined;
  maxConcurrentSyncs?: number | undefined;
}): ThreadTitleSyncWorkerPort {
  let onmessage: ((event: { data: unknown }) => void) | null = null;
  let onerror: ((event: unknown) => void) | null = null;
  let onmessageerror: ((event: unknown) => void) | null = null;
  let engine: ReturnType<typeof createThreadTitleSyncEngine> | undefined;
  let disposed = false;
  let rpcSerial = 0;
  const pendingRpc = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >();

  const emitToHost = (message: WorkerOutMessage) => {
    if (disposed) return;
    queueMicrotask(() => {
      if (!disposed) onmessage?.({ data: message });
    });
  };

  function rpc<T>(
    op:
      | "http"
      | "sign"
      | "verify-signatures"
      | "authorize-write"
      | "validate-epoch"
      | "begin-preflight"
      | "reserve-edit"
      | "authorize-publish",
    payload: unknown,
    signal: AbortSignal,
  ): Promise<T> {
    if (disposed || signal.aborted)
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    const id = `rpc-${++rpcSerial}`;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (pendingRpc.delete(id)) {
          emitToHost({ type: "rpc-cancel", id });
          reject(new DOMException("Aborted", "AbortError"));
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      pendingRpc.set(id, {
        resolve: (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value as T);
        },
        reject: (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      emitToHost({ type: "rpc-request", id, op, payload });
    });
  }

  const handle = (message: WorkerInMessage) => {
    if (disposed) return;
    if (message.type === "init") {
      engine?.dispose();
      const transport = createNativeIpcThreadTitleSyncTransport(
        rpc,
        message.viewer,
        Boolean(message.nativeVerify),
      );
      engine = createThreadTitleSyncEngine({
        scope: message.scope,
        windowId: message.windowId,
        origin: message.origin,
        viewer: message.viewer,
        relayAuthor: message.relayAuthor,
        archiveAuthority: message.archiveAuthority,
        storage: options.storage,
        transport,
        broadcaster: options.createBroadcaster?.(),
        lock: options.lock,
        now: options.now,
        retryDelaysMs: options.retryDelaysMs,
        unknownRetransmitDelayMs: options.unknownRetransmitDelayMs,
        multiWindowLeaseMs: options.multiWindowLeaseMs,
        maxConcurrentSyncs: options.maxConcurrentSyncs,
        enforcePartitionEpoch: message.enforcePartitionEpoch,
        partitionEpoch: message.partitionEpoch,
        validateEpoch: message.enforcePartitionEpoch
          ? (signal) => rpc<string | undefined>("validate-epoch", {}, signal)
          : undefined,
        coordinator: {
          beginPreflight: (input, signal) =>
            rpc<ThreadTitleSyncCoordinatorDecision>(
              "begin-preflight",
              input,
              signal,
            ),
          reserveEdit: (input, signal) =>
            rpc<ThreadTitleSyncCoordinatorDecision>(
              "reserve-edit",
              input,
              signal,
            ),
          authorizePublish: (input, signal) =>
            rpc<ThreadTitleSyncCoordinatorDecision>(
              "authorize-publish",
              input,
              signal,
            ),
          releaseEdit: (input) => {
            emitToHost({
              type: "edit-released",
              messageId: input.messageId,
              operationId: input.operationId,
            });
          },
        },
        onUpdate(records, confirmedEvents, versions, editTimestamps) {
          emitToHost({
            type: "sync-update",
            records,
            ...(versions ? { versions } : {}),
            ...(editTimestamps ? { editTimestamps } : {}),
            ...(confirmedEvents?.length ? { confirmedEvents } : {}),
          });
        },
      });
      engine.setAccess(message.writableChannels, message.rosterReady);
      return;
    }
    if (message.type === "access") {
      engine?.setAccess(message.writableChannels, message.rosterReady);
      return;
    }
    if (message.type === "epoch") {
      engine?.setPartitionEpoch(message.partitionEpoch);
      return;
    }
    if (message.type === "suspend") {
      engine?.setSuspended(message.suspended);
      return;
    }
    if (message.type === "outbox-activity") {
      engine?.onOutboxActivity(message.messageId, message.epoch);
      return;
    }
    if (message.type === "wake") {
      void engine?.wake(message.messageId);
      return;
    }
    if (message.type === "rpc-response") {
      const waiter = pendingRpc.get(message.id);
      if (!waiter) return;
      pendingRpc.delete(message.id);
      if (message.ok) {
        waiter.resolve(message.value);
      } else if (message.kind === "rejected") {
        waiter.reject(new PublishRejected(message.message));
      } else if (message.kind === "not-sent") {
        const err = new PublishNotSent(message.message);
        if (message.retryAfterMs !== undefined) {
          (err as Error & { retryAfterMs?: number }).retryAfterMs =
            message.retryAfterMs;
        }
        waiter.reject(err);
      } else {
        const err = new Error(message.message);
        if (message.retryAfterMs !== undefined) {
          (err as Error & { retryAfterMs?: number }).retryAfterMs =
            message.retryAfterMs;
        }
        waiter.reject(err);
      }
      return;
    }
    if (message.type === "dispose") {
      port.terminate();
    }
  };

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
    postMessage(data: unknown) {
      if (disposed) return;
      queueMicrotask(() => handle(data as WorkerInMessage));
    },
    terminate() {
      disposed = true;
      engine?.dispose();
      engine = undefined;
      for (const waiter of pendingRpc.values())
        waiter.reject(new DOMException("Aborted", "AbortError"));
      pendingRpc.clear();
    },
  };
  return port;
}
