import type { ChannelSummary } from "../relay/contracts";
import type { ConversationKind } from "./contracts";

/** The kind details policies are told, or undefined until the channel's type
 * is known, so a policy never answers for the wrong kind and latches. */
export function conversationKindOf(
  channelType: ChannelSummary["channelType"],
): ConversationKind | undefined {
  if (channelType === undefined) return undefined;
  if (channelType === "solo" || channelType === "dm") return channelType;
  return "channel";
}
