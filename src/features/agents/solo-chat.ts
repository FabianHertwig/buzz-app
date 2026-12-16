import type { RelayData } from "../relay/service";

/** Whether a native agent's mention continues a Solo chat: one
 * channel-scoped conversation that posts at channel top level. The channel's
 * Solo label decides, as it does for every member and remote agent. A channel
 * not yet known fails rather than guess the routing. Callers freeze
 * the answer for the turn it admits. */
export async function soloChat(
  relay: () => RelayData | undefined,
  owner: string,
  channelId: string,
  signal: AbortSignal,
) {
  const snapshot = relay()?.snapshot();
  if (snapshot?.status !== "ready" || snapshot.viewer !== owner) return false;
  signal.throwIfAborted();
  const { channels } = snapshot.session;
  const list = channels.list();
  const channel =
    channels.get?.(channelId) ??
    list.channels.find(({ id }) => id === channelId);
  if (!channel && list.status !== "ready")
    throw new Error(
      `Couldn't read this community's channels to tell where to answer (${list.error ?? "not loaded"}). Try again.`,
    );
  return channel?.channelType === "solo";
}

/** Whether a channel is `owner`'s own Solo chat that nobody else reads: one
 * they created, private, whose relay-confirmed roster holds only them and
 * their `own` agents. A Solo chat can be shared, so its label alone doesn't
 * say who reads it. Anything the relay has not confirmed fails. */
export async function privateSoloChat(
  relay: () => RelayData | undefined,
  owner: string,
  channelId: string,
  own: ReadonlySet<string>,
  signal: AbortSignal,
) {
  if (!(await soloChat(relay, owner, channelId, signal))) return false;
  const channels = relay()?.snapshot().session?.channels;
  const channel =
    channels?.get?.(channelId) ??
    channels?.list().channels.find(({ id }) => id === channelId);
  return (
    channel?.creator === owner &&
    !!channel.private &&
    !channel.pending &&
    !channel.cached &&
    !channel.metadataCached &&
    !channel.archived &&
    !!channel.members?.every((member) => member === owner || own.has(member))
  );
}
