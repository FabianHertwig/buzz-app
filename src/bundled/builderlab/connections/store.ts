import type { BuilderlabSession, Credential } from "../session";
import type { Connection, ConnectionsClient } from "./client";
import { connectionStatus } from "./status";

/** Re-reads nobody asked for wait this long after the last good read. */
export const MIN_GAP_MS = 30_000;
/** After a failed read they wait this long, doubling to the hourly check. */
export const FAILURE_BACKOFF_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;
/** A reconnect finishes in the browser, and some sign-ins (a device code, for
 * one) land only after the web page next polls, so the list is re-read at
 * these delays (the last repeating) until the connection shows as connected
 * or the wait ends. */
export const RECONNECT_DELAYS_MS = [3_000, 5_000, 10_000, 15_000, 30_000];
export const RECONNECT_WAIT_MS = 3 * 60_000;

export type ConnectionsState = Readonly<{
  /** The last list read under this sign-in; kept while a re-read runs or fails. */
  connections?: readonly Connection[];
  loading: boolean;
  error?: string;
  /** The service refused these routes for this account (403 or 404), so
   * nothing re-reads on its own until the next sign-in or Try again. */
  unavailable?: boolean;
}>;

const IDLE: ConnectionsState = Object.freeze({ loading: false });
const refused = (status: number) =>
  `Builderlab refused the request (HTTP ${status}).`;

/** One list read shared by Settings and expiry alerts, re-read on demand. */
export function createConnectionsStore(
  client: ConnectionsClient,
  session: BuilderlabSession,
) {
  let state = IDLE;
  let request: AbortController | undefined;
  let lastRead = 0;
  let backoff = 0;
  let retryAt = 0;
  /** The last failure was a rate limit, which every read waits out. */
  let limited = false;
  const listeners = new Set<() => void>();
  const set = (next: ConnectionsState) => {
    state = Object.freeze(next);
    for (const listener of listeners) listener();
  };
  const reset = () => {
    request?.abort();
    request = undefined;
    lastRead = backoff = retryAt = 0;
    limited = false;
    if (state !== IDLE) set(IDLE);
  };
  /** A reconnect's own `bounded` reads leave the backoff alone unless the
   * service rate-limits them, so they never hold background reads back. */
  const failed = (status?: number, bounded = false) => {
    if (bounded && status !== 429) return;
    limited = status === 429;
    backoff = Math.min(
      backoff ? backoff * 2 : FAILURE_BACKOFF_MS,
      MAX_BACKOFF_MS,
    );
    retryAt = Date.now() + backoff;
  };
  /** A failure other than a refusal keeps the last list but not
   * `unavailable`: only a 403 or 404 means the routes are refused. */
  const kept = (): ConnectionsState =>
    state.connections
      ? { connections: state.connections, loading: false }
      : { loading: false };
  async function refresh(bounded = false): Promise<void> {
    if (session.snapshot().status !== "signed-in") return reset();
    request?.abort();
    const controller = new AbortController();
    request = controller;
    set({ ...state, loading: true });
    try {
      const result = await client.list(controller.signal);
      if (request !== controller) return;
      if (result.kind !== "listed")
        failed(result.kind === "rejected" ? result.status : undefined, bounded);
      if (result.kind === "listed") {
        lastRead = Date.now();
        backoff = retryAt = 0;
        limited = false;
        set({ connections: result.connections, loading: false });
      } else if (
        result.kind === "rejected" &&
        [403, 404].includes(result.status)
      )
        set({ loading: false, unavailable: true });
      else
        set({
          ...kept(),
          error:
            result.kind === "invalid_response"
              ? "Builderlab sent a list this version of Buzz can’t read."
              : refused(result.status),
        });
    } catch (reason) {
      if (request !== controller || controller.signal.aborted) return;
      const status = (reason as { status?: unknown } | undefined)?.status;
      failed(typeof status === "number" ? status : undefined, bounded);
      set({
        ...kept(),
        error:
          reason instanceof Error
            ? reason.message
            : "Couldn’t load connections.",
      });
    } finally {
      if (request === controller) request = undefined;
    }
  }
  /** One read at a time, none once the service refused, none sooner than
   * `gap` after a good read, and none while backing off after a failure,
   * unless `bounded` (a reconnect's own short schedule) and the failure was
   * not a rate limit. */
  const allowed = (gap: number, bounded = false) =>
    !state.unavailable &&
    !request &&
    (Date.now() >= retryAt || (bounded && !limited)) &&
    Date.now() - lastRead >= gap;
  let awaiting: ReturnType<typeof setTimeout> | undefined;
  const stopAwaiting = () => {
    clearTimeout(awaiting);
    awaiting = undefined;
  };
  let credential: Credential | undefined;
  const follow = () => {
    const signedIn = session.snapshot().status === "signed-in";
    const next = signedIn ? session.credential() : undefined;
    if (next === credential) return;
    credential = next;
    stopAwaiting();
    reset();
    if (signedIn) void refresh();
  };
  const stopSession = session.subscribe(follow);
  follow();
  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    refresh: () => refresh(),
    /** For re-reads nobody asked for, such as opening Settings or the
     * window regaining focus. */
    async revalidate() {
      if (allowed(MIN_GAP_MS)) await refresh();
    },
    /** Re-reads at [RECONNECT_DELAYS_MS] until `name` is connected, the wait
     * ends or the sign-in changes, skipping while the window is hidden. A
     * later call replaces an earlier one. */
    awaitReconnect(name: string) {
      stopAwaiting();
      const until = Date.now() + RECONNECT_WAIT_MS;
      const connected = () => {
        const connection = state.connections?.find((c) => c.name === name);
        return (
          connection !== undefined &&
          connectionStatus(connection, Date.now()).kind !== "expired"
        );
      };
      const next = (step: number) => {
        const delay =
          RECONNECT_DELAYS_MS[Math.min(step, RECONNECT_DELAYS_MS.length - 1)];
        awaiting = setTimeout(() => {
          if (state.unavailable || connected() || Date.now() >= until)
            return stopAwaiting();
          const hidden =
            typeof document !== "undefined" &&
            document.visibilityState === "hidden";
          if (!hidden && allowed(0, true)) void refresh(true);
          next(step + 1);
        }, delay);
      };
      next(0);
    },
    /** The sign-in a Disconnect is chosen under, which it must still be. */
    credential: () =>
      session.snapshot().status === "signed-in"
        ? session.credential()
        : undefined,
    async disconnect(name: string, as: Credential) {
      const result = await client.disconnect(
        name,
        as,
        new AbortController().signal,
      );
      if (result.kind !== "accepted") throw new Error(refused(result.status));
      await refresh();
    },
    dispose() {
      stopAwaiting();
      stopSession();
      request?.abort();
      listeners.clear();
    },
  };
}
export type ConnectionsStore = ReturnType<typeof createConnectionsStore>;
