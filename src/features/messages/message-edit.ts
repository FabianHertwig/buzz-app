import {
  projectMarkdownAttachments,
  scanMarkdown,
} from "../relay/message-content";
import type { AgentLibrary } from "../agents/library";
import type { ChannelMessage, Profile } from "../relay/contracts";
import { npubEncode } from "nostr-tools/nip19";
import { literalRanges, prepareMarkdown } from "./markdown-preparation";
import type { MentionRecipient } from "./mention-draft";
import { bindsProfileMentions, profileMentionParts } from "./profile-mentions";
import { rendersAsText } from "./MessageMarkdown";
import type { Node as MarkdownNode } from "mdast";
import { DOCUMENT_RENDER_CELLS } from "../markdown/document-profile";
import { parseGfm, type GfmParse } from "../markdown/parse-cache";
import { composerMarkdown } from "./composer-markdown";
import { documentEditorDraft } from "./document-editor-markdown";
import { mentionDraft, type MentionDraft } from "./mention-draft";

/** Display-only identity link: literal one-line label, exact profile target, no
 * recipient. CommonMark unescapes every ASCII punctuation mark, so escaping all
 * of them keeps a name from authoring emphasis, code, entities or links. */
export function profileMentionLink(label: string, target: string) {
  const text = label
    .replace(/[\r\n]+/g, " ")
    .replace(/[!-/:-?[-`{-~]/g, "\\$&");
  return `[${text}](${target})`;
}

/** Picker selection during an edit becomes the same link as a preserved
 * mention, followed by the key that ended the name or a space. */
export const editMentionText = (
  { pubkey, name }: MentionRecipient,
  after = " ",
) => `${profileMentionLink(`@${name}`, `nostr:${npubEncode(pubkey)}`)}${after}`;

/** Keep attachment Markdown and turn already-bound names into explicit identities.
 * Edited legacy prose remains unbound; the editor never invents recipients. */
export function messageEditText(
  row: ChannelMessage,
  profiles: ReadonlyMap<string, Profile>,
  agents: AgentLibrary["identities"] = [],
) {
  const { attachmentSeams: _seams, ...source } = row;
  const content = row.sourceContent ?? row.content;
  // Without a name to bind, Edit keeps the text, so it needs no parse.
  if (!bindsProfileMentions(row)) return content;
  const scan = scanMarkdown(content);
  // Past the parse limits, the scan has no tree to find code in. Chat shows
  // such a body as its text, and also one with GFM nested too deep or tables
  // over the cell budget, so its names stay text.
  if (
    scan.tooDeep ||
    rendersAsText(
      row,
      profiles,
      agents,
      content === row.content ? scan : undefined,
    )
  )
    return content;
  const ranges = literalRanges(scan.tree, true);
  let offset = 0;
  let next = 0;
  return profileMentionParts({ ...source, content }, profiles, agents)
    .map(({ text, target }) => {
      const start = offset;
      offset += text.length;
      while ((ranges[next]?.end ?? Infinity) <= start) next++;
      return target && (ranges[next]?.start ?? Infinity) >= offset
        ? profileMentionLink(text, target)
        : text;
    })
    .join("");
}

/** Attachments are not editable in this surface; original metadata stays signed. */
export function validateMessageEdit(
  row: ChannelMessage,
  initial: string,
  content: string,
) {
  const urls = new Set(row.attachments.map((attachment) => attachment.url));
  const before = projectMarkdownAttachments(initial, urls);
  const after = projectMarkdownAttachments(content, urls);
  if (
    [...urls].some(
      (url) => initial.split(url).length !== content.split(url).length,
    ) ||
    JSON.stringify([before.urls, before.names]) !==
      JSON.stringify([after.urls, after.names])
  )
    throw new Error(
      "Keep attachment links unchanged. Only message text can be edited here.",
    );
  return content;
}

/** The message as the composer would hold it had the user typed it: formatted
 * where that sends Markdown the timeline renders the same, and otherwise as
 * its source text, which always sends unchanged. A formatted draft must also
 * keep some text, so saving it never asks to delete the message, and fit in
 * `maxLength`, so the editor accepts changes to it. */
export function messageEditDraft(
  content: string,
  maxLength: number,
): MentionDraft {
  // The timeline pairs only the spoiler delimiters the author wrote, never
  // escaped pipes, so those are marked before the parse.
  const timelineShape = (markdown: string) => {
    const prepared = prepareMarkdown(markdown);
    if (prepared.kind === "plain") return;
    const { content: source, spoilerDelimiters: delimiters } = prepared;
    // The text around each delimiter, from the start to the end.
    const parts = [-2, ...delimiters].map((offset, index) =>
      source.slice(offset + 2, delimiters[index]),
    );
    const parse = parseGfm(parts.join("<\uE000>"));
    // The timeline shows a table this large as source.
    return parse.tableCells > DOCUMENT_RENDER_CELLS
      ? undefined
      : renderedShape(parse);
  };
  const shape = timelineShape(content);
  if (shape === undefined) return mentionDraft(content);
  const draft = documentEditorDraft(content, false, "chat");
  const sent = composerMarkdown(draft);
  return draft.text.trim() &&
    sent.length <= maxLength &&
    timelineShape(sent) === shape
    ? draft
    : mentionDraft(content);
}

/** What the timeline draws from a GFM parse: its tree without source
 * positions. Chat shows a soft line break as a hard one, so both are a
 * newline in the text around them. A loose list item only wraps its text in a
 * paragraph whose margins collapse into the item's, so it draws like a tight
 * one. */
function renderedShape({ tree, tooDeep }: GfmParse): string | undefined {
  if (tooDeep) return;
  const shape = (node: MarkdownNode): Record<string, unknown> => {
    const {
      position: _,
      spread: __,
      ...rest
    } = node as MarkdownNode & {
      children?: MarkdownNode[];
      spread?: boolean;
    };
    if (node.type === "break") return { type: "text", value: "\n" };
    if (!rest.children) return rest;
    const children: Record<string, unknown>[] = [];
    for (const child of rest.children.map(shape)) {
      const last = children.at(-1);
      if (child.type === "text" && last?.type === "text")
        last.value = `${last.value}${child.value}`;
      else children.push(child);
    }
    return { ...rest, children };
  };
  return JSON.stringify(shape(tree));
}
