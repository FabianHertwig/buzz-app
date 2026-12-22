// `mark_read`: an agent running here marks one message read for its owner once
// they have answered it, where it was posted and in Activity.
import { relayedSource } from "../features/agent-harness/turn-records";
import { parseBuzzLink } from "../features/navigation/buzz-links";
import { hasEventProof, type RelayEvent } from "../features/relay/events";
import type { BuzzClient, Context } from "./client";
import { TOOL_TITLES } from "./tool-titles";
import { inCallingConversation, type Tool } from "./tools";

export const MARK_READ_TOOL: Tool = {
  name: "mark_read",
  title: TOOL_TITLES.mark_read,
  description:
    "Mark one message read for your owner, where it was posted and in Activity. Other unread messages in its thread stay unread.\nUse after your owner answers something you brought them, or when they ask. You must be able to read its channel and your owner must belong to it. If the status is kept_unread, your owner marked the message unread and it stayed unread. Do not retry.",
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
          "ID of your owner's answer or request in this conversation. It must be at least as recent as the message being marked read.",
      },
    },
    required: ["message_url", "request"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

/** Runs `mark_read` as `client`. A throw is a tool error. */
export async function callMarkReadTool(
  client: BuzzClient,
  context: Context,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const extra = Object.keys(args).filter(
    (arg) => !Object.hasOwn(MARK_READ_TOOL.inputSchema.properties, arg),
  );
  if (extra.length)
    throw new Error(`${extra.join(", ")} cannot be used with mark_read.`);
  const { markRead, owner } = client;
  if (!markRead || !owner || context.hosted)
    throw new Error("Messages can't be marked read from this connection.");
  const requestId =
    typeof args.request === "string" ? args.request.toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(requestId))
    throw new Error("request must be a message id.");
  const here = context.channel;
  if (!here) throw new Error("Mark messages read from a conversation.");

  // In a shared channel anyone can ask the agent for this, so it needs the
  // owner's own words here. Text an agent wrote and the owner's account posted
  // is not the owner's. Checked before the target is looked at, so a refusal
  // says nothing about it.
  const found = await client.query([
    { kinds: [9], ids: [requestId], "#h": [here], limit: 1 },
    { kinds: [40003], "#e": [requestId], "#h": [here], limit: 100 },
  ]);
  const request = found.find(({ id }) => id === requestId);
  if (
    request?.kind !== 9 ||
    request.pubkey !== owner ||
    !found.every((event) => hasEventProof(event as RelayEvent)) ||
    relayedSource(owner, ...found) ||
    !(await inCallingConversation(client, context, request))
  )
    throw new Error(
      "request must be a message your owner wrote in this conversation.",
    );

  const link =
    typeof args.message_url === "string"
      ? parseBuzzLink(args.message_url, client.communityOrigin)
      : null;
  if (link?.format !== "legacy" || !link.messageId)
    throw new Error("message_url must be a Buzz message link.");
  const status = await markRead({
    channelId: link.channelId,
    messageId: link.messageId,
    answeredAt: request.created_at,
  });
  return JSON.stringify({ status });
}
