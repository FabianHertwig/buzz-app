import type { ChannelSummary } from "./contracts";

/** Provisional reader contract. Prose, edits and display copies never address
 * a channel. Repeated valid tags have the same meaning as one valid tag. */
export function channelMention(event: {
  kind: number;
  tags: readonly (readonly string[])[];
}): "people" | undefined {
  if (event.kind !== 9) return;
  const channels = event.tags.filter(([name]) => name === "h");
  if (channels.length !== 1 || !channels[0]?.[1]) return;
  if (event.tags.some(([name]) => name === "buzz:sent-from-thread")) return;
  return event.tags.some(
    (tag) =>
      tag.length === 2 && tag[0] === "mention-all" && tag[1] === "people",
  )
    ? "people"
    : undefined;
}

/** Only member streams/forums participate; DMs and Solo retain their policy. */
export function channelMentionSupported(type: ChannelSummary["channelType"]) {
  return type === "stream" || type === "forum";
}
