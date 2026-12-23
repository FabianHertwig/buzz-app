import { administerMember } from "../channel-members/administration";
import type { RelaySession } from "../relay/session";
import {
  conversationWorkStops,
  type WorkStopAgents,
} from "../agents/work-stop";

/** How long Undo keeps stopping the agent's work in the channel: the message
 * that added it may still be on its way to the agent when Undo is clicked. */
export const UNDO_STOP_WINDOW_MS = 20_000;
const ATTEMPTS = 3;

type Activity = NonNullable<RelaySession["agentActivity"]>;
/** The message whose mention the agent's turn answers. */
export type SentMessage = { messageId: string; threadRootId: string };

/**
 * Stops the turn `agent` runs for the sent message for a while, through the
 * same controls as Stop. A turn that starts after Undo, because its mention
 * was still queued, is stopped when its activity appears. Returns a dispose.
 */
export function stopAgentWork(
  activity: Activity | undefined,
  agents: WorkStopAgents | undefined,
  agent: string,
  channelId: string,
  sent: SentMessage,
  windowMs = UNDO_STOP_WINDOW_MS,
) {
  if (!activity) return () => {};
  const tries = new Map<string, number>();
  const running = new Set<string>();
  /** Activity changed while a stop was in flight: look again once it settles. */
  let stale = false;
  const check = () => {
    // Only the conversation the message is in, and locally only the turn
    // its request started: the agent's other work here is not this send's.
    const controls = conversationWorkStops(
      activity.snapshot(channelId),
      agent,
      channelId,
      sent.threadRootId,
      activity,
      agents,
    ).filter(({ work }) => !work || work.messageId === sent.messageId);
    for (const { control } of controls) {
      const count = tries.get(control.key) ?? 0;
      if (running.has(control.key)) stale = true;
      if (running.has(control.key) || count >= ATTEMPTS) continue;
      tries.set(control.key, count + 1);
      running.add(control.key);
      // Each attempt counts, whatever it returns: a hosted stop that found
      // nothing running is tried again only when the activity changes, at
      // most ATTEMPTS times, never against the same unchanged snapshot.
      new Promise<unknown>((resolve) => resolve(control.interrupt()))
        .catch(() => {})
        .finally(() => {
          running.delete(control.key);
          if (stale && !disposed) {
            stale = false;
            check();
          }
        });
    }
  };
  let disposed = false;
  const unsubscribe = activity.subscribe(check, channelId);
  const timer = setTimeout(dispose, windowMs);
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    unsubscribe();
  }
  check();
  return dispose;
}

/** Undo for an automatic agent add: stop its work on the sent message, then
 * take it out of the channel. Resolves once the relay confirms the removal;
 * if it doesn't, the agent stays and its work is left alone from then on. */
export async function undoAgentAdd(
  session: Pick<RelaySession, "memberAdministration" | "agentActivity">,
  agents: WorkStopAgents | undefined,
  channelId: string,
  agent: string,
  sent: SentMessage,
) {
  // Started first, so a turn already running stops while the removal settles.
  const stop = stopAgentWork(
    session.agentActivity,
    agents,
    agent,
    channelId,
    sent,
  );
  const result = await administerMember(
    session.memberAdministration,
    channelId,
    agent,
    (role) => (role ? { expectedRole: role, role: "remove" } : undefined),
    "Couldn't read this channel's members. Try again.",
  ).catch((error: unknown) => ({
    status: "failed" as const,
    error: error instanceof Error ? error.message : String(error),
  }));
  if (result.status === "confirmed") return;
  stop();
  if (result.status === "failed")
    throw new Error(result.error ?? "Couldn't remove the agent.");
  throw new Error(
    result.error ?? "The removal isn't confirmed yet. Check the member list.",
  );
}
