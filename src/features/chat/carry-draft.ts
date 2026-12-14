import type {
  DraftRecipient,
  MentionDraft,
  MentionRecipient,
} from "../messages/mention-draft";

/** A draft moving to a composer without the agent pill (a DM): the pill's
 * agents lead it as inline mentions, so none is dropped and the DM's own
 * rules decide whether each joins. An agent the text already mentions is not
 * added twice. With mentions to add, the rich document is left behind (its
 * positions would no longer match) and the text, which is the draft, leads. */
export function withLeadingMentions(
  draft: MentionDraft,
  agents: readonly MentionRecipient[],
): MentionDraft {
  const mentioned = new Set(draft.recipients.map((item) => item.pubkey));
  const leading = [
    ...new Map(
      agents
        .filter((item) => !mentioned.has(item.pubkey))
        .map((item) => [item.pubkey, item]),
    ).values(),
  ];
  if (!leading.length) return draft;
  const { document: _document, pending: _pending, ...rest } = draft;
  let offset = 0;
  const added: DraftRecipient[] = leading.map((item) => {
    const label = `@${item.name}`;
    const recipient = {
      pubkey: item.pubkey,
      name: item.name,
      ...(item.explicit ? { explicit: true as const } : {}),
      ...(item.agent ? { agent: true as const } : {}),
      start: offset,
      end: offset + label.length,
    };
    offset += label.length + 1;
    return recipient;
  });
  const prefix = `${added.map((item) => `@${item.name}`).join(" ")} `;
  return {
    ...rest,
    text: `${prefix}${draft.text}`,
    recipients: [
      ...added,
      ...draft.recipients.map((item) => ({
        ...item,
        start: item.start + prefix.length,
        end: item.end + prefix.length,
      })),
    ],
  };
}
