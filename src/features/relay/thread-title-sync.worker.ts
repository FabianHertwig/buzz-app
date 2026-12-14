import {
  createEventVerifier,
  eventDto,
  type ReadFilter,
  type SignatureVerifier,
} from "./events";
import { ReadError } from "./errors";
import { readApiFailure } from "./http-admission";
import { PublishNotSent, PublishRejected } from "./outbox";
import { acceptPublish } from "./receipt";
import {
  createNativeIpcThreadTitleSyncTransport,
  createThreadTitleSyncEngine,
  MESSAGE_TOO_LARGE_ERROR,
  parseWorkerEvents,
  type ThreadTitleSyncCoordinatorDecision,
  type ThreadTitleSyncTransport,
  type WorkerInMessage,
  type WorkerOutMessage,
} from "./thread-title-sync-engine";
import { browserThreadTitleSyncStorage } from "./thread-title-sync-storage";

const VERIFY_BATCH = 512;
const VERIFY_TIMEOUT_MS = 15_000;

let engine: ReturnType<typeof createThreadTitleSyncEngine> | undefined;
let liveId = "";
let rpcSerial = 0;
const pendingRpc = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: unknown) => void }
>();

function post(message: WorkerOutMessage) {
  self.postMessage(message);
}

function brokerVerifier(base: string): SignatureVerifier {
  return async (claims, signal) => {
    if (!claims.length) return [];
    const results: boolean[] = [];
    for (let offset = 0; offset < claims.length; offset += VERIFY_BATCH) {
      signal?.throwIfAborted();
      const slice = claims.slice(offset, offset + VERIFY_BATCH);
      const bounded = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(VERIFY_TIMEOUT_MS)])
        : AbortSignal.timeout(VERIFY_TIMEOUT_MS);
      const response = await fetch(`${base}/api/relay/verify-signatures`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claims: slice }),
        signal: bounded,
      });
      if (!response.ok) {
        const failure = await readApiFailure(response);
        throw new ReadError(
          "unavailable",
          failure.error,
          response.status,
          failure.retryAfterMs,
        );
      }
      const checked: unknown = await response.json();
      bounded.throwIfAborted();
      if (
        !Array.isArray(checked) ||
        checked.length !== slice.length ||
        checked.some((entry) => typeof entry !== "boolean")
      )
        throw new ReadError(
          "invalid-response",
          "Relay signature verification is malformed",
        );
      results.push(...checked);
    }
    return results;
  };
}

function createBrokerTransport(
  base: string,
  endpoint: string,
  viewer: string,
): ThreadTitleSyncTransport {
  const verify = createEventVerifier(brokerVerifier(base));
  return {
    async query(filters: readonly ReadFilter[], signal: AbortSignal) {
      const response = await fetch(`${endpoint}/query`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Buzz-Read-Priority": "background",
        },
        body: JSON.stringify(filters),
        signal,
      });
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
      const body: unknown = await response.json();
      if (!Array.isArray(body))
        throw new ReadError("invalid-response", "Relay response is malformed");
      return parseWorkerEvents(body, verify, signal);
    },
    async sign(template, signal) {
      await rpc("authorize-write", { event: template }, signal);
      const response = await fetch(`${endpoint}/sign`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(template),
        signal,
      });
      if (!response.ok) {
        const failure = await readApiFailure(response);
        if (response.status === 413)
          throw new PublishRejected(MESSAGE_TOO_LARGE_ERROR);
        if (response.status === 400 || response.status === 422) {
          throw new PublishRejected(
            failure.error || "Invalid thread-title edit template",
          );
        }
        const err = new Error(
          failure.error || `Signing failed (${response.status})`,
        );
        if (failure.retryAfterMs !== undefined) {
          (err as Error & { retryAfterMs?: number }).retryAfterMs =
            failure.retryAfterMs;
        }
        throw err;
      }
      const signed = eventDto(await response.json());
      if (signed.kind !== 40003 || signed.pubkey !== viewer)
        throw new Error("Invalid thread-title edit signature");
      return signed;
    },
    async publish(event, signal) {
      await rpc("authorize-write", { event }, signal);
      const response = await fetch(`${endpoint}/publish`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Buzz-Live-ID": liveId,
        },
        body: JSON.stringify(event),
        signal,
      });
      return acceptPublish(response, event.id);
    },
  };
}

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
  if (signal.aborted)
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  const id = `rpc-${++rpcSerial}`;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (pendingRpc.delete(id)) {
        post({ type: "rpc-cancel", id });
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
    post({ type: "rpc-request", id, op, payload });
  });
}

self.onmessage = (event: MessageEvent<WorkerInMessage>) => {
  const message = event.data;
  if (!message) return;
  if (message.type === "init") {
    engine?.dispose();
    liveId = message.broker?.liveId ?? "";
    const transport =
      message.mode === "broker" && message.broker
        ? createBrokerTransport(
            message.broker.base,
            message.broker.endpoint,
            message.viewer,
          )
        : createNativeIpcThreadTitleSyncTransport(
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
      storage: browserThreadTitleSyncStorage(message.scope),
      transport,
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
          post({
            type: "edit-released",
            messageId: input.messageId,
            operationId: input.operationId,
          });
        },
      },
      onUpdate(records, confirmedEvents, versions, editTimestamps) {
        post({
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
  if (message.type === "live-id") {
    liveId = message.liveId;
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
    engine?.dispose();
    engine = undefined;
    for (const waiter of pendingRpc.values())
      waiter.reject(new DOMException("Aborted", "AbortError"));
    pendingRpc.clear();
  }
};
