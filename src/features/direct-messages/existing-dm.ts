import type { ChannelSummary } from "../relay/contracts";
import { sameDirectMessage } from "../relay/direct-message-policy";

/** The open DM the viewer already has with `others`, as the relay decides
 * which DM that is (by its people, never its agents), the most recently
 * active first. */
export function existingDirectMessage(
  channels: readonly ChannelSummary[],
  viewer: string,
  others: readonly string[],
  isAgent: (pubkey: string) => boolean,
): ChannelSummary | undefined {
  if (!others.length) return undefined;
  const members = new Set([viewer, ...others]);
  let match: ChannelSummary | undefined;
  for (const channel of channels) {
    if (
      channel.channelType !== "dm" ||
      channel.archived ||
      channel.cached ||
      channel.readOnly ||
      channel.pending ||
      channel.huddle ||
      !channel.members ||
      !sameDirectMessage(channel.members, members, isAgent)
    )
      continue;
    const activity = channel.lastActivityAt ?? 0;
    const latest = match?.lastActivityAt ?? 0;
    if (
      !match ||
      activity > latest ||
      (activity === latest && channel.id.localeCompare(match.id) < 0)
    )
      match = channel;
  }
  return match;
}
