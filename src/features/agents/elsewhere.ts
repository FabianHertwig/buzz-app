import type { CommunityReader, Context } from "../../buzz-mcp/client";
import { openMetadata } from "../relay/discovery";
import type { RelayEvent } from "../relay/events";

/** One community's reads as the agent there. */
export type MemberReads = (filters: readonly object[]) => Promise<RelayEvent[]>;

const people = (event: RelayEvent | undefined) =>
  event?.tags.filter(([name]) => name === "p").map(([, key]) => key) ?? [];
const isDm = (event: RelayEvent) =>
  event.tags.some(([key, value]) => key === "t" && value === "dm");

/**
 * Reads `origin` as the agent there for a conversation in its source
 * community. Only the agent's DM with its owner may take what it reads, and
 * only from channels the owner may read there too; the agent's own access is
 * the destination relay's to enforce. `current` is false once either
 * membership or its connection changed, which ends every read.
 */
export async function communityReader(
  input: Readonly<{
    name: string;
    pubkey: string;
    owner: string;
    origin: string;
    context: Context;
    source: MemberReads;
    destination: MemberReads;
    current(): boolean;
    signal: AbortSignal;
  }>,
): Promise<CommunityReader> {
  const { name, pubkey, owner, origin, context, signal } = input;
  const check = () => {
    if (!input.current())
      throw new Error(
        `${name}'s access to ${origin} changed, so nothing from it was shared.`,
      );
    signal.throwIfAborted();
  };
  check();
  const [dm] = context.channel
    ? await input.source([
        { kinds: [39000], "#d": [context.channel], limit: 1 },
      ])
    : [];
  check();
  const audience = new Set(people(dm));
  if (
    !dm ||
    !isDm(dm) ||
    audience.size !== 2 ||
    !audience.has(pubkey) ||
    !audience.has(owner)
  )
    throw new Error(
      `Withheld: what ${name} reads in ${origin} is shared only in its DM with its owner, and this conversation can reach others.`,
    );
  const query = async (filters: readonly object[]) => {
    check();
    const events = await input.destination(filters);
    check();
    return events;
  };
  return {
    communityOrigin: origin,
    query,
    async admit(channels) {
      for (const channel of new Set(channels)) {
        const found = await query([
          { kinds: [39000], "#d": [channel], limit: 1 },
          { kinds: [39002], "#d": [channel], limit: 1 },
        ]);
        const metadata = found.find((event) => event.kind === 39000);
        const roster = found.find((event) => event.kind === 39002);
        if (!metadata)
          throw new Error(
            `Withheld: ${name} can't see channel ${channel} in ${origin}.`,
          );
        // A DM names its people in its metadata; other channels in their roster.
        const members = [
          ...people(roster),
          ...(isDm(metadata) ? people(metadata) : []),
        ];
        if (!openMetadata(metadata) && !members.includes(owner))
          throw new Error(
            `Withheld: its owner isn't a member of channel ${channel} in ${origin}, so it isn't shared in their DM.`,
          );
      }
      check();
    },
  };
}
