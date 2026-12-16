import type { CommunityReader, Context } from "../../buzz-mcp/client";
import { openMetadata } from "../relay/discovery";
import { hasEventProof, type RelayEvent } from "../relay/events";

/** One community's reads as the agent there. */
export type MemberReads = (filters: readonly object[]) => Promise<RelayEvent[]>;

const CHAT_KINDS = [9, 40002];

const tagged = (event: RelayEvent | undefined, name: string) =>
  event?.tags.filter(([key]) => key === name) ?? [];
const isDm = (event: RelayEvent) =>
  tagged(event, "t").some(([, value]) => value === "dm");
/** The people a roster gives read rights: a write-only `writer` reads nothing. */
const readers = (roster: RelayEvent | undefined) =>
  tagged(roster, "p")
    .filter(([, , , role]) => role !== "writer")
    .map(([, key]) => key);

/** What the message says itself, apart from the lines it quotes. */
const ownText = (event: RelayEvent) =>
  event.content
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("\n")
    .trim();

/** Whether `request` is the owner asking, in their own words and as
 * themselves, in this conversation: an admitted message they signed, not a
 * wake, a workflow, another agent's relayed or delegated message, or a quote
 * alone. */
function ownerAsked(
  request: RelayEvent | undefined,
  owner: string,
  context: Context,
) {
  const channels = tagged(request, "h");
  return (
    !!request &&
    request.pubkey === owner &&
    hasEventProof(request) &&
    CHAT_KINDS.includes(request.kind) &&
    channels.length === 1 &&
    channels[0]?.[1] === context.channel &&
    !tagged(request, "relayed-from").length &&
    !!ownText(request)
  );
}

/**
 * Reads `origin` as the agent there for a conversation in its source
 * community. Only a run its owner alone asked for, in the agent's DM with
 * them, may take what it reads, and only from channels both the agent and the
 * owner may read there. `requests` are the messages the run answers to now;
 * `current` is false once either membership or its connection changed. Each
 * ends every read. Metadata counts only when its community's relay signed it.
 */
export async function communityReader(
  input: Readonly<{
    name: string;
    pubkey: string;
    owner: string;
    origin: string;
    context: Context;
    requests(): readonly (RelayEvent | undefined)[];
    sourceAuthor: string | undefined;
    destinationAuthor: string | undefined;
    source: MemberReads;
    destination: MemberReads;
    current(): boolean;
    signal: AbortSignal;
  }>,
): Promise<CommunityReader> {
  const { name, pubkey, owner, origin, context, signal } = input;
  const asked = () => {
    const requests = input.requests();
    return (
      requests.length > 0 &&
      requests.every((request) => ownerAsked(request, owner, context))
    );
  };
  const check = () => {
    if (!input.current())
      throw new Error(
        `${name}'s access to ${origin} changed, so nothing from it was shared.`,
      );
    if (!asked())
      throw new Error(
        `Withheld: another message in this conversation means it isn't only ${name}'s owner asking, so nothing from ${origin} was shared.`,
      );
    signal.throwIfAborted();
  };
  if (!asked())
    throw new Error(
      `Withheld: ${name} reads ${origin} only when its owner asks for it directly in their DM.`,
    );
  check();
  const signed = (author: string | undefined, event: RelayEvent | undefined) =>
    !!author && event?.pubkey === author;
  const [dm] = context.channel
    ? await input.source([
        { kinds: [39000], "#d": [context.channel], limit: 1 },
      ])
    : [];
  check();
  const audience = new Set(tagged(dm, "p").map(([, key]) => key));
  if (
    !dm ||
    !signed(input.sourceAuthor, dm) ||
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
      if (!channels.length)
        throw new Error(
          `Withheld: nothing ${name} read in ${origin} names a channel to check.`,
        );
      for (const channel of new Set(channels)) {
        const found = await query([
          { kinds: [39000], "#d": [channel], limit: 1 },
          { kinds: [39002], "#d": [channel], limit: 1 },
        ]);
        const author = input.destinationAuthor;
        const metadata = found.find(
          (event) => event.kind === 39000 && signed(author, event),
        );
        const roster = found.find(
          (event) => event.kind === 39002 && signed(author, event),
        );
        if (!metadata)
          throw new Error(
            `Withheld: ${name} can't see channel ${channel} in ${origin}.`,
          );
        if (openMetadata(metadata)) continue;
        // A DM names its people in its metadata; other channels in their roster.
        const members = new Set([
          ...readers(roster),
          ...(isDm(metadata)
            ? tagged(metadata, "p").map(([, key]) => key)
            : []),
        ]);
        if (!members.has(pubkey))
          throw new Error(
            `Withheld: ${name} has no read access to channel ${channel} in ${origin}.`,
          );
        if (!members.has(owner))
          throw new Error(
            `Withheld: its owner can't read channel ${channel} in ${origin}, so it isn't shared in their DM.`,
          );
      }
      check();
    },
  };
}
