import type { ChannelSummary } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { plainChat } from "./labels";

/** NIP-CL labels for where agents answer a top-level mention in a chat.
 * Any agent can read them from the channel. A mention inside a thread is
 * always answered in that thread. With neither label, a chat follows the
 * ordinary channel rule: a thread on the mention. */
export const REPLIES_HERE_LABEL = "buzz.replies.here";
export const REPLIES_THREAD_LABEL = "buzz.replies.thread";
/** Set when the person kept top-level replies after others joined, so the
 * note asking about it doesn't return. */
export const REPLIES_KEPT_LABEL = "buzz.replies.kept";

export type ChatReplies = "here" | "thread";

type Labelled = {
  channelType?: ChannelSummary["channelType"] | undefined;
  labels?: ChannelSummary["labels"] | undefined;
};

/** Where agents answer top-level mentions in this chat, or undefined for a
 * channel that isn't a chat or a chat without the setting. */
export function chatReplies(
  channel: Labelled | undefined,
): ChatReplies | undefined {
  if (!plainChat(channel)) return undefined;
  if (channel?.labels?.includes(REPLIES_THREAD_LABEL)) return "thread";
  if (channel?.labels?.includes(REPLIES_HERE_LABEL)) return "here";
  return undefined;
}

/** The setting a new chat starts with: threads when people besides its
 * creator are in it from the first message, else the top level. */
export const startingReplies = (people: number): ChatReplies =>
  people > 0 ? "thread" : "here";

/** Whether to ask once about threads: the chat answers here, someone
 * besides its creator and agents is in it, and nobody answered already. */
export function asksAboutReplies(
  channel: Labelled | undefined,
  othersPresent: boolean,
) {
  return (
    othersPresent &&
    chatReplies(channel) === "here" &&
    !channel?.labels?.includes(REPLIES_KEPT_LABEL)
  );
}

/** Records the answer to the note: threads from now on, or keep the top
 * level and stop asking. */
export async function chooseReplies(
  session: RelaySession,
  channelId: string,
  choice: "thread" | "keep",
  signal?: AbortSignal,
) {
  const base = await session.channelDetails.load(channelId, signal);
  const kept = (base.labels ?? []).filter(
    (label) => label !== REPLIES_HERE_LABEL && label !== REPLIES_THREAD_LABEL,
  );
  const labels =
    choice === "thread"
      ? [...kept, REPLIES_THREAD_LABEL]
      : [...kept, REPLIES_HERE_LABEL, REPLIES_KEPT_LABEL];
  await session.channelDetails.save(base, { ...base, labels }, signal);
}
