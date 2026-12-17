import { viewerMember } from "../../features/relay/membership";
import type { ChannelSummary } from "../../features/relay/contracts";

/** The verified one-to-one DM with this Bestie. Solo chats stay separate. */
export function bestieChat(
  channels: readonly ChannelSummary[],
  viewer: string | undefined,
  bestie: string | undefined,
) {
  if (!viewer || !bestie) return;
  return channels
    .filter(
      (channel) =>
        isVerifiedOneToOneDm(channel, viewer) &&
        onlyOther(channel.members, viewer) === bestie,
    )
    .sort(
      (a, b) =>
        recency(b) - recency(a) ||
        (b.createdAt ?? 0) - (a.createdAt ?? 0) ||
        a.id.localeCompare(b.id),
    )
    .at(0);
}

/** A verified one-to-one DM the viewer belongs to. */
export function verifiedDirectMessage(
  channels: readonly ChannelSummary[],
  viewer: string | undefined,
  channelId: string,
) {
  if (!viewer) return;
  const channel = channels.find((item) => item.id === channelId);
  return channel && isVerifiedOneToOneDm(channel, viewer) ? channel : undefined;
}

export function directMessagePeer(
  channel: ChannelSummary,
  viewer: string | undefined,
) {
  return viewer ? onlyOther(channel.members, viewer) : undefined;
}

function isVerifiedOneToOneDm(channel: ChannelSummary, viewer: string) {
  return (
    channel.channelType === "dm" &&
    !channel.cached &&
    !channel.archived &&
    viewerMember(channel, viewer) &&
    !!onlyOther(channel.members, viewer)
  );
}

const recency = (channel: ChannelSummary) =>
  channel.lastActivityAt ?? channel.createdAt ?? 0;

function onlyOther(members: readonly string[] | undefined, viewer: string) {
  if (!members) return;
  const others = [...new Set(members)].filter((key) => key !== viewer);
  return others.length === 1 ? others[0] : undefined;
}
