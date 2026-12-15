import type { TurnPick } from "../agents/model-routes";
import type { Delivery } from "../agents/types";

/** How long a standalone turn (`AgentType.runOnce`) may run before its
 * harness stops it: Janet's turn deadline. */
export const STANDALONE_DEADLINE_MS = 5 * 60_000;

type Picks = Pick<
  Delivery,
  "model" | "effort" | "route" | "synced" | "current"
>;

/** The model and effort the owner picked for the triggering message. */
export const ownPick = ({ model, effort }: Picks): TurnPick => ({
  ...(model ? { model } : {}),
  ...(effort ? { effort } : {}),
});

/** What a standalone turn runs on, asked once as it starts: its model
 * route's choice, else the owner's pick. Undefined means nothing runs: the
 * owner stopped the request, or the wake went stale, while the route chose. */
export const standalonePick =
  (delivery: Picks) => async (): Promise<TurnPick | undefined> => {
    if (!delivery.route) return ownPick(delivery);
    const chosen = await delivery.route();
    return delivery.current?.() === false ? undefined : chosen;
  };

/** The synced effort a standalone turn must run on: none when the owner
 * picked one or a model route chooses. */
export const keptEffort = ({ model, effort, route, synced }: Picks) =>
  model || effort || route ? undefined : synced?.effort;

/** A standalone turn's `model`, `effort`, `route` and `kept`, as a session
 * that takes them as options does. */
export function standaloneOptions(delivery: Picks) {
  const kept = keptEffort(delivery);
  return {
    ...ownPick(delivery),
    ...(delivery.route ? { route: delivery.route } : {}),
    ...(kept ? { kept } : {}),
  };
}
