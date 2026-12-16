import type { CommunityReader, Context } from "../../buzz-mcp/client";
import { openMetadata } from "../relay/discovery";
import type { RelayEvent } from "../relay/events";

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

/** Whether the run started with the owner asking, in their own words and as
 * themselves, in this conversation: not a wake, a workflow, another agent's
 * relayed or delegated message, or a quote alone. */
function ownerAsked(
  request: RelayEvent | undefined,
  owner: string,
  context: Context,
) {
  return (
    !!request &&
    request.pubkey === owner &&
    CHAT_KINDS.includes(request.kind) &&
    tagged(request, "h").some(([, channel]) => channel === context.channel) &&
    !tagged(request, "relayed-from").length &&
    !!ownText(request)
  );
}

/**
 * Reads `origin` as the agent there for a conversation in its source
 * community. Only a run its owner started by asking in the agent's DM with
 * them may take what it reads, and only from channels both the agent and the
 * owner may read there. `current` is false once either membership or its
 * connection changed, which ends every read.
 */
export async function communityReader(
  input: Readonly<{
    name: string;
    pubkey: string;
    owner: string;
    origin: string;
    context: Context;
    request: RelayEvent | undefined;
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
  if (!ownerAsked(input.request, owner, context))
    throw new Error(
      `Withheld: ${name} reads ${origin} only when its owner asks for it directly in their DM.`,
    );
  const [dm] = context.channel
    ? await input.source([
        { kinds: [39000], "#d": [context.channel], limit: 1 },
      ])
    : [];
  check();
  const audience = new Set(tagged(dm, "p").map(([, key]) => key));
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
