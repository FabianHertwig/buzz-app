import type { AddedTool } from "../../buzz-mcp/session-tools";
import { relayedSource } from "../../features/agent-harness/turn-records";
import { parseBuzzLink } from "../../features/navigation/buzz-links";
import { hasEventProof } from "../../features/relay/events";
import { hasMember } from "../../features/relay/membership";
import type { RelayData } from "../../features/relay/service";
import {
  isThreadContent,
  threadChannel,
  threadReference,
} from "../../features/relay/thread-reference";

const CONTENT = [9, 40002, 40008];

/** `activity_mark_read`: an agent marks one message read for its owner, in
 * its conversation and in Activity, once the owner has answered it. It runs
 * in the owner's app and saves through the owner's own read state, as Mark as
 * read does, but never reads the replies under the message. */
export function markReadTool(
  relayFor: (agent: string) => RelayData | undefined,
): AddedTool {
  return {
    name: "activity_mark_read",
    description:
      "Mark one message read for your owner, where it was posted and in Activity. Other unread messages in its thread stay unread.\nUse after your owner answers something you brought them, or when they ask. Status kept_unread means your owner marked that message unread themselves, so it was left unread; don't retry.",
    inputSchema: {
      type: "object",
      properties: {
        message_url: {
          type: "string",
          description: "A Buzz message link in this community.",
        },
        request: {
          type: "string",
          description:
            "Id of your owner's own message in this conversation that answers the message or asks for this. It must be newer than the message.",
        },
      },
      required: ["message_url", "request"],
      additionalProperties: false,
    },
    async call(client, context, args) {
      const { owner, relayAuthor, signal } = client;
      const link =
        typeof args.message_url === "string"
          ? parseBuzzLink(args.message_url, client.communityOrigin)
          : null;
      if (link?.format !== "legacy" || !link.messageId)
        throw new Error("message_url must be a Buzz message link.");
      const { channelId, messageId } = link;
      const requestId =
        typeof args.request === "string" ? args.request.toLowerCase() : "";
      if (!/^[0-9a-f]{64}$/.test(requestId))
        throw new Error("request must be a message id.");
      const here = context.channel;
      if (!here) throw new Error("Mark messages read from a conversation.");

      const current = () => relayFor(client.key)?.snapshot();
      const connection = current();
      const session =
        connection?.status === "ready" ? connection.session : undefined;
      if (
        !owner ||
        !relayAuthor ||
        !session ||
        connection?.viewer !== owner ||
        session.relayAuthor !== relayAuthor
      )
        throw new Error(
          "Marking read needs your owner's connected Buzz community.",
        );
      const { unread } = session;
      // `markMessageRead` would also read every reply under the message.
      if (!unread.markCapturedMessagesRead)
        throw new Error("This version of Buzz can't mark one message read.");
      // Only a joined channel, confirmed this session, has unread state.
      const channel =
        session.channels.get?.(channelId) ??
        session.channels.list().channels.find(({ id }) => id === channelId);
      if (!channel || channel.cached || !hasMember(channel.members, owner))
        throw new Error(
          "Your owner isn't in that message's channel, or it is still loading.",
        );

      // The owner's own read. It also brings the message into the bounded set
      // their unread state holds, which may have dropped it. Relay events only:
      // a message still in the owner's outbox would come back without proof.
      const found = await session.readRemote(
        [
          { kinds: CONTENT, ids: [messageId], "#h": [channelId], limit: 1 },
          { kinds: [9], ids: [requestId], "#h": [here], limit: 1 },
          { kinds: [40003], "#e": [requestId], "#h": [here], limit: 100 },
        ],
        signal ? { signal } : undefined,
      );
      const proven = found.filter(hasEventProof);
      const message = proven.find(({ id }) => id === messageId);
      if (
        !message ||
        !isThreadContent(message) ||
        threadChannel(message) !== channelId
      )
        throw new Error("Your owner's app could not read that message.");

      // In a shared channel anyone can ask the agent for this, so it needs
      // the owner's own words here, written after the message. Text an agent
      // wrote and the owner's account posted is not the owner's.
      const request = proven.find(({ id }) => id === requestId);
      const thread = context.wholeChannel
        ? undefined
        : (context.sourceRoot ?? context.root);
      if (
        request?.kind !== 9 ||
        request.pubkey !== owner ||
        threadChannel(request) !== here ||
        (thread &&
          (threadReference(request)?.rootId ?? request.id) !== thread) ||
        [request, ...proven.filter(({ kind }) => kind === 40003)].some(
          (revision) => relayedSource(owner, revision),
        )
      )
        throw new Error(
          "request must be a message your owner wrote in this conversation.",
        );
      if (request.created_at < message.created_at)
        throw new Error("request must be newer than the message it answers.");

      // Stop, or a change of community, can land while the messages load.
      signal?.throwIfAborted();
      const latest = current();
      if (
        latest?.status !== "ready" ||
        latest.session !== session ||
        latest.viewer !== owner
      )
        throw new Error("Your owner's Buzz community changed. Try again.");
      // The owner's own Mark as unread means they are coming back to it. A mark
      // on the whole thread or channel is separate, and this read keeps it.
      const markedUnread = () =>
        unread.snapshot({ kind: "message", channelId, messageId }).manual !==
        "none";
      const kept = JSON.stringify({ status: "kept_unread" });
      if (markedUnread()) return kept;
      try {
        await unread.markCapturedMessagesRead([messageId]);
      } catch (cause) {
        // A mark saved meanwhile, as from another window, refuses the read.
        if (markedUnread()) return kept;
        throw new Error(
          "That message could not be marked read. It may have been deleted, or your owner's read state changed meanwhile. Try again.",
          { cause },
        );
      }
      return JSON.stringify({ status: "read" });
    },
  };
}
