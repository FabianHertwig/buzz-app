import {
  projectMarkdownAttachments,
  scanMarkdown,
} from "../relay/message-content";
import type { AgentLibrary } from "../agents/library";
import type { ChannelMessage, Profile } from "../relay/contracts";
import { npubEncode } from "nostr-tools/nip19";
import { literalRanges } from "./markdown-preparation";
import type { MentionRecipient } from "./mention-draft";
import { bindsProfileMentions, profileMentionParts } from "./profile-mentions";
import { rendersAsText } from "./MessageMarkdown";
import { profileKey } from "../profiles/target";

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
 * Edited legacy prose remains unbound. The links this makes are not recipients
 * by themselves: on save, `addedEditMentions` decides who is newly mentioned. */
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

/** Identities an edit newly mentions: profile links in `body` that the text as
 * opened for editing did not link and the message did not already notify,
 * limited to current `members` and never the `viewer`. Any profile link counts,
 * picked or pasted, whatever its label says. Anyone else stays a display-only
 * link, and a typo fix that keeps the same links notifies nobody. */
export function addedEditMentions(
  row: Pick<ChannelMessage, "mentions">,
  initial: string,
  body: string,
  viewer: string | undefined,
  members: readonly string[] | undefined,
): string[] {
  const before = new Set([...profileLinkKeys(initial), ...row.mentions]);
  return [...new Set(profileLinkKeys(body))].filter(
    (key) => key !== viewer && !before.has(key) && !!members?.includes(key),
  );
}

const profileLinkKeys = (content: string) =>
  scanMarkdown(content).links.flatMap((node) => {
    const key = node.type === "link" ? profileKey(node.url ?? "") : undefined;
    return key ? [key] : [];
  });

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
