import { composerMarkdown } from "./composer-markdown";
import type { MentionDraft } from "./mention-draft";

/** Whether a draft holds anything the user put in: text, a mention, a
 * forward, a chat card, a GIF or a plugin chip. With `whitespace`, text of
 * spaces alone counts too, for checks that must not take a draft the user
 * has typed in as empty. Every check that decides a draft is empty goes
 * through here, so content kept outside the editor is never missed. */
export function draftHasContent(
  draft: MentionDraft,
  { whitespace = false }: { whitespace?: boolean } = {},
): boolean {
  return (
    !!(whitespace ? draft.text : draft.text.trim()) ||
    !!draft.recipients.length ||
    !!draft.quiet?.length ||
    !!draft.forward ||
    !!draft.chatCards?.length ||
    !!draft.gifs?.length ||
    !!draft.chips?.length ||
    !!composerMarkdown(draft).trim()
  );
}

/** Whether two drafts hold the same content: their text, mentions, chat
 * cards, forward, GIFs and plugin chips. */
export function sameDraftContent(a: MentionDraft, b: MentionDraft): boolean {
  const content = (draft: MentionDraft) =>
    JSON.stringify([
      draft.text,
      draft.recipients,
      draft.chatCards ?? [],
      draft.forward,
      draft.gifs ?? [],
      draft.chips ?? [],
    ]);
  return content(a) === content(b);
}
