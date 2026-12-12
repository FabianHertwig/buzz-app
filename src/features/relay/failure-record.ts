import { invoke } from "@tauri-apps/api/core";

/** Failures the window meets before any request reaches the host, for the
 * host's persistent record (`failure_record.rs`). The host records the
 * relay's replies itself. Only fixed classes and counts cross: no text. */
export type FailureKind =
  | "window-send"
  | "window-read"
  | "window-lane"
  | "connection"
  | "outbox"
  | "live-reconnect"
  | "wake"
  | "live-replay";
export type FailureOutcome =
  | "paused"
  | "capacity"
  | "deadline"
  | "refused"
  | "storage"
  | "closed"
  | "timeout"
  | "wake-check"
  | "backlog"
  | "visible"
  | "hidden"
  | "replayed"
  | "other";
/** What a read asked the relay for, by its filters' keys: never their values.
 * The host names its own requests the same way (`failure_record.rs`). */
export type FailureRequest = "query" | "search" | "artifact-sync" | "artifact";
export type Failure = {
  kind: FailureKind;
  outcome: FailureOutcome;
  /** Only for `window-read` and `window-lane`. */
  request?: FailureRequest;
  priority?: "foreground" | "background" | "artifact";
  /** How long the request waited for a slot before it was sent. */
  waitMs?: number;
  /** How long it was in flight once sent. */
  runMs?: number;
  ms?: number;
  active?: number;
  queued?: number;
  pausedMs?: number;
  error?: StorageErrorClass;
  /** A close code. */
  status?: number;
  events?: number;
};

/** The browser's storage error names the host accepts; never a message. */
const STORAGE_ERRORS = [
  "AbortError",
  "DataError",
  "InvalidStateError",
  "NotAllowedError",
  "NotFoundError",
  "QuotaExceededError",
  "SecurityError",
  "TimeoutError",
  "TransactionInactiveError",
  "UnknownError",
  "VersionError",
] as const;
export type StorageErrorClass = (typeof STORAGE_ERRORS)[number] | "Other";

/** The class of a storage failure, by the error's name only. */
export function storageErrorClass(error: unknown): StorageErrorClass {
  const name = error instanceof Error ? error.name : "";
  return (STORAGE_ERRORS as readonly string[]).includes(name)
    ? (name as StorageErrorClass)
    : "Other";
}

const FLUSH_MS = 5000;
const BATCH = 100;
let pending: (Failure & { at: number })[] = [];

function flush() {
  const entries = pending;
  pending = [];
  if (entries.length)
    void Promise.resolve()
      .then(() => invoke("relay_failures_record", { entries }))
      .catch(() => {});
}

/** Queues one failure; the batch goes to the host within a few seconds. */
export function recordFailure(failure: Failure) {
  // As `isTauri()`: only the desktop host keeps the record.
  if (!(globalThis as { isTauri?: unknown }).isTauri) return;
  // The oldest of a burst is the start of the problem; keep it.
  if (pending.length >= BATCH) return;
  const entry = { at: Date.now(), ...failure };
  for (const key of [
    "ms",
    "waitMs",
    "runMs",
    "active",
    "queued",
    "pausedMs",
    "status",
    "events",
  ] as const) {
    const value = entry[key];
    if (value !== undefined) entry[key] = Math.max(0, Math.round(value));
  }
  // The first entry of a batch schedules its flush.
  if (pending.push(entry) === 1) setTimeout(flush, FLUSH_MS);
}

/** The class of a read by its filters' keys, as the host's `request`. */
export function failureRequest(
  filters: readonly Record<string, unknown>[],
): FailureRequest {
  if (filters.some((filter) => filter.artifact === "incremental"))
    return "artifact-sync";
  if (filters.some((filter) => filter.artifact !== undefined))
    return "artifact";
  if (filters.some((filter) => filter.search !== undefined)) return "search";
  return "query";
}

/** The class of a failure that never reached the host, if it is one. */
export function unsentOutcome(error: unknown): FailureOutcome | undefined {
  const message = error instanceof Error ? error.message : "";
  // By text: a send's lane error reaches the outbox rewrapped.
  if (message.startsWith("Relay requests paused")) return "paused";
  if (message.startsWith("Could not load the outbox")) return "storage";
  if (
    message === "Relay API queue capacity reached" ||
    message === "Too many pending relay reads"
  )
    return "capacity";
  if (
    (error instanceof DOMException && error.name === "TimeoutError") ||
    message === "Relay read timed out" ||
    message.startsWith("Delivery timed out")
  )
    return "deadline";
  return undefined;
}
