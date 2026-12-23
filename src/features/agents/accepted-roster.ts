import { type RelayEvent, hasTag, newer } from "../relay/events";
import type { RelaySession } from "../relay/session";

/** The most lists one read without an author filter takes for a channel whose
 * first list's signer is unknown: its handoffs, which the relay keeps serving. */
const UNKNOWN_SIGNER_LISTS = 16;

export const MEMBERSHIP_UNCONFIRMED =
  "Channel membership is changing; refresh and retry";

type Channels = NonNullable<RelaySession["channels"]>;

/** The roster that counts for `id` now, from the viewer's discovery alone:
 * the one `currentRoster` answers once the channel is settled, and only the
 * current signer's own list. A retained handoff is the list that counts until
 * the successor publishes, but nothing local can say whether it has, so it
 * confirms nothing here. Never reads. `undefined` is unconfirmed (not
 * settled, no list held, or a handoff), never a "no". */
export function heldRoster(
  channels: Pick<Channels, "currentRoster" | "membership"> | undefined,
  id: string,
): RelayEvent | undefined {
  const roster = channels?.currentRoster?.(id)?.roster;
  return roster && roster.pubkey === channels?.membership?.(id)?.signer
    ? roster
    : undefined;
}

/** What one channel's accepted roster comes to after a read to settle it. */
export type Accepted = Readonly<{
  /** The relay-signed metadata the read returned, if any. */
  metadata: RelayEvent | undefined;
  /** The list that counts now, taken by the viewer's discovery. `undefined`
   * only when the viewer's relay showed nothing of the channel at all. */
  roster: RelayEvent | undefined;
}>;

/** Reads one channel at writer consistency and decides from what the viewer's
 * discovery accepted, as a channel write does, and only from a list a
 * response in this lookup carried:
 *
 * 1. The channel is marked as an agent's lookup before any read, so whatever
 *    discovery then takes is not the viewer's traffic.
 * 2. The unfiltered response (the relay's metadata, and the lists of every key
 *    whose list could count) goes through discovery. If the list it now holds
 *    was carried by that response, it is the answer.
 * 3. Nothing came back, and the channel isn't in transition: not theirs to see
 *    (`roster` is `undefined`), whatever list the viewer still holds.
 * 4. Otherwise discovery settles the channel (a failed settlement rejects). If
 *    it settled, one more strong read asks the keys that count now, and the
 *    list discovery then holds must be among those it carried: an empty read
 *    is not visible, and anything else, or a channel still in transition,
 *    rejects. Unconfirmed is never a "no".
 *
 * A read answers only if it asked the key that signs the channel's roster
 * when it was taken. A read begun before discovery moved to the next authority
 * (a handoff taken by a concurrent read) asked only the outgoing one: the
 * handoff it carried may still be the held list, but whether the successor
 * restored someone it dropped is the successor's list, which that read could
 * not return. Such a read counts for nothing, a second asks the signer, and
 * if that one misses it too the channel is unconfirmed. */
export async function acceptedRoster(
  session: Pick<RelaySession, "channels" | "relayAuthor" | "snapshotRead">,
  id: string,
  signal: AbortSignal,
): Promise<Accepted> {
  const { channels, relayAuthor, snapshotRead } = session;
  if (
    !relayAuthor ||
    !snapshotRead ||
    !channels?.currentRoster ||
    !channels.acceptDiscovery
  )
    throw new Error(MEMBERSHIP_UNCONFIRMED);
  channels.beginAgentLookup?.([id]);
  /** Reads, takes what discovery accepts of it, and returns the ids of the
   * lists it carried and whether anything about the channel came back. */
  const read = async (authors: readonly string[] | undefined) => {
    const events = await snapshotRead(
      [
        {
          kinds: [39000],
          authors: [relayAuthor],
          "#d": [id],
          limit: 1,
          consistency: "strong",
        },
        authors
          ? {
              kinds: [39002],
              authors: [...authors],
              "#d": [id],
              limit: authors.length,
              consistency: "strong",
            }
          : // The signer of the first list is unknown: any key's lists for the
            // channel, once and bounded. Discovery decides which counts.
            {
              kinds: [39002],
              "#d": [id],
              limit: UNKNOWN_SIGNER_LISTS,
              consistency: "strong",
            },
      ],
      { signal },
    );
    signal.throwIfAborted();
    const about = events.filter(
      (event) =>
        event.tags.some(([name, value]) => name === "d" && value === id) &&
        (event.kind === 39000
          ? event.pubkey === relayAuthor
          : event.kind === 39002 &&
            (!authors || authors.includes(event.pubkey))),
    );
    const metadata = about
      .filter((event) => event.kind === 39000)
      .reduce<RelayEvent | undefined>(newer, undefined);
    channels.acceptDiscovery?.(about, { viewerLookup: false });
    return {
      metadata,
      authors,
      carried: new Set(
        about.filter((event) => event.kind === 39002).map(({ id }) => id),
      ),
      returned: about.length > 0,
    };
  };
  /** Whether `response` asked the key that signs the channel's roster now. */
  const asked = (response: { authors: readonly string[] | undefined }) => {
    const signer = channels.membership?.(id)?.signer;
    return !!signer && !!response.authors?.includes(signer);
  };
  /** Current visibility, proven by the very response that carried the list: it
   * also carried the channel's metadata (a private channel's only to its
   * members now), or the list is the current signer's own. An earlier read's
   * metadata proves nothing about a later read, and a retained handoff alone,
   * which a viewer the channel dropped can still read, proves nothing. */
  const visible = (
    roster: RelayEvent,
    response: { metadata: RelayEvent | undefined },
  ) =>
    response.metadata !== undefined ||
    roster.pubkey === channels.membership?.(id)?.signer;
  const first = await read([
    ...new Set([relayAuthor, ...(channels.currentRoster(id)?.authors ?? [])]),
  ]);
  let answer = channels.currentRoster(id);
  if (
    answer?.status === "settled" &&
    answer.roster &&
    asked(first) &&
    first.carried.has(answer.roster.id)
  )
    return visible(answer.roster, first)
      ? { metadata: first.metadata, roster: answer.roster }
      : { metadata: undefined, roster: undefined };
  // Nothing came back from a read that asked the signer: not theirs to see.
  // One that missed the signer, because discovery moved while it was in
  // flight, says nothing of what the signer's list would show.
  if (!first.returned && answer?.status !== "transition" && asked(first))
    return { metadata: undefined, roster: undefined };
  if (!channels.appliedRoster?.(id)) {
    // No list is held, so nothing says who signed the first one (the metadata
    // names an authority, but a handoff can be the list that counts while that
    // authority has published nothing). One bounded read of any key's lists.
    await read(undefined);
    answer = channels.currentRoster(id);
  }
  if (answer?.status !== "settled") {
    // Rejects when a read fails, which leaves the channel unconfirmed.
    await channels.settleMembership?.([id], {
      signal,
      consistency: "strong",
      viewerLookup: false,
    });
    signal.throwIfAborted();
    answer = channels.currentRoster(id);
  }
  if (answer?.status === "settled") {
    // What settled it may be a replica or a live update, not the writer: only
    // a list this read carries counts.
    const second = await read(answer.authors);
    answer = channels.currentRoster(id);
    // A second read that missed the signer, because it moved again, confirms
    // nothing either.
    if (
      answer?.status === "settled" &&
      answer.roster &&
      asked(second) &&
      second.carried.has(answer.roster.id)
    )
      return visible(answer.roster, second)
        ? { metadata: second.metadata, roster: answer.roster }
        : { metadata: undefined, roster: undefined };
    if (!second.returned && answer?.status === "settled" && asked(second))
      return { metadata: undefined, roster: undefined };
  }
  throw new Error(MEMBERSHIP_UNCONFIRMED);
}

/** Whether `roster` lists `key`. */
export const lists = (roster: RelayEvent | undefined, key: string) =>
  !!roster && hasTag(roster, "p", key);
