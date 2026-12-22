import { newer, type ReadFilter, type RelayEvent } from "./events";
import { exactLifecycleTag } from "./channel-lifecycle-protocol";

/** What discovery says about a channel's roster once a response was applied
 * (`currentRoster`): whether its answer is final, the keys a read asks, and
 * the list that counts now. */
export type HeldAnswer = (id: string) =>
  | Readonly<{
      status: "settled" | "transition" | "unknown";
      authors: readonly string[];
      roster: RelayEvent | undefined;
    }>
  | undefined;

export const MEMBERSHIP_UNCONFIRMED =
  "Channel membership is changing; refresh and retry";

/** Whether `error` says a channel's membership has no final answer yet. The
 * session throws it as a deferral a send can wait on, so its class differs. */
export const membershipUnconfirmed = (error: unknown): error is Error =>
  error instanceof Error && error.message === MEMBERSHIP_UNCONFIRMED;

/** The reads a decision about a channel's permissions or roles is made from:
 * its metadata, its admin list, and its current kind:39002, all at writer
 * consistency. The roster read names no `authors`, so it returns the channel's
 * current list whoever signed it, and a replica that lags a handoff (or a
 * viewer demoted by the next authority) cannot stand in for it; a relay that
 * still keeps several lists returns them all, and discovery picks among them.
 * `authors` is then only how many lists to ask for. Without `held` no channel
 * has an authority, and the read names `authors`: an older relay scans every
 * channel's list for a read that names none. */
export function currentStateFilters(
  held: HeldAnswer | undefined,
  id: string,
  relayAuthor: string,
  authors: readonly string[],
): ReadFilter[] {
  return [39000, 39001, 39002].map((kind) => ({
    kinds: [kind],
    consistency: "strong" as const,
    ...(kind !== 39002
      ? { authors: [relayAuthor] }
      : held
        ? {}
        : { authors: [...authors] }),
    "#d": [id],
    limit: kind === 39002 ? authors.length : 1,
  }));
}

/** The newest roster in `events` for `id`. A read that asks several authors
 * (`HeldAnswer.authors`: a handoff's outgoing authority and the next one) can
 * return a list from each; the newer is the answer. A list from a key it
 * didn't ask for, or for another channel, is not a response to it. */
export function newestRoster(
  events: readonly RelayEvent[],
  id: string,
  authors: readonly string[],
): RelayEvent | undefined {
  let selected: RelayEvent | undefined;
  for (const event of events) {
    if (event.kind !== 39002) continue;
    if (!authors.includes(event.pubkey) || exactLifecycleTag(event, "d") !== id)
      throw new Error("Channel state did not match the requested authority");
    selected = newer(selected, event);
  }
  return selected;
}

/** The roster that counts for `id` once a response was applied: the one
 * discovery holds when its answer is final, signed by one of the keys the
 * read asked (a handoff list still counts until the next authority publishes).
 * `undefined` when discovery refused newer evidence or is following a
 * handoff: unconfirmed, never a "no". A caller that decides from a response
 * (an action's permissions, "already a member", "no longer a member") applies
 * it first and reads this. */
export function settledRoster(
  held: HeldAnswer,
  id: string,
): RelayEvent | undefined {
  return held(id)?.roster;
}

/** Applies a response's metadata and roster, then returns its events with the
 * roster replaced by the one that counts, with that roster's signer, or
 * throws if the answer isn't final, the response returned no list, or the one
 * that counts is older than the newest it returned. Without `held` (nothing to
 * ask) the response stands: its newest roster, from one of `authors`. */
export function decidedFrom(
  held: HeldAnswer | undefined,
  apply: (events: readonly RelayEvent[]) => void,
  id: string,
  authors: readonly string[],
  relayAuthor: string,
  events: readonly RelayEvent[],
): Readonly<{ events: readonly RelayEvent[]; signer: string }> {
  const others = events.filter((event) => event.kind !== 39002);
  if (!held) {
    const roster = newestRoster(events, id, authors);
    return {
      events: roster ? [...others, roster] : others,
      signer: roster?.pubkey ?? relayAuthor,
    };
  }
  apply(events.filter((event) => event.kind === 39000 || event.kind === 39002));
  const roster = settledRoster(held, id);
  // Discovery may not take the newest list the read returned (a handoff chain
  // this session missed, such as A to B and back to A), and then keeps an
  // older one. That older list is not what the writer just answered, so it
  // decides nothing. A newer one does: it arrived live while the read was in
  // flight. A response with no list doesn't show the channel's roster to the
  // viewer at all, whatever this session still holds.
  const returned = events
    .filter((event) => event.kind === 39002)
    .reduce<RelayEvent | undefined>(newer, undefined);
  if (!roster || !returned || newer(roster, returned) !== roster)
    throw new Error(MEMBERSHIP_UNCONFIRMED);
  return { events: [...others, roster], signer: roster.pubkey };
}
