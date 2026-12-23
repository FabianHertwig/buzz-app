import { composerMarkdown } from "./composer-markdown";
import { draftTeams, type MentionDraft } from "./mention-draft";
import { chipTags, draftTokens } from "./message-tokens";
import { MAX_QUIET, QUIET_LIMIT } from "./quiet-mentions";

/** What Send takes from a composer draft, for a plugin that delivers it. */
export type DraftMessage = Readonly<{
  /** The message body. */
  text: string;
  /** Pubkeys the text tags, who are notified. */
  mentions: readonly string[];
  /** People named with `@.`, who are not notified. */
  references: readonly string[];
  /** The signed tags for the draft's skill, folder and team chips. */
  tags: readonly (readonly string[])[];
}>;

/** A draft's skill, folder and team chips. Throws what Send shows when one
 * can't be signed. */
export function draftChips(draft: MentionDraft) {
  const tokens = draftTokens(draft);
  const teams = draftTeams(draft);
  return { tokens, teams, tags: chipTags(tokens, teams) };
}

/** `others` plus everyone the draft names quietly and the message doesn't tag:
 * a key in both lists is addressed. */
export function draftReferences(
  draft: MentionDraft,
  mentions: readonly string[],
  others: readonly string[] = [],
) {
  const references = [
    ...new Set([
      ...others,
      ...(draft.quiet ?? [])
        .map((person) => person.pubkey)
        .filter((key) => !mentions.includes(key)),
    ]),
  ];
  if (references.length > MAX_QUIET) throw new Error(QUIET_LIMIT);
  return references;
}

/** The draft as Send would publish it, without what needs its conversation:
 * membership prompts, a Solo toolbar's agents and attachments. Throws rather
 * than leave part of the draft out. */
export function draftMessage(draft: MentionDraft): DraftMessage {
  if (draft.forward)
    throw new Error("A forwarded message can only be sent from a composer.");
  if (draft.pending?.length)
    throw new Error("A name is still being looked up. Try sending again.");
  const mentions = [...new Set(draft.recipients.map((item) => item.pubkey))];
  if (mentions.length > 32) throw new Error("Choose at most 32 recipients");
  return {
    text: composerMarkdown(draft).trim(),
    mentions,
    references: draftReferences(draft, mentions),
    tags: draftChips(draft).tags,
  };
}
