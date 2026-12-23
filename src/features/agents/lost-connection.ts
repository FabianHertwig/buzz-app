// Turns that failed as the connection was lost while the app stayed open. A
// harness can't always tell a lost connection from another failure, so the
// relay's own connection stands in for it. The device keeps where that
// connection stood at each failed turn, never what the turn said.
import type { AgentKey } from "./membership";
import type { AgentStore } from "./store";

/** A turn failing this soon after a reconnect, or before a drop, counts as cut
 * off by it: a harness can take a while to give up on its own connection, and
 * the app a while to find the relay's dead. */
export const RECENTLY_SECONDS = 2 * 60;
/** How long the relay stays connected before such turns come back, so they
 * don't start on a connection that is still dropping. */
export const RELAY_STEADY_MS = 20_000;
/** Each agent waits up to this much longer, so those one drop stopped don't
 * all start at once. */
export const RESUME_SPREAD_MS = 30_000;

export const TURN_FAILURES_PREFIX = "buzz.agents.turn-failures.v1:";
const FAILURES_KEPT = 50;

/** Where the relay connection stood as a turn failed. Times are in seconds. */
export type RelayAtFailure = Readonly<{
  /** `checking`: it looked connected, but had not answered a probe yet.
   * `connecting`: its session is new, as after a reload, and has not connected
   * or dropped yet, which says nothing. */
  relay: "connected" | "checking" | "down" | "connecting";
  /** When it last connected, while it is. */
  since?: number;
  /** When it last dropped, if it did in this session. */
  dropped?: number;
  /** It connected again shortly before. */
  reconnected?: true;
}>;
export type TurnFailure = RelayAtFailure &
  Readonly<{
    at: number;
    /** What started the turn, and the message when one did. */
    trigger: string;
    id?: string;
    /** The harness said its own connection was lost. */
    harness?: true;
    /** The turn had already been given again after a lost connection. */
    again?: true;
    /** Recorded once more, as the relay dropped shortly after. */
    later?: true;
    /** It counted as a lost connection. */
    lost: boolean;
  }>;

export function relayAtFailure(
  connection:
    | Readonly<{
        epoch: number;
        start: number;
        since?: number | undefined;
        dropped?: number;
      }>
    | undefined,
  checking: boolean,
  /** When the turn started, in seconds. */
  started: number,
  now: number,
  /** Its community reloads in place. */
  reloading = false,
): RelayAtFailure {
  const { since, dropped } = connection ?? {};
  if (since === undefined && (connection ? dropped === undefined : reloading))
    return { relay: "connecting" };
  const last = dropped === undefined ? {} : { dropped };
  if (!connection || since === undefined) return { relay: "down", ...last };
  // The first connection of a session is a reconnect only for a turn that
  // was already working: otherwise the app has just started.
  const again = connection.epoch > 1 || started < connection.start;
  return {
    relay: checking ? "checking" : "connected",
    since,
    ...last,
    ...(again && now - since <= RECENTLY_SECONDS
      ? { reconnected: true as const }
      : {}),
  };
}

/** Whether the relay's connection says the turn's was lost too. */
export const relayLost = ({ relay, reconnected }: RelayAtFailure) =>
  relay === "down" || relay === "checking" || !!reconnected;

/** Adds a failed turn to those kept for `agent`, dropping the oldest. */
export function saveTurnFailure(
  storage: AgentStore,
  agent: AgentKey,
  failure: TurnFailure,
) {
  const key = `${TURN_FAILURES_PREFIX}${agent}`;
  let kept: unknown;
  try {
    kept = JSON.parse(storage.get(key) ?? "[]");
  } catch {
    // Unreadable, so it starts over.
  }
  return storage.set(
    key,
    JSON.stringify(
      [...(Array.isArray(kept) ? kept : []), failure].slice(-FAILURES_KEPT),
    ),
  );
}
