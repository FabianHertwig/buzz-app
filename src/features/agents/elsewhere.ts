import { openMetadata } from "../relay/discovery";
import type { RelayEvent } from "../relay/events";

const tagged = (event: RelayEvent | undefined, name: string) =>
  event?.tags.filter(([key]) => key === name) ?? [];

/** Why `reader` may not read the channel, as its community's relay `author`
 * shows it the channel's metadata and roster in `found`; undefined when it
 * may: the channel is open, or `reader` is in it with more than write access.
 * Only what the relay signed counts. */
export function unreadable(
  found: readonly RelayEvent[],
  author: string | undefined,
  reader: string,
) {
  const signed = (kind: number) =>
    found.find((event) => event.kind === kind && event.pubkey === author);
  const metadata = signed(39000);
  if (!author || !metadata) return "can't see";
  const dm = tagged(metadata, "t").some(([, value]) => value === "dm");
  const readers = dm
    ? tagged(metadata, "p")
    : tagged(signed(39002), "p").filter(([, , , role]) => role !== "writer");
  return openMetadata(metadata) || readers.some(([, key]) => key === reader)
    ? undefined
    : "has no read access to";
}
