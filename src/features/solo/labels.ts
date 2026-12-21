import { viewerMember } from "../relay/membership.ts";
import { NEW_CHAT_LABEL } from "../relay/channel-labels.ts";
import type { ChannelSummary } from "../relay/contracts.ts";
import type { RelaySession } from "../relay/session";

export type ChatSession = Pick<
  RelaySession,
  "viewer" | "agentChoices" | "profiles"
>;

/** A queued follow-up keeps its original destination if the chat is shared.
 * Its audience is checked separately before release. */
export function ownNewChat(
  channel: ChannelSummary,
  viewer: string | undefined,
) {
  return (
    !!viewer &&
    channel.channelType === "stream" &&
    !!channel.labels?.includes(NEW_CHAT_LABEL) &&
    channel.creator === viewer
  );
}

/** Only the creator's private New chat with a known roster of their own
 * agents is flat. Moving the row never changes reply placement or access. */
export function personalChat(
  channel: ChannelSummary | undefined,
  session: ChatSession,
): boolean {
  return (
    !!channel &&
    ownNewChat(channel, session.viewer) &&
    onlyOwnAgents(channel, session)
  );
}

/** A retained visibility can change while the channel reconnects. */
export function currentVisibility(channel: ChannelSummary) {
  return channel.cached || channel.metadataCached || channel.metadataPending
    ? undefined
    : channel.visibility;
}

/** Unknown members never qualify a private stream as just you and your agents. */
export function onlyOwnAgents(
  channel: ChannelSummary,
  session: ChatSession,
  visibility = currentVisibility(channel),
) {
  const viewer = session.viewer;
  if (
    !viewer ||
    visibility !== "private" ||
    !channel.members?.includes(viewer) ||
    !viewerMember(channel, viewer)
  )
    return false;
  const { identities } = session.agentChoices.snapshot();
  return channel.members.every((key) => {
    if (key === viewer) return true;
    const owner = session.profiles.owner?.(key);
    if (owner) return owner === viewer;
    // This device's local and hosted identities are scoped to the viewer.
    // A library listing alone says nothing about ownership.
    return identities.some(
      (agent) => agent.pubkey === key && (agent.managed || agent.messageable),
    );
  });
}

/** Presentation provenance in the relay's existing NIP-CL labels, never access. */
export const SOLO_NAMED_LABEL = "buzz.session.named";
/** NIP-CL label marking a Solo chat: a channel whose owner talks with
 * their agents at top level. Every member and agent reads it from channel
 * metadata. Presentation and composition only; ordinary channel permissions
 * remain the access authority. Conversion to a channel clears it. */
export const SOLO_LABEL = "buzz.solo";

export const SOLO_ACCESS_DISCLOSURE =
  "Everyone in this community will be able to read this chat’s full history and Canvas, including its workspace folders and agent instructions.";

export function soloShareDisclosure(multiple = false): string {
  return `Everyone in this community can read ${multiple ? "each chat’s" : "its"} full history, Canvas, workspace folders, and agent instructions.`;
}

/** Switching an open Solo chat to Private never removes its members. */
export function soloRetainedAccessWarning(
  base: Pick<ChannelSummary, "visibility" | "joinRole">,
  mayHaveGuestMembers = true,
  removalLocation: string | null = "People",
): string {
  if (base.visibility !== "public") return "";
  const untilRemoved = `until you remove them${removalLocation ? ` in ${removalLocation}` : ""}.`;
  if (base.joinRole !== "guest")
    return `People who already joined remain members and keep their access ${untilRemoved}`;
  return mayHaveGuestMembers
    ? `People who joined while it was View only are members and keep reading ${untilRemoved}`
    : "";
}

export function soloLabels(labels: readonly string[] | undefined): boolean {
  return !!labels?.includes(SOLO_LABEL);
}

/** The viewer's own Solo chat: one they created. Anyone else in a shared
 * Solo chat sees its flat treatment and finds it with their own chats. */
export function ownSolo(
  channel:
    | Readonly<{
        channelType?: string | undefined;
        creator?: string | undefined;
      }>
    | undefined,
  viewer: string | undefined,
): boolean {
  return (
    channel?.channelType === "solo" && !!viewer && channel.creator === viewer
  );
}

export function soloChatLinkName(channel: { id: string; name: string }) {
  // Unnamed chats still carry their starting title from the first prompt.
  return channel.name.trim() || channel.id.slice(0, 8);
}

/** The title a link to a Solo chat itself reads by, in its conversation and
 * in previews of it, in place of a channel's `#name`; empty for any other
 * link. `channels` is the session's own list: only a chat the relay has
 * confirmed counts, and a retained copy's `cached` can be out of date. */
export function linkedSoloChatName(
  link: { channelId: string; messageId?: string; threadRootId?: string },
  channels:
    | readonly Pick<ChannelSummary, "id" | "name" | "channelType" | "cached">[]
    | undefined,
) {
  if (link.messageId || link.threadRootId) return "";
  const channel = channels?.find((item) => item.id === link.channelId);
  return channel?.channelType === "solo" && !channel.cached
    ? soloChatLinkName(channel)
    : "";
}

/** The authorized Solo inventory; unknown metadata never implies Solo. */
export function eligibleSolo(
  channel: ChannelSummary,
  viewer: string | undefined,
) {
  return (
    !channel.archived &&
    channel.channelType === "solo" &&
    (!channel.readOnly ||
      ownSolo(channel, viewer) ||
      (!!viewer &&
        channel.viewerRole === "guest" &&
        viewerMember(channel, viewer)))
  );
}

/** Top-level mentions in chats with threads still get top-level replies.
 * Like the Solo label this affects presentation only, never permission. */
export const FLAT_CHAT_LABEL = "buzz.chat.flat";
