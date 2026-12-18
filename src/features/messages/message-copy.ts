import type { ChannelMessage } from "../relay/contracts";
import { scanMarkdown, MAX_MARKDOWN_LENGTH } from "../relay/message-content";
import { buzzOpenUrl } from "../navigation/buzz-links";
import { parseOpenTarget } from "../navigation/targets";
import { splitPartition } from "../relay/partition";
import { profileKey } from "../profiles/target";
import {
  bindsProfileMentions,
  namedWithoutNotifying,
  profileMentionParts,
} from "./profile-mentions";
import { escapeHtml } from "./selection-copy";
import { isLiteralMarkdownContext } from "./markdown-preparation";
import { rendersAsText } from "./MessageMarkdown";

type CopyPart = { text: string; link?: { label: string; target: string } };

/** The message's prose as parts: names chat draws as chips become links to
 * the person, and its attachments' original destinations follow. */
function copyParts(
  row: ChannelMessage,
  profiles: Parameters<typeof profileMentionParts>[1],
  agents: Parameters<typeof profileMentionParts>[2],
): CopyPart[] {
  const content = row.content;
  let parts: CopyPart[] = [{ text: content }];
  // Without a name to bind, Copy keeps the text, so it needs no parse.
  if (bindsProfileMentions(row) && content.length <= MAX_MARKDOWN_LENGTH) {
    const scan = scanMarkdown(content);
    // Chat shows a body past the limits as its text, with no chips.
    if (!scan.tooDeep && !rendersAsText(row, profiles, agents ?? [], scan)) {
      const ranges: { start: number; end: number }[] = [];
      const pending = [scan.tree];
      while (pending.length) {
        const node = pending.pop();
        if (!node) continue;
        if (isLiteralMarkdownContext(node.type)) {
          const start = node.position?.start.offset;
          const end = node.position?.end.offset;
          if (start !== undefined && end !== undefined)
            ranges.push({ start, end });
        } else if ("children" in node) pending.push(...node.children);
      }
      let offset = 0;
      parts = profileMentionParts(row, profiles, agents).map((part) => {
        const start = offset;
        offset += part.text.length;
        return !part.target ||
          ranges.some((range) => start < range.end && offset > range.start)
          ? { text: part.text }
          : {
              text: part.text,
              link: { label: part.text, target: part.target },
            };
      });
    }
  }
  parts = withQuietProfileLinks(row, parts);
  // Projection separates attachments from prose. Keep their original destinations.
  const urls = row.attachments.map((attachment) => attachment.url);
  return [
    ...(content ? parts : []),
    ...urls.filter(Boolean).map((url, index) => ({
      text: content || index ? `\n\n${url}` : url,
    })),
  ];
}

/** An explicit `[@Name](nostr:npub…)` link in the prose, as an edit saves a
 * name, to someone the message didn't notify becomes a link part, so Copy
 * labels it `@.Name` like a bound name: pasted as written, it would notify. */
function withQuietProfileLinks(row: ChannelMessage, parts: CopyPart[]) {
  const content = row.content;
  if (
    !content.includes("](nostr:npub1") ||
    content.length > MAX_MARKDOWN_LENGTH
  )
    return parts;
  const scan = scanMarkdown(content);
  if (scan.tooDeep) return parts;
  const links: { start: number; end: number; label: string; target: string }[] =
    [];
  const pending = [scan.tree];
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (
      node.type === "link" &&
      typeof node.url === "string" &&
      start !== undefined &&
      end !== undefined &&
      namedWithoutNotifying(row, profileKey(node.url))
    ) {
      const label = plainText(node);
      if (label.startsWith("@"))
        links.push({ start, end, label, target: node.url });
    } else if (!isLiteralMarkdownContext(node.type) && "children" in node)
      pending.push(...node.children);
  }
  if (!links.length) return parts;
  let offset = 0;
  return parts.flatMap((part) => {
    const from = offset;
    offset += part.text.length;
    if (part.link) return [part];
    const inside = links
      .filter((link) => link.start >= from && link.end <= offset)
      .sort((a, b) => a.start - b.start);
    const split: CopyPart[] = [];
    let at = from;
    for (const link of inside) {
      if (link.start > at) split.push({ text: content.slice(at, link.start) });
      split.push({
        text: content.slice(link.start, link.end),
        link: { label: link.label, target: link.target },
      });
      at = link.end;
    }
    if (at < offset) split.push({ text: content.slice(at, offset) });
    return split;
  });
}

type TextNode = { value?: unknown; children?: readonly TextNode[] };
const plainText = (node: TextNode): string =>
  typeof node.value === "string"
    ? node.value
    : (node.children ?? []).map(plainText).join("");

/** A name the message didn't notify reads `@.Name`, as typed, so even a paste
 * that keeps only its label or link names them without notifying them. */
const copyLabel = (row: ChannelMessage, link: NonNullable<CopyPart["link"]>) =>
  namedWithoutNotifying(row, profileKey(link.target))
    ? link.label.replace(/^@(?!\.)/, "@.")
    : link.label;

export function messageCopyText(
  row: ChannelMessage,
  profiles: Parameters<typeof profileMentionParts>[1],
  agents: Parameters<typeof profileMentionParts>[2],
): string {
  return copyParts(row, profiles, agents)
    .map(({ text, link }) =>
      link
        ? `[${copyLabel(row, link).replace(/[\\[\]]/g, "\\$&")}](${link.target})`
        : text,
    )
    .join("");
}

/** This app's own clipboard HTML for a message whose names include one it
 * named without notifying, so a paste keeps that name quiet: its plain-text
 * link would paste as a recipient. Undefined when no name is quiet. */
export function messageCopyHtml(
  row: ChannelMessage,
  profiles: Parameters<typeof profileMentionParts>[1],
  agents: Parameters<typeof profileMentionParts>[2],
): string | undefined {
  const parts = copyParts(row, profiles, agents);
  const quiet = (part: CopyPart) =>
    !!part.link && namedWithoutNotifying(row, profileKey(part.link.target));
  if (!parts.some(quiet)) return undefined;
  // Each source line is one editor paragraph.
  const lines = parts
    .map((part) =>
      part.link
        ? `<a${quiet(part) ? " data-buzz-quiet" : ""} href="${escapeHtml(part.link.target)}">${escapeHtml(copyLabel(row, part.link))}</a>`
        : escapeHtml(part.text),
    )
    .join("")
    .split("\n");
  return `<div data-buzz-copy>${lines.map((line) => `<p>${line}</p>`).join("")}</div>`;
}

function messageTarget(row: ChannelMessage, scope: string | undefined) {
  if (!scope || (row.delivery && !["accepted", "seen"].includes(row.delivery)))
    return undefined;
  try {
    const target = parseOpenTarget({
      version: 1,
      kind: "conversation",
      scope: splitPartition(scope),
      channelId: row.channelId,
      messageId: row.id,
      ...(row.threadRootId ? { threadRootId: row.threadRootId } : {}),
    });
    return target.kind === "conversation" && target.messageId
      ? target
      : undefined;
  } catch {
    return undefined;
  }
}

/** Canonical `buzz://message` link for internal draft and quote references. */
export function messageBuzzLink(
  row: ChannelMessage,
  scope: string | undefined,
): string | undefined {
  const target = messageTarget(row, scope);
  if (!target?.messageId) return undefined;
  const params = new URLSearchParams({
    channel: target.channelId,
    id: target.messageId,
    ...(target.threadRootId ? { thread: target.threadRootId } : {}),
  });
  return `buzz://message?${params}`;
}

/** Shareable HTTPS `/open/message` link for the community, for Copy link actions. */
export function messageCopyLink(
  row: ChannelMessage,
  scope: string | undefined,
): string | undefined {
  const target = messageTarget(row, scope);
  if (!target?.messageId) return undefined;
  const params = new URLSearchParams({
    channel: target.channelId,
    id: target.messageId,
    ...(target.threadRootId ? { thread: target.threadRootId } : {}),
  });
  const buzz = `buzz://message?${params}`;
  return buzzOpenUrl(buzz, target.scope.communityOrigin) ?? buzz;
}
