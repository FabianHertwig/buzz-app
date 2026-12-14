import { channelMention } from "../relay/channel-mention";
import { scanMarkdown } from "../relay/message-content";
import { composerSchema, projectComposerDocument } from "./composer-document";
import { literalRanges } from "./markdown-preparation";
import { mentionDraft } from "./mention-draft";

/** Scheduled content is still a draft. Restore its signed audience as a
 * removable chip; ordinary sent-message edits must never use this path.
 * Keep existing intent even while channel metadata is loading. Publication
 * rechecks destination eligibility, just as for a restored saved draft. */
export function scheduledMentionDraft(
  text: string,
  event: { kind: number; tags: readonly (readonly string[])[] },
  channelId: string,
) {
  if (
    !channelMention(event) ||
    event.tags.find(([name]) => name === "h")?.[1] !== channelId
  )
    return mentionDraft(text);

  const scan = scanMarkdown(text);
  const literal = literalRanges(scan.tree, true);
  const match =
    !scan.tooDeep &&
    [
      ...text.matchAll(/(?<![\p{L}\p{N}_@\\])@everyone(?![\p{L}\p{N}_])/gu),
    ].find(
      (match) =>
        !literal.some(
          (range) =>
            range.start < match.index + match[0].length &&
            range.end > match.index,
        ),
    );
  // A signed audience need not have visible prose. Make it explicit in the
  // editor rather than silently dropping it or binding a code/quoted token.
  const before = match ? text.slice(0, match.index) : "";
  const after = match ? text.slice(match.index + match[0].length) : ` ${text}`;
  const token = composerSchema.nodes.token.create({
    source: "@everyone",
    semantic: { kind: "channel", id: channelId, label: "@everyone" },
  });
  return projectComposerDocument(
    composerSchema.nodes.doc.create(
      null,
      composerSchema.nodes.paragraph.create(null, [
        ...(before ? [composerSchema.text(before)] : []),
        token,
        ...(after ? [composerSchema.text(after)] : []),
      ]),
    ),
  ).draft;
}
