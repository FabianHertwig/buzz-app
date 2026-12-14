import type { ChannelSummary } from "../relay/contracts";

/** NIP-CL label marking a chat started from New chat: a plain private
 * channel shown with the chat header and column. Presentation only; the
 * channel keeps ordinary channel rules, unlike the Solo label. */
export const CHAT_LABEL = "buzz.chat";

/** Whether to show this non-Solo channel as a chat. */
export function plainChat(
  channel:
    | {
        channelType?: ChannelSummary["channelType"] | undefined;
        labels?: ChannelSummary["labels"] | undefined;
      }
    | undefined,
): boolean {
  return (
    !!channel &&
    channel.channelType !== "solo" &&
    channel.channelType !== "dm" &&
    !!channel.labels?.includes(CHAT_LABEL)
  );
}
