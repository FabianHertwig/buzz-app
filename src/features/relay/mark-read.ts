import { hasEventProof, type ReadFilter } from "./events";
import { viewerMember } from "./membership";
import type { RelaySession } from "./session";
import { isThreadContent, threadChannel } from "./thread-reference";

const CONTENT = [9, 40002, 40008];

export type MarkReadTarget = Readonly<{
  channelId: string;
  messageId: string;
  /** When the owner answered: the message must not be newer. */
  answeredAt: number;
}>;
/** `kept_unread`: the owner marked the message unread themselves. */
export type MarkReadStatus = "read" | "kept_unread";

/** Marks one message read for `owner` in their own `session`, as Mark as read
 * does but never reading the replies under it. The caller has checked that the
 * owner answered. `agentReads` says whether the agent asking can read a
 * channel; nothing about one it can't is revealed. `check` throws once the
 * call or the session has ended. */
export async function markOwnerMessageRead(
  session: RelaySession,
  owner: string,
  { channelId, messageId, answeredAt }: MarkReadTarget,
  agentReads: (channelId: string) => boolean,
  check: () => void,
  signal?: AbortSignal,
): Promise<MarkReadStatus> {
  const { unread } = session;
  // `markMessageRead` would also read every reply under the message.
  if (!unread.markCapturedMessagesRead)
    throw new Error("This version of Buzz can't mark one message read.");
  const checkAccess = () => {
    signal?.throwIfAborted();
    check();
    if (!agentReads(channelId))
      throw new Error(
        "You can't read that message's channel, or it is still loading.",
      );
    // Only a joined channel, confirmed this session, has unread state.
    const channel =
      session.channels.get?.(channelId) ??
      session.channels.list().channels.find(({ id }) => id === channelId);
    if (channel?.cached || !viewerMember(channel, owner))
      throw new Error(
        "Your owner isn't in that message's channel, or it is still loading.",
      );
  };
  checkAccess();

  // The owner's own read. It also brings the message into the bounded set
  // their unread state holds, which may have dropped it. Relay events only: a
  // message still in the owner's outbox would come back without proof.
  const filter: ReadFilter = {
    kinds: CONTENT,
    ids: [messageId],
    "#h": [channelId],
    limit: 1,
  };
  const message = (
    await session.readRemote([filter], signal ? { signal } : undefined)
  ).find((event) => event.id === messageId && hasEventProof(event));
  // A manual mark can already be on disk but missing from the snapshot.
  // Wait only for local storage. unread.ensure() may repair every channel.
  await session.readStateReady;
  checkAccess();
  if (
    !message ||
    !isThreadContent(message) ||
    threadChannel(message) !== channelId
  )
    throw new Error("Your owner's app could not read that message.");
  if (answeredAt < message.created_at)
    throw new Error(
      "request must be at least as recent as the message it answers.",
    );

  // The owner's own Mark as unread means they are coming back to it. A mark on
  // the whole thread or channel is separate, and this read keeps it.
  const markedUnread = () =>
    unread.snapshot({ kind: "message", channelId, messageId }).manual !==
    "none";
  if (markedUnread()) return "kept_unread";
  try {
    await unread.markCapturedMessagesRead([messageId]);
  } catch (cause) {
    // A mark saved meanwhile, as from another window, refuses the read.
    checkAccess();
    if (markedUnread()) return "kept_unread";
    throw new Error(
      "That message could not be marked read. It may have been deleted, or your owner's read state changed meanwhile. Try again.",
      { cause },
    );
  }
  return "read";
}
