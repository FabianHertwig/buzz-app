import { DiscoveryState, openMetadata } from "../relay/discovery";
import { tag, type RelayEvent } from "../relay/events";

const tagged = (event: RelayEvent | undefined, name: string) =>
  event?.tags.filter(([key]) => key === name) ?? [];

/** Rosters one channel's check reads: the relay serves each signer's latest,
 * and keeps handoffs. A read that fills it may have missed one, so follows
 * nothing. */
export const ROSTER_LIMIT = 8;

/** The destination relay as its session knows it. */
export type ChannelAuthority = Readonly<{
  relayAuthor: string | undefined;
  /** It advertises NIP-MA, so a channel's roster may come from its
   * membership authority instead. */
  membershipAuthority: boolean;
  relayCommunity?: string | undefined;
}>;

/** Why `reader` may not read `channel`, as its community's relay shows it
 * the channel's metadata and rosters in `found`; undefined when it may: the
 * channel is open, or `reader` is in its current roster with more than write
 * access. The current roster is the one main's discovery settles on from
 * what the relay signed; while it can't settle one, nothing counts. */
export function unreadable(
  found: readonly RelayEvent[],
  { relayAuthor, membershipAuthority, relayCommunity }: ChannelAuthority,
  reader: string,
  channel: string,
) {
  if (!relayAuthor) return "can't see";
  const discovery = new DiscoveryState(
    reader,
    relayAuthor,
    undefined,
    membershipAuthority,
    relayCommunity,
  );
  const ours = (event: RelayEvent) => tag(event, "d") === channel;
  const rosters = found.filter((event) => event.kind === 39002 && ours(event));
  const since = discovery.snapshot();
  // Metadata first, then each list oldest first, as discovery follows them.
  for (const event of found)
    if (event.kind === 39000 && ours(event)) discovery.accept(event);
  for (const event of [...rosters].sort(
    (a, b) => a.created_at - b.created_at || (a.id < b.id ? 1 : -1),
  ))
    discovery.accept(event);
  // The read asked for every signer's list, so it followed each step, unless
  // it was cut short.
  discovery.followed(
    channel,
    rosters.length < ROSTER_LIMIT
      ? [
          ...new Set([
            relayAuthor,
            ...rosters.map((event) => event.pubkey),
            ...discovery.rosterSigners([channel]),
          ]),
        ]
      : [],
    true,
    false,
    since,
    rosters,
  );
  const metadata = discovery.metadataVersion(channel);
  if (!metadata) return "can't see";
  if (openMetadata(metadata)) return undefined;
  if (discovery.membership(channel).status !== "settled")
    return "can't confirm its access to";
  const dm = tagged(metadata, "t").some(([, value]) => value === "dm");
  const readers = dm
    ? tagged(metadata, "p")
    : tagged(discovery.rosterVersion(channel), "p").filter(
        ([, , , role]) => role !== "writer",
      );
  return readers.some(([, key]) => key === reader)
    ? undefined
    : "has no read access to";
}
